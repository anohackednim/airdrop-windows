const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const test = require('node:test');
const {
  MdnsResponder,
  encodeDnsName,
  decodeDnsName,
  parseQuestions,
  buildAResponse,
  sameSubnet,
} = require('../src/main/mdns');

function buildQuery(name, qtype = 1, unicast = true, id = 0x1234) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0000, 2); // Standard query
  header.writeUInt16BE(1, 4);      // QDCOUNT=1
  const qname = encodeDnsName(name);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(unicast ? 0x8001 : 0x0001, 2);
  return Buffer.concat([header, qname, tail]);
}

test('mDNS DNS name encode/decode and subnet matching', () => {
  const enc = encodeDnsName('airdrop.local');
  const dec = decodeDnsName(enc, 0);
  assert.equal(dec.name, 'airdrop.local');
  assert.equal(dec.nextOffset, enc.length);

  assert.equal(sameSubnet('172.20.10.7', '172.20.10.1', '255.255.255.240'), true);
  assert.equal(sameSubnet('192.168.1.50', '172.20.10.1', '255.255.255.0'), false);
});

test('mDNS parses query and builds valid A record response', () => {
  const q = buildQuery('airdrop.local', 1, true, 0x4242);
  const parsed = parseQuestions(q);
  assert.equal(parsed.id, 0x4242);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].name, 'airdrop.local');
  assert.equal(parsed.questions[0].type, 1);
  assert.equal(parsed.questions[0].unicast, true);

  const resp = buildAResponse('airdrop.local', '172.20.10.7', 25, 0x4242);
  assert.equal(resp.readUInt16BE(0), 0x4242);
  assert.equal(resp.readUInt16BE(2), 0x8400);
  assert.equal(resp.readUInt16BE(6), 1);
  // Last 4 bytes are IPv4 octets
  assert.deepEqual([...resp.subarray(resp.length - 4)], [172, 20, 10, 7]);
});

test('MdnsResponder answers live UDP query for airdrop.local', async () => {
  const mdns = new MdnsResponder({
    hostnames: ['airdrop.local'],
    getPreferredIp: () => '192.168.1.77',
  });
  const started = await mdns.start();
  assert.equal(started, true);

  try {
    const client = dgram.createSocket('udp4');
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.close();
        reject(new Error('mDNS timeout'));
      }, 3000);
      client.on('message', (msg) => {
        clearTimeout(timer);
        client.close();
        resolve(msg);
      });
      client.bind(0, () => {
        const query = buildQuery('airdrop.local', 1, true, 0x7788);
        client.send(query, 5353, '224.0.0.251');
      });
    });

    assert.equal(reply.readUInt16BE(0), 0x7788);
    assert.equal(reply.readUInt16BE(2), 0x8400);
    const ipOctets = [...reply.subarray(reply.length - 4)];
    assert.equal(ipOctets.length, 4);
    assert.ok(ipOctets[0] > 0);
  } finally {
    mdns.stop();
  }
});
