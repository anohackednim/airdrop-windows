/**
 * AeroDrop Yerel Sunucu (%100 Aynı Wi-Fi, Sıfır Harici Sunucu).
 *
 * Sade ve Güvenli Bağlantı Akışı:
 *  - Telefon tarayıcısından PC adresini açar (örn. http://192.168.1.15:47820) — QR şart değil!
 *  - İlk bağlantıda PC'nin Adasında ve Ayarlar'da "iPhone bağlanmak istiyor -> İzin Ver / Reddet" çıkar.
 *  - Onaylanınca telefona özel 256-bit ChaCha20-Poly1305 anahtarı verilir; ondan sonraki tüm
 *    fotoğraf, dosya, önizleme ve pano mesajları yerel ağda bile uçtan uca şifreli gider.
 */

const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const AeroCrypto = require('../shared/chacha20poly1305');

const WEB_DIR = path.join(__dirname, '..', 'web');
const SHARED_DIR = path.join(__dirname, '..', 'shared');

const MAX_FILE = 4 * 1024 * 1024 * 1024; // 4 GB
const MAX_FRAME = 8 * 1024 * 1024;       // 8 MB
const CHUNK_SIZE = 256 * 1024;           // 256 KB
const DL_WINDOW = 3 * 1024 * 1024;       // 3 MB akış penceresi
const OUTBOX_TTL_MS = 24 * 3600 * 1000;  // 24 saat
const APPROVAL_TTL_MS = 90 * 1000;       // 90 saniye onay bekleme süresi
const MAX_PENDING_APPROVALS = 3;         // aynı anda en fazla bekleyen onay
const IDLE_TIMEOUT_MS = 120 * 1000;      // hiç veri akmayan aktarımı kapatma süresi

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const STATIC_FILES = {
  '/': { dir: WEB_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { dir: WEB_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { dir: WEB_DIR, file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/app.css': { dir: WEB_DIR, file: 'app.css', type: 'text/css; charset=utf-8' },
  '/chacha20poly1305.js': { dir: SHARED_DIR, file: 'chacha20poly1305.js', type: 'application/javascript; charset=utf-8' },
  '/manifest.webmanifest': { dir: WEB_DIR, file: 'manifest.webmanifest', type: 'application/manifest+json' },
};

const MIME_MAP = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.heic': 'image/heic', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.zip': 'application/zip',
  '.json': 'application/json', '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function guessMime(name) {
  return MIME_MAP[path.extname(name || '').toLowerCase()] || 'application/octet-stream';
}

function safeName(raw) {
  const base = path.basename(String(raw || '').replace(/\\/g, '/'));
  let clean = base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 140).replace(/^[ .]+|[ .]+$/g, '');
  if (!clean || RESERVED_WIN_NAMES.test(clean)) {
    clean = 'dosya_' + (clean || 'gelen');
  }
  return clean;
}

function uniquePath(folder, name) {
  const root = path.resolve(folder);
  const clean = safeName(name);
  const ext = path.extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  let candidate = path.resolve(root, clean);
  let k = 2;
  while (fs.existsSync(candidate) || fs.existsSync(candidate + '.part')) {
    candidate = path.resolve(root, `${stem} (${k})${ext}`);
    k++;
  }
  if (!candidate.startsWith(root + path.sep) && candidate !== root) {
    throw new Error('Güvensiz hedef yolu');
  }
  return candidate;
}

function packBinary(kind, id, dataBuf) {
  const idBuf = Buffer.from(String(id || '').slice(0, 255), 'utf8');
  const head = Buffer.allocUnsafe(2 + idBuf.length);
  head[0] = kind.charCodeAt(0);
  head[1] = idBuf.length;
  idBuf.copy(head, 2);
  return Buffer.concat([head, dataBuf]);
}

function unpackBinary(buf) {
  if (buf.length < 2) return null;
  const kind = String.fromCharCode(buf[0]);
  const n = buf[1];
  if (buf.length < 2 + n) return null;
  const id = buf.subarray(2, 2 + n).toString('utf8');
  const data = buf.subarray(2 + n);
  return { kind, id, data };
}

const HAS_NATIVE_CHACHA = crypto.getCiphers().includes('chacha20-poly1305');

function sealNative(keyBuf, plaintextBuf, aadBuf) {
  const nonce = crypto.randomBytes(12);
  if (HAS_NATIVE_CHACHA) {
    const cipher = crypto.createCipheriv('chacha20-poly1305', keyBuf, nonce, { authTagLength: 16 });
    cipher.setAAD(aadBuf);
    const ct = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([nonce, ct, tag]);
  }
  const sealed = AeroCrypto.seal(
    new Uint8Array(keyBuf.buffer, keyBuf.byteOffset, keyBuf.byteLength),
    new Uint8Array(nonce.buffer, nonce.byteOffset, nonce.byteLength),
    new Uint8Array(plaintextBuf.buffer, plaintextBuf.byteOffset, plaintextBuf.byteLength),
    new Uint8Array(aadBuf.buffer, aadBuf.byteOffset, aadBuf.byteLength)
  );
  return Buffer.concat([nonce, Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength)]);
}

function openNative(keyBuf, sealedBuf, aadBuf) {
  if (sealedBuf.length < 12 + 16) return null;
  const nonce = sealedBuf.subarray(0, 12);
  if (HAS_NATIVE_CHACHA) {
    const ct = sealedBuf.subarray(12, sealedBuf.length - 16);
    const tag = sealedBuf.subarray(sealedBuf.length - 16);
    try {
      const decipher = crypto.createDecipheriv('chacha20-poly1305', keyBuf, nonce, { authTagLength: 16 });
      decipher.setAAD(aadBuf);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      return null;
    }
  }
  const plain = AeroCrypto.open(
    new Uint8Array(keyBuf.buffer, keyBuf.byteOffset, keyBuf.byteLength),
    new Uint8Array(nonce.buffer, nonce.byteOffset, nonce.byteLength),
    new Uint8Array(sealedBuf.buffer, sealedBuf.byteOffset + 12, sealedBuf.byteLength - 12),
    new Uint8Array(aadBuf.buffer, aadBuf.byteOffset, aadBuf.byteLength)
  );
  return plain ? Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength) : null;
}

function localIPs() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      const lower = name.toLowerCase();
      let rank = 1;
      if (/wi-?fi|wlan|wireless/.test(lower)) rank = 0;
      else if (/ethernet|eth|lan/.test(lower)) rank = 1;
      if (/virtual|vbox|vmware|hyper-v|wsl|vethernet|tailscale|zerotier|loopback|docker/.test(lower)) rank = 3;
      if (ip.startsWith('192.168.56.') || ip.startsWith('169.254.')) rank = 4;
      if (ip.startsWith('172.')) {
        const second = Number(ip.split('.')[1]);
        if (second >= 16 && second <= 31) rank = Math.max(rank, 2);
      }
      list.push({ ip, name, rank });
    }
  }
  list.sort((a, b) => a.rank - b.rank || a.ip.localeCompare(b.ip));
  const unique = [];
  for (const item of list) {
    if (!unique.includes(item.ip)) unique.push(item.ip);
  }
  return unique.length ? unique : ['127.0.0.1'];
}

/**
 * Tarayıcıdan gelen WebSocket isteği yalnızca kendi sayfamızdan geliyorsa kabul edilir.
 * Host denetimi, saldırgan alan adını yerel IP'ye çeviren DNS rebinding'i de engeller.
 */
function isAllowedWsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // tarayıcı dışı istemci
  let from;
  let host;
  try {
    from = new URL(origin);
    host = new URL('http://' + req.headers.host);
  } catch {
    return false;
  }
  if (from.host !== host.host) return false;
  const name = host.hostname.toLowerCase();
  return net.isIP(name.replace(/^\[|\]$/g, '')) !== 0
    || name.endsWith('.local')
    || !name.includes('.')
    || name.split('.')[0] === os.hostname().toLowerCase();
}

function cleanIp(raw) {
  return raw ? String(raw).replace(/^::ffff:/, '') : '';
}

class AeroServer extends EventEmitter {
  constructor(store, opts = {}) {
    super();
    this.store = store;
    this.icons = opts.icons || {};
    this.helloExtra = opts.helloExtra || (() => ({}));
    this.host = opts.host || '0.0.0.0';
    this.port = store.get('port') || 47820;
    this.paused = false;

    this._reqRate = [];
    this._pendingApprovals = new Map(); // reqId -> { id, name, ip, createdAt, sess, sendRaw, timer }
    this._httpUploads = new Map();      // fid -> { token, sess, upload, drop, finish }

    this.sessions = new Set();
    this.outbox = new Map();
    this.httpServer = null;
    this.wss = null;
    this._hbTimer = null;
  }

  async start() {
    const candidates = [this.port, this.port + 1, this.port + 2, 0];
    let lastErr = null;
    for (const p of candidates) {
      try {
        await this._listen(p);
        this.port = this.httpServer.address().port;
        // Yedek port kaydedilmez: bir sonraki açılışta telefondaki kayıtlı adres yine çalışsın
        this._startHeartbeat();
        this.store.addAudit({ kind: 'server', level: 'ok', msg: `Yerel sunucu hazır (port ${this.port})` });
        return this.port;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  _startHeartbeat() {
    if (this._hbTimer) clearInterval(this._hbTimer);
    this._hbTimer = setInterval(() => {
      for (const sess of this.sessions) {
        if (sess.closed) continue;
        if (sess.missedPongs >= 2) {
          sess.close();
          continue;
        }
        sess.missedPongs++;
        try { sess.ws.ping(); } catch { sess.close(); }
      }
    }, 20_000);
    if (this._hbTimer.unref) this._hbTimer.unref();
  }

  _listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this._handleHttp(req, res));
      // Node'un 5 dakikalık istek sınırı büyük yüklemeleri kesiyordu; takılan aktarımı IDLE_TIMEOUT_MS kapatır
      server.requestTimeout = 0;
      const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

      server.on('upgrade', (req, socket, head) => {
        if (this.paused) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
          socket.destroy();
          return;
        }
        const u = new URL(req.url, 'http://localhost');
        if (u.pathname !== '/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!isAllowedWsOrigin(req)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this._handleWs(ws, req));
      });

      server.once('error', (err) => {
        wss.close();
        reject(err);
      });

      server.listen(port, this.host, () => {
        this.httpServer = server;
        this.wss = wss;
        resolve();
      });
    });
  }

  async stop() {
    if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null; }
    for (const req of this._pendingApprovals.values()) clearTimeout(req.timer);
    this._pendingApprovals.clear();
    this._httpUploads.clear();
    for (const sess of this.sessions) sess.close();
    this.sessions.clear();
    if (this.wss) { this.wss.close(); this.wss = null; }
    if (this.httpServer) {
      await new Promise((r) => this.httpServer.close(() => r()));
      this.httpServer = null;
    }
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
      for (const req of this._pendingApprovals.values()) clearTimeout(req.timer);
      this._pendingApprovals.clear();
      this._httpUploads.clear();
      for (const sess of this.sessions) sess.close();
      this.sessions.clear();
      this.store.addAudit({ kind: 'killswitch', level: 'warn', msg: 'Bağlantı duraklatıldı: tüm cihazlar kesildi' });
    } else {
      this.store.addAudit({ kind: 'killswitch', level: 'ok', msg: 'Yerel bağlantı yeniden açıldı' });
    }
    this.emit('state-changed');
  }

  accessUrl(ip) {
    return `http://${ip}:${this.port}`;
  }

  pendingApprovals() {
    return Array.from(this._pendingApprovals.values()).map((r) => ({
      id: r.id,
      name: r.name,
      ip: r.ip,
      code: r.code,
      createdAt: r.createdAt,
    }));
  }

  resolveApproval(reqId, approved) {
    const req = this._pendingApprovals.get(reqId);
    if (!req) return false;
    this._pendingApprovals.delete(reqId);
    clearTimeout(req.timer);

    if (!approved) {
      req.sendRaw({ a: 'pairerr', why: 'rejected' });
      this.store.addAudit({ kind: 'pair', level: 'warn', msg: `İstek reddedildi: ${req.name}`, ip: req.ip, device: req.name });
      this.emit('approvals-changed');
      return true;
    }

    this._finalizePairing(req.sess, req.name, req.ip, req.sendRaw);
    this.emit('approvals-changed');
    return true;
  }

  _finalizePairing(sess, name, ip, sendRaw) {
    const cleanName = String(name || 'Telefon').slice(0, 40);
    const devId = crypto.randomBytes(5).toString('hex'); // 10 karakter
    const keyBuf = crypto.randomBytes(32);
    const keyB64 = AeroCrypto.b64uEncode(keyBuf);
    const device = this.store.putDevice(devId, {
      name: cleanName,
      ip,
      paired: Date.now(),
      seen: Date.now(),
    }, keyB64);

    sess.attachDevice(devId, keyBuf, device);
    sendRaw({ a: 'paired', id: devId, key: keyB64, device });
    sess.sendHello();

    this.store.addAudit({ kind: 'pair', level: 'ok', msg: `Telefon bağlandı: ${device.name}`, ip, device: device.name });
    this.emit('devices-changed');
    this.emit('seen', device);
  }

  offer(filePath, announce = true) {
    const now = Date.now();
    for (const [k, v] of this.outbox.entries()) {
      if (now - v.t > OUTBOX_TTL_MS || !fs.existsSync(v.path)) this.outbox.delete(k);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('Dosya değil');
    const id = AeroCrypto.b64uEncode(crypto.randomBytes(9));
    const token = AeroCrypto.b64uEncode(crypto.randomBytes(18));
    const item = { id, token, path: filePath, name: path.basename(filePath), size: stat.size, t: now };
    this.outbox.set(id, item);
    const pub = { id: item.id, name: item.name, size: item.size, t: item.t, dlUrl: `/dl/${item.id}?t=${item.token}` };
    if (announce) this.broadcast({ a: 'offer', file: pub });
    this.store.addAudit({ kind: 'send', level: 'info', msg: `Telefona hazırlandı: ${item.name}` });
    return pub;
  }

  outboxList() {
    const now = Date.now();
    const out = [];
    for (const [k, v] of this.outbox.entries()) {
      if (now - v.t > OUTBOX_TTL_MS || !fs.existsSync(v.path)) this.outbox.delete(k);
      else out.push({ id: v.id, name: v.name, size: v.size, t: v.t, dlUrl: `/dl/${v.id}?t=${v.token}` });
    }
    out.sort((a, b) => b.t - a.t);
    return out;
  }

  removeDevice(devId) {
    const dev = this.store.publicDevice(devId);
    this.store.removeDevice(devId);
    for (const sess of this.sessions) {
      if (sess.devId === devId) {
        sess.send({ a: 'no', revoked: true });
        sess.close();
      }
    }
    if (dev) {
      this.store.addAudit({ kind: 'revoke', level: 'warn', msg: `Cihaz kaldırıldı: ${dev.name}`, device: dev.name });
    }
    this.emit('devices-changed');
  }

  clearAllDevices() {
    this.store.clearDevices();
    for (const sess of this.sessions) {
      sess.send({ a: 'no', revoked: true });
      sess.close();
    }
    this.store.addAudit({ kind: 'revoke', level: 'danger', msg: 'Tüm cihazlar ve anahtarlar sıfırlandı' });
    this.emit('devices-changed');
  }

  onlineDevices() {
    const seen = new Set();
    const out = [];
    for (const sess of this.sessions) {
      if (sess.dev && !seen.has(sess.devId)) {
        seen.add(sess.devId);
        out.push({ ...sess.dev, ip: sess.ip });
      }
    }
    return out;
  }

  broadcast(msg) {
    let count = 0;
    for (const sess of this.sessions) {
      if (sess.dev && sess.send(msg)) count++;
    }
    return count;
  }

  // ---------------------------------------------------------------- HTTP statik dosyalar
  _handleHttp(req, res) {
    if (this.paused) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('AirDrop duraklatıldı.');
      return;
    }
    const u = new URL(req.url, 'http://localhost');
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'",
    };

    // Tek kullanımlık token'lı doğrudan HTTP yükleme akışı (Telefon -> PC yüksek hız)
    if (req.method === 'POST' && u.pathname.startsWith('/ul/')) {
      const fid = u.pathname.slice(4);
      const tok = u.searchParams.get('t') || '';
      const entry = this._httpUploads.get(fid);
      if (!entry || !entry.token) {
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Yükleme bulunamadı');
        return;
      }
      const aBuf = Buffer.from(tok, 'utf8');
      const bBuf = Buffer.from(entry.token, 'utf8');
      if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
        res.writeHead(403, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Yetkisiz');
        return;
      }
      this._httpUploads.delete(fid);

      if (entry.sess.closed || !entry.sess.uploads.has(fid)) {
        res.writeHead(410, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Oturum kapandı');
        return;
      }

      const up = entry.upload;
      const cl = req.headers['content-length'];
      if (cl !== undefined && Number(cl) > up.size) {
        entry.drop();
        res.writeHead(413, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Dosya boyutu aşıldı');
        return;
      }

      let done = false;
      let lastEmit = 0;
      const abortUpload = () => {
        if (done) return;
        done = true;
        entry.drop();
        if (!res.writableEnded) {
          if (!res.headersSent) res.writeHead(499, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end();
        }
      };
      // Yükleme başka yerden düşerse (disk hatası, oturum kapanması) istek askıda kalmasın
      up.onDrop = (why) => {
        if (done) return;
        done = true;
        res.writeHead(why === 'write' ? 507 : 410, { ...headers, 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
        res.end(JSON.stringify({ ok: false, why: why || 'closed' }), () => req.destroy());
      };
      req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy());

      req.on('data', (chunk) => {
        if (done) return;
        up.got += chunk.length;
        if (up.got > up.size) {
          done = true;
          entry.drop();
          if (!res.headersSent) {
            res.writeHead(413, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Dosya boyutu aşıldı');
          }
          req.destroy();
          return;
        }
        if (!up.stream.write(chunk)) {
          req.pause();
          up.stream.once('drain', () => {
            if (!done && !req.destroyed) req.resume();
          });
        }
        const now = Date.now();
        if (now - lastEmit >= 120 || up.got >= up.size) {
          lastEmit = now;
          const elapsed = Math.max(0.05, (now - up.t0) / 1000);
          const bps = Math.round(up.got / elapsed);
          this.emit('progress', { fid, name: up.name, got: up.got, size: up.size, bps }, entry.sess.dev);
        }
      });

      req.on('end', () => {
        if (done) return;
        done = true;
        entry.finish((ok, errWhy) => {
          if (res.writableEnded) return;
          if (ok) {
            res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, name: up.name }));
          } else {
            const status = errWhy === 'short' ? 400 : 500;
            res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, why: errWhy || 'write' }));
          }
        });
      });

      req.on('aborted', abortUpload);
      req.on('error', abortUpload);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }

    if (this.icons[u.pathname]) {
      const buf = this.icons[u.pathname];
      res.writeHead(200, { ...headers, 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400', 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    // Doğrudan iOS Dosyalar / İndirilenler akış indirmesi (token yalnızca şifreli oturumda paylaşılır)
    if (u.pathname.startsWith('/dl/')) {
      const fid = u.pathname.slice(4);
      const tok = u.searchParams.get('t') || '';
      const item = this.outbox.get(fid);
      if (!item || !item.token || !fs.existsSync(item.path)) {
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Dosya bulunamadı');
        return;
      }
      const aBuf = Buffer.from(tok, 'utf8');
      const bBuf = Buffer.from(item.token, 'utf8');
      if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
        res.writeHead(403, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Yetkisiz');
        return;
      }
      let stat;
      try { stat = fs.statSync(item.path); } catch {
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Dosya okunamadı');
        return;
      }
      const asciiFallback = item.name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      const utf8Encoded = encodeURIComponent(item.name).replace(/['()]/g, escape);
      res.writeHead(200, {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
      });
      if (req.method === 'HEAD') { res.end(); return; }

      const stream = fs.createReadStream(item.path, { highWaterMark: 1024 * 1024 });
      const tid = crypto.randomBytes(6).toString('hex');
      const started = Date.now();
      let sent = 0;
      let lastEmit = 0;
      let closed = false;
      stream.on('data', (chunk) => {
        if (closed) return; // kopmadan sonra gelen son parça paneli yeniden meşgul yapmasın
        sent += chunk.length;
        const now = Date.now();
        if (now - lastEmit >= 120 || sent >= stat.size) {
          lastEmit = now;
          const elapsed = Math.max(0.15, (now - started) / 1000);
          const bps = sent / elapsed;
          const etaSec = bps > 0 ? Math.max(0, (stat.size - sent) / bps) : 0;
          this.emit('dl-progress', {
            tid,
            id: item.id,
            name: item.name,
            sent,
            total: stat.size,
            pct: stat.size > 0 ? Math.min(100, Math.round((sent / stat.size) * 100)) : 100,
            etaSec,
          });
        }
      });
      // 'close' her durumda (bitti, koptu, iptal) tam bir kez gelir
      res.on('close', () => {
        closed = true;
        stream.destroy();
        this.emit('dl-done', { tid, id: item.id, name: item.name, ok: res.writableFinished });
      });
      stream.on('error', () => res.destroy());
      res.setTimeout(IDLE_TIMEOUT_MS, () => res.destroy());
      stream.pipe(res);
      return;
    }

    const spec = STATIC_FILES[u.pathname];
    if (!spec) {
      res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' });
      res.end('Bulunamadı');
      return;
    }
    const full = path.join(spec.dir, spec.file);
    fs.readFile(full, (err, buf) => {
      if (err) {
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' });
        res.end('Eksik dosya');
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Type': spec.type, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
    });
  }

  // ---------------------------------------------------------------- WebSocket oturumları
  _handleWs(ws, req) {
    const ip = cleanIp(req.socket.remoteAddress);
    const server = this;

    const sess = {
      ws,
      ip,
      devId: null,
      keyBuf: null,
      dev: null,
      liveId: '',
      missedPongs: 0,
      uploads: new Map(),
      downloads: new Map(),
      closed: false,

      attachDevice(devId, keyBuf, dev) {
        this.devId = devId;
        this.keyBuf = keyBuf;
        this.dev = dev;
      },

      send(msg) {
        if (this.closed || ws.readyState !== 1 || !this.devId || !this.keyBuf) return false;
        const plain = Buffer.isBuffer(msg)
          ? msg
          : Buffer.from(typeof msg === 'string' ? msg : JSON.stringify(msg), 'utf8');
        const aad = Buffer.from(`aerodrop:sess:${this.devId}:s2c`, 'utf8');
        const sealed = sealNative(this.keyBuf, plain, aad);
        const frame = Buffer.concat([Buffer.from([0x02]), Buffer.from(this.devId, 'ascii'), sealed]);
        try {
          ws.send(frame, { binary: true });
          return true;
        } catch {
          this.close();
          return false;
        }
      },

      sendHello() {
        const extra = server.helloExtra() || {};
        this.send({
          a: 'ok',
          name: os.hostname(),
          device: this.dev.name,
          outbox: server.outboxList(),
          cipher: 'ChaCha20-Poly1305',
          ...extra,
        });
      },

      close() {
        if (this.closed) return;
        this.closed = true;
        for (const [fid] of this.uploads) dropUpload(fid);
        for (const dl of this.downloads.values()) {
          dl.aborted = true;
          if (dl.wake) dl.wake();
        }
        this.downloads.clear();
        // Bu sokete ait bekleyen onay isteğini temizle
        let removedPending = false;
        for (const [id, p] of server._pendingApprovals.entries()) {
          if (p.sess === this) {
            clearTimeout(p.timer);
            server._pendingApprovals.delete(id);
            removedPending = true;
          }
        }
        if (removedPending) server.emit('approvals-changed');

        server.sessions.delete(this);
        if (this.dev && this.liveId) {
          server.emit('live', 'gone', { fid: this.liveId }, this.dev);
        }
        try { ws.close(); } catch { /* noop */ }
        server.emit('online-changed');
      },
    };

    this.sessions.add(sess);

    function dropUpload(fid, why) {
      server._httpUploads.delete(fid);
      const u = sess.uploads.get(fid);
      if (!u) return;
      sess.uploads.delete(fid);
      const unlinkPart = () => fs.unlink(u.partPath, () => {});
      if (u.stream.closed) unlinkPart();
      else {
        u.stream.once('close', unlinkPart);
        u.stream.destroy();
      }
      if (u.onDrop) u.onDrop(why);
    }

    function sendRaw(obj) {
      if (sess.closed || ws.readyState !== 1) return;
      try { ws.send(JSON.stringify(obj)); } catch { /* noop */ }
    }

    function handleJoinRequest(msg) {
      const now = Date.now();
      server._reqRate = server._reqRate.filter((t) => now - t < 60_000);
      const othersPending = Array.from(server._pendingApprovals.values()).filter((p) => p.sess !== sess).length;
      if (server._reqRate.length >= 10 || othersPending >= MAX_PENDING_APPROVALS) {
        sendRaw({ a: 'pairerr', why: 'busy' });
        return;
      }
      server._reqRate.push(now);

      const name = String(msg.name || 'Telefon').slice(0, 40);
      if (!server.store.get('requireApproval')) {
        server._finalizePairing(sess, name, ip, sendRaw);
        return;
      }

      // Aynı soketten eski bekleyen varsa güncelle
      for (const [oldId, p] of server._pendingApprovals.entries()) {
        if (p.sess === sess) {
          clearTimeout(p.timer);
          server._pendingApprovals.delete(oldId);
        }
      }

      const reqId = crypto.randomBytes(6).toString('hex');
      // Aynı kod hem telefonda hem PC'de görünür: doğru telefona izin verildiği anlaşılır
      const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
      const timer = setTimeout(() => {
        if (server._pendingApprovals.has(reqId)) {
          server._pendingApprovals.delete(reqId);
          sendRaw({ a: 'pairerr', why: 'timeout' });
          server.store.addAudit({ kind: 'pair', level: 'warn', msg: `Onay zaman aşımı: ${name}`, ip, device: name });
          server.emit('approvals-changed');
        }
      }, APPROVAL_TTL_MS);

      server._pendingApprovals.set(reqId, {
        id: reqId,
        name,
        ip,
        code,
        createdAt: now,
        sess,
        sendRaw,
        timer,
      });
      sendRaw({ a: 'pairwait', pc: os.hostname(), code });
      server.store.addAudit({ kind: 'pair', level: 'info', msg: `Bağlantı izni bekleniyor: ${name}`, ip, device: name });
      server.emit('pair-request', { id: reqId, name, ip, code });
      server.emit('approvals-changed');
    }

    function handleSessionFrame(buf) {
      if (buf.length < 1 + 10 + 12 + 16) return;
      const devId = buf.subarray(1, 11).toString('ascii');
      const keyB64 = server.store.getDeviceKey(devId);
      if (!keyB64) {
        sendRaw({ a: 'no' });
        return;
      }
      const keyBuf = Buffer.from(AeroCrypto.b64uDecode(keyB64));
      const aadIn = Buffer.from(`aerodrop:sess:${devId}:c2s`, 'utf8');
      const plain = openNative(keyBuf, buf.subarray(11), aadIn);
      if (!plain) {
        sendRaw({ a: 'no' });
        return;
      }

      if (!sess.dev || sess.devId !== devId) {
        const dev = server.store.touchDevice(devId, ip);
        if (!dev) { sendRaw({ a: 'no' }); return; }
        sess.attachDevice(devId, keyBuf, dev);
        server.emit('seen', dev);
        server.emit('online-changed');
      } else {
        const was = Date.now() - (sess.dev.seen || 0);
        const dev = server.store.touchDevice(devId, ip);
        if (dev) sess.dev = dev;
        if (was > 30_000) server.emit('seen', sess.dev);
      }

      if (plain[0] === 0x7b) {
        let msg;
        try { msg = JSON.parse(plain.toString('utf8')); } catch { return; }
        if (msg && typeof msg === 'object') handleJsonMessage(msg);
      } else {
        handleBinaryMessage(plain);
      }
    }

    function handleJsonMessage(m) {
      const a = m.a;
      if (a === 'auth') { sess.sendHello(); return; }
      if (a === 'ping') { sess.send({ a: 'pong' }); return; }
      if (a === 'forget') { server.removeDevice(sess.devId); return; }
      if (a === 'text') {
        const text = String(m.text || '').slice(0, 20000).trim();
        if (text) {
          server.emit('text', text, sess.dev);
          server.store.addAudit({ kind: 'text', level: 'info', msg: `Metin alındı (${text.length} karakter)`, ip, device: sess.dev.name });
        }
        sess.send({ a: 'done', ref: m.ref });
        return;
      }
      if (a === 'batch') {
        const n = Math.max(0, Math.min(500, parseInt(m.n, 10) || 0));
        server.emit('live', 'batch', { n }, sess.dev);
        return;
      }
      if (a === 'start') {
        sess.liveId = String(m.id || '').slice(0, 40);
        server.emit('live', 'start', {
          fid: sess.liveId,
          name: safeName(m.name || 'foto'),
          size: Math.max(0, Number(m.size) || 0),
          kind: String(m.kind || '').slice(0, 10),
        }, sess.dev);
        return;
      }
      if (a === 'move' || a === 'drop' || a === 'cancel') {
        if (String(m.id || '') !== sess.liveId) return;
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
        server.emit('live', a, {
          fid: sess.liveId,
          p: clamp(m.p, -1, 2),
          x: clamp(m.x, -1, 2),
          r: clamp(m.r, -90, 90),
        }, sess.dev);
        return;
      }
      if (a === 'up') { startUpload(m); return; }
      if (a === 'upend') { finishUpload(String(m.id || '')); return; }
      if (a === 'upcancel') { dropUpload(String(m.id || '')); return; }
      if (a === 'get') { startDownload(String(m.id || '')); return; }
      if (a === 'dlack') {
        const dl = sess.downloads.get(String(m.id || ''));
        if (dl) {
          dl.acked = Math.max(dl.acked, Number(m.got) || 0);
          if (dl.wake) dl.wake();
        }
        return;
      }
      if (a === 'pgot') {
        server.emit('live', 'pgot', { fid: String(m.id || '').slice(0, 40) }, sess.dev);
      }
    }

    function handleBinaryMessage(buf) {
      const unpacked = unpackBinary(buf);
      if (!unpacked) return;
      if (unpacked.kind === 'P' && unpacked.id === sess.liveId) {
        server.emit('live', 'preview', { fid: unpacked.id, data: unpacked.data }, sess.dev);
      } else if (unpacked.kind === 'U') {
        const u = sess.uploads.get(unpacked.id);
        if (!u) return;
        u.got += unpacked.data.length;
        if (u.got > u.size) {
          dropUpload(unpacked.id);
          sess.send({ a: 'uperr', id: unpacked.id, why: 'size' });
          return;
        }
        u.stream.write(unpacked.data);
        const elapsed = Math.max(0.05, (Date.now() - u.t0) / 1000);
        const bps = Math.round(u.got / elapsed);
        if (u.got - u.acked >= 256 * 1024 || u.got === u.size) {
          u.acked = u.got;
          sess.send({ a: 'upack', id: unpacked.id, got: u.got });
          server.emit('progress', { fid: unpacked.id, name: u.name, got: u.got, size: u.size, bps }, sess.dev);
        }
      }
    }

    function startUpload(m) {
      const fid = String(m.id || '').slice(0, 40);
      const size = Number(m.size);
      if (!fid || !Number.isFinite(size) || size < 0 || size > MAX_FILE) {
        sess.send({ a: 'uperr', id: fid, why: 'size' });
        return;
      }
      dropUpload(fid);
      try {
        const saveDir = server.store.get('saveDir');
        fs.mkdirSync(saveDir, { recursive: true });
        const target = uniquePath(saveDir, m.name || 'dosya');
        const partPath = target + '.part';
        // 'wx' ile hemen oluşturulur: aynı anda gelen aynı isimli ikinci dosya başka ad alır
        const fd = fs.openSync(partPath, 'wx');
        const stream = fs.createWriteStream(null, { fd, highWaterMark: 1024 * 1024 });
        stream.on('error', () => {
          if (!sess.uploads.has(fid)) return; // bitiş aşamasındaysa hatayı finishUpload bildirir
          dropUpload(fid, 'write');
          sess.send({ a: 'uperr', id: fid, why: 'write' });
        });
        const name = path.basename(target);
        const up = { stream, path: target, partPath, name, size, got: 0, acked: 0, t0: Date.now() };
        sess.uploads.set(fid, up);
        const token = AeroCrypto.b64uEncode(crypto.randomBytes(18));
        server._httpUploads.set(fid, {
          token,
          sess,
          upload: up,
          drop: () => dropUpload(fid),
          finish: (cb) => finishUpload(fid, cb),
        });
        server.emit('incoming', { fid, name, size }, sess.dev);
        sess.send({ a: 'upgo', id: fid, ulUrl: `/ul/${fid}?t=${token}` });
      } catch {
        sess.send({ a: 'uperr', id: fid, why: 'write' });
      }
    }

    function finishUpload(fid, cb) {
      server._httpUploads.delete(fid);
      const u = sess.uploads.get(fid);
      if (!u) {
        if (cb) cb(false, 'missing');
        return;
      }
      sess.uploads.delete(fid);
      u.stream.end((endErr) => {
        if (endErr) {
          fs.unlink(u.partPath, () => {});
          sess.send({ a: 'uperr', id: fid, why: 'write' });
          if (cb) cb(false, 'write');
          return;
        }
        if (u.got !== u.size) {
          fs.unlink(u.partPath, () => {});
          sess.send({ a: 'uperr', id: fid, why: 'short' });
          if (cb) cb(false, 'short');
          return;
        }
        // Aktarım sürerken aynı adla başka bir dosya oluştuysa üzerine yazma
        if (fs.existsSync(u.path)) {
          u.path = uniquePath(path.dirname(u.path), u.name);
          u.name = path.basename(u.path);
        }
        fs.rename(u.partPath, u.path, (err) => {
          if (err) {
            fs.unlink(u.partPath, () => {});
            sess.send({ a: 'uperr', id: fid, why: 'write' });
            if (cb) cb(false, 'write');
            return;
          }
          sess.send({ a: 'upok', id: fid, name: u.name });
          server.store.addAudit({ kind: 'receive', level: 'ok', msg: `Dosya alındı: ${u.name}`, ip, device: sess.dev.name });
          server.emit('file', { fid, path: u.path, name: u.name, size: u.size }, sess.dev);
          if (cb) cb(true);
        });
      });
    }

    async function startDownload(fid) {
      const item = server.outbox.get(fid);
      if (!item || !fs.existsSync(item.path)) {
        sess.send({ a: 'dlerr', id: fid });
        return;
      }
      const tid = crypto.randomBytes(6).toString('hex');
      const dl = { acked: 0, aborted: false, wake: null };
      sess.downloads.set(fid, dl);
      try {
        const stat = fs.statSync(item.path);
        sess.send({ a: 'dl', id: fid, name: item.name, size: stat.size, type: guessMime(item.name) });
        const fh = await fs.promises.open(item.path, 'r');
        const buf = Buffer.allocUnsafe(CHUNK_SIZE);
        let sent = 0;
        const dlStart = Date.now();
        let lastDlEmit = 0;
        try {
          while (!sess.closed && !dl.aborted) {
            while (sent - dl.acked > DL_WINDOW && !sess.closed && !dl.aborted) {
              await new Promise((resolve) => { dl.wake = resolve; setTimeout(resolve, 1000); });
              dl.wake = null;
            }
            if (sess.closed || dl.aborted) break;
            const { bytesRead } = await fh.read(buf, 0, CHUNK_SIZE, sent);
            if (bytesRead === 0) break;
            if (!sess.send(packBinary('D', fid, buf.subarray(0, bytesRead)))) return;
            sent += bytesRead;
            const now = Date.now();
            if (stat.size >= 1024 * 1024 && (now - lastDlEmit >= 140 || sent >= stat.size)) {
              lastDlEmit = now;
              const elapsed = Math.max(0.15, (now - dlStart) / 1000);
              const bps = sent / elapsed;
              const etaSec = bps > 0 ? Math.max(0, (stat.size - sent) / bps) : 0;
              server.emit('dl-progress', {
                tid,
                id: item.id,
                name: item.name,
                sent,
                total: stat.size,
                pct: Math.min(100, Math.round((sent / stat.size) * 100)),
                etaSec,
              });
            }
          }
        } finally {
          await fh.close();
          if (stat.size >= 1024 * 1024) server.emit('dl-done', { tid, id: item.id, name: item.name, ok: sent >= stat.size });
        }
        if (!sess.closed && !dl.aborted) sess.send({ a: 'dlend', id: fid });
      } catch {
        sess.send({ a: 'dlerr', id: fid });
      } finally {
        sess.downloads.delete(fid);
      }
    }

    ws.on('pong', () => { sess.missedPongs = 0; });

    ws.on('message', (data, isBinary) => {
      sess.missedPongs = 0;
      if (server.paused) { sess.close(); return; }
      if (!isBinary) {
        // Yalnızca ilk bağlantı isteği (join) düz metin JSON olabilir; gerisi her zaman şifreli binary!
        let msg;
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (msg && msg.a === 'join') {
          handleJoinRequest(msg);
        }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length >= 2 && buf[0] === 0x02) {
        handleSessionFrame(buf);
      }
    });

    ws.on('close', () => sess.close());
    ws.on('error', () => sess.close());
  }
}

module.exports = {
  AeroServer,
  localIPs,
  safeName,
  uniquePath,
  packBinary,
  unpackBinary,
};
