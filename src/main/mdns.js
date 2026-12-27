/**
 * Zero-dependency RFC 6762 mDNS (Bonjour) responder for AirDrop.
 * Publishes `airdrop.local` (and `<hostname>.local`) on local Wi-Fi & iPhone Personal Hotspot
 * so the phone PWA URL (`http://airdrop.local:47820`) NEVER breaks when DHCP changes the PC IP.
 */

const dgram = require('node:dgram');
const os = require('node:os');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const DEFAULT_TTL = 120; // RFC 6762 standard A-record TTL; IP changes proactively re-announce immediately

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 0;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function sameSubnet(ipA, ipB, netmask) {
  const mask = ipv4ToInt(netmask);
  if (!mask) return false;
  return (ipv4ToInt(ipA) & mask) === (ipv4ToInt(ipB) & mask);
}

function encodeDnsName(name) {
  const labels = name.replace(/\.$/, '').split('.').filter(Boolean);
  const parts = [];
  for (const label of labels) {
    const b = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function decodeDnsName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let endPos = offset;
  let guard = 0;

  while (pos < buf.length && guard++ < 64) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) endPos = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) endPos = pos + 2;
      pos = ptr;
      jumped = true;
      continue;
    }
    pos++;
    if (pos + len > buf.length) return null;
    labels.push(buf.subarray(pos, pos + len).toString('utf8'));
    pos += len;
    if (!jumped) endPos = pos;
  }
  return { name: labels.join('.').toLowerCase(), nextOffset: endPos };
}

function parseQuestions(buf) {
  if (buf.length < 12) return null;
  const flags = buf.readUInt16BE(2);
  const isQuery = (flags & 0x8000) === 0;
  if (!isQuery) return null;

  const qdCount = buf.readUInt16BE(4);
  const id = buf.readUInt16BE(0);
  const questions = [];
  let offset = 12;

  for (let i = 0; i < qdCount && offset < buf.length; i++) {
    const decoded = decodeDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 4 > buf.length) break;
    offset = decoded.nextOffset;
    const qtype = buf.readUInt16BE(offset);
    const qclassRaw = buf.readUInt16BE(offset + 2);
    offset += 4;
    questions.push({
      name: decoded.name,
      type: qtype,
      qclass: qclassRaw & 0x7fff,
      unicast: (qclassRaw & 0x8000) !== 0,
    });
  }
  return { id, questions };
}

function buildAResponse(name, ip, ttl = DEFAULT_TTL, queryId = 0) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(queryId, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4);      // QDCOUNT=0
  header.writeUInt16BE(1, 6);      // ANCOUNT=1
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  const nameBuf = encodeDnsName(name);
  const rr = Buffer.alloc(10 + 4);
  rr.writeUInt16BE(1, 0);          // TYPE A
  rr.writeUInt16BE(0x8001, 2);     // CLASS IN + Cache-Flush bit
  rr.writeUInt32BE(ttl, 4);        // TTL
  rr.writeUInt16BE(4, 8);          // RDLENGTH = 4
  const octets = ip.split('.').map(Number);
  rr[10] = octets[0];
  rr[11] = octets[1];
  rr[12] = octets[2];
  rr[13] = octets[3];

  return Buffer.concat([header, nameBuf, rr]);
}

function activeIpv4Interfaces() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      out.push({ name: ifaceName, address: info.address, netmask: info.netmask });
    }
  }
  return out;
}

class MdnsResponder {
  /**
   * @param {{ hostnames?: string[], getPreferredIp?: () => string }} [opts]
   */
  constructor(opts = {}) {
    const cleanHost = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '');
    const names = opts.hostnames || ['airdrop.local', ...(cleanHost ? [`${cleanHost}.local`] : [])];
    this.hostnames = new Set(names.map((n) => n.toLowerCase().replace(/\.$/, '')));
    this.getPreferredIp = opts.getPreferredIp || (() => activeIpv4Interfaces()[0]?.address || '127.0.0.1');
    this.sock = null;
    this.joined = new Set();
    this.running = false;
    this._announceTimer = null;
  }

  start() {
    return new Promise((resolve) => {
      if (this.running) return resolve(true);
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.sock = sock;

      sock.on('error', () => {
        // Only fail startup if bind itself failed; never kill a running responder on transient UDP send blips
        if (!this.running) {
          done(false);
        }
      });

      sock.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));

      sock.bind(MDNS_PORT, () => {
        this.running = true;
        try { sock.setMulticastTTL(255); } catch { /* noop */ }
        try { sock.setMulticastLoopback(true); } catch { /* noop */ }
        this.refreshInterfaces();
        this.announce();
        this._announceTimer = setInterval(() => {
          this.refreshInterfaces();
          this.announce();
        }, 30000);
        if (this._announceTimer.unref) this._announceTimer.unref();
        done(true);
      });
    });
  }

  refreshInterfaces() {
    if (!this.sock || !this.running) return;
    const active = activeIpv4Interfaces();
    const activeAddrs = new Set(active.map((i) => i.address));

    for (const addr of activeAddrs) {
      if (!this.joined.has(addr)) {
        try {
          this.sock.addMembership(MDNS_ADDR, addr);
          this.joined.add(addr);
        } catch { /* noop */ }
      }
    }
    for (const old of Array.from(this.joined)) {
      if (!activeAddrs.has(old)) {
        try { this.sock.dropMembership(MDNS_ADDR, old); } catch { /* noop */ }
        this.joined.delete(old);
      }
    }
  }

  _pickIpFor(remoteIp) {
    const active = activeIpv4Interfaces();
    if (remoteIp) {
      const match = active.find((i) => sameSubnet(i.address, remoteIp, i.netmask));
      if (match) return match.address;
    }
    return this.getPreferredIp();
  }

  _onMessage(msg, rinfo) {
    const parsed = parseQuestions(msg);
    if (!parsed || !parsed.questions.length) return;

    const ip = this._pickIpFor(rinfo.address);
    if (!ip || ip === '127.0.0.1') return;

    for (const q of parsed.questions) {
      if (!this.hostnames.has(q.name)) continue;
      if (q.type !== 1 && q.type !== 255) continue; // A (1) or ANY (255)

      const isLegacyUnicast = rinfo.port !== MDNS_PORT;
      const packet = buildAResponse(q.name, ip, DEFAULT_TTL, isLegacyUnicast ? parsed.id : 0);

      if (isLegacyUnicast || q.unicast) {
        try { this.sock.send(packet, rinfo.port, rinfo.address, () => {}); } catch { /* noop */ }
      }
      if (!isLegacyUnicast) {
        this._sendMulticast(packet, ip);
      }
    }
  }

  _sendMulticast(packet, ifaceIp) {
    if (!this.sock || !this.running) return;
    try {
      if (ifaceIp && ifaceIp !== '127.0.0.1') {
        this.sock.setMulticastInterface(ifaceIp);
      }
      this.sock.send(packet, MDNS_PORT, MDNS_ADDR, () => {});
    } catch { /* noop */ }
  }

  /**
   * Proactively broadcasts `airdrop.local` on every active IPv4 interface
   * so iPhone updates its cache immediately when IP or network changes.
   */
  announce() {
    if (!this.sock || !this.running) return;
    const active = activeIpv4Interfaces();
    const targets = active.length ? active : [{ address: this.getPreferredIp() }];
    for (const iface of targets) {
      if (!iface.address || iface.address === '127.0.0.1') continue;
      for (const host of this.hostnames) {
        const packet = buildAResponse(host, iface.address, DEFAULT_TTL, 0);
        this._sendMulticast(packet, iface.address);
      }
    }
  }

  stop() {
    if (this._announceTimer) {
      clearInterval(this._announceTimer);
      this._announceTimer = null;
    }
    if (!this.sock) return;
    this.running = false;
    try { this.sock.close(); } catch { /* noop */ }
    this.sock = null;
    this.joined.clear();
  }
}

module.exports = {
  MdnsResponder,
  encodeDnsName,
  decodeDnsName,
  parseQuestions,
  buildAResponse,
  sameSubnet,
};
