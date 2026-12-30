const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const AeroCrypto = require('../src/shared/chacha20poly1305');
const { ClipTracker } = require('../src/main/clipboardGuard');
const { Store } = require('../src/main/store');
const { AeroServer } = require('../src/main/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what) {
  for (let i = 0; i < 500; i++) {
    const v = fn();
    if (v) return v;
    await sleep(10);
  }
  throw new Error('Zaman aşımı: ' + what);
}

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function withServer(opts, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-rel-'));
  const store = new Store({ dir: path.join(root, 'data') });
  store.set('port', opts.port || await freePort());
  store.set('saveDir', path.join(root, 'saved'));
  store.set('requireApproval', Boolean(opts.approval));
  const server = new AeroServer(store, { host: '127.0.0.1' });
  await server.start();
  try {
    await fn({ server, store, root, saveDir: path.join(root, 'saved') });
  } finally {
    server.httpServer.closeAllConnections();
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function connect(server, { name = 'iPhone', headers, join = true } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers });
  const c = { ws, raw: [], msgs: [] };
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      const m = JSON.parse(String(data));
      c.raw.push(m);
      if (m.a === 'paired') { c.id = m.id; c.key = AeroCrypto.b64uDecode(m.key); }
      return;
    }
    const buf = new Uint8Array(data);
    const aad = new TextEncoder().encode(`aerodrop:sess:${c.id}:s2c`);
    const plain = AeroCrypto.open(c.key, buf.subarray(11, 23), buf.subarray(23), aad);
    c.msgs.push(JSON.parse(new TextDecoder().decode(plain)));
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  c.send = (msg) => {
    const nonce = new Uint8Array(crypto.randomBytes(12));
    const aad = new TextEncoder().encode(`aerodrop:sess:${c.id}:c2s`);
    const sealed = AeroCrypto.seal(c.key, nonce, new TextEncoder().encode(JSON.stringify(msg)), aad);
    ws.send(Buffer.concat([Buffer.from([2]), Buffer.from(c.id), nonce, sealed]));
  };
  c.msg = (a, id) => until(() => c.msgs.find((m) => m.a === a && (!id || m.id === id)), a);
  if (join) ws.send(JSON.stringify({ a: 'join', name }));
  return c;
}

async function paired(server, opts) {
  const c = await connect(server, opts);
  await c.msg('ok');
  return c;
}

function post(server, url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, path: url, method: 'POST', headers: { 'Content-Length': body.length } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
      res.on('error', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function failWrites(server, fid, delayMs) {
  const { stream } = server._httpUploads.get(fid).upload;
  stream._write = (_c, _e, cb) => setTimeout(() => cb(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })), delayMs);
  stream._writev = null;
}

test('Clipboard: blocked text is never kept for phones that connect later', () => {
  const clip = new ClipTracker();
  assert.equal(clip.observe('merhaba dünya'), 'merhaba dünya');
  assert.equal(clip.observe('merhaba dünya'), '');
  assert.equal(clip.shared, 'merhaba dünya');
  assert.equal(clip.observe('X9#mK2$pQ7!vL4@n'), '');
  assert.equal(clip.shared, '');
  clip.setOwn('telefondan gelen');
  assert.equal(clip.observe('telefondan gelen'), '');
  assert.equal(clip.shared, '');
});

test('WebSocket rejects foreign sites and DNS rebinding, accepts own page', async () => {
  await withServer({}, async ({ server }) => {
    const own = `127.0.0.1:${server.port}`;
    await assert.rejects(connect(server, { headers: { Origin: 'http://evil.example' } }), /403/);
    await assert.rejects(connect(server, { headers: { Origin: 'http://evil.example', Host: 'evil.example' } }), /403/);
    for (const host of [own, `airdrop.local:${server.port}`]) {
      const c = await paired(server, { headers: { Origin: `http://${host}`, Host: host } });
      c.ws.close();
    }
  });
});

test('Approval: no key before consent, codes match, reject and revoke work', async () => {
  await withServer({ approval: true }, async ({ server, store }) => {
    const a = await connect(server, { name: 'Yabancı' });
    const wait = await until(() => a.raw.find((m) => m.a === 'pairwait'), 'pairwait');
    const [req] = server.pendingApprovals();
    assert.match(wait.code, /^\d{4}$/);
    assert.equal(req.code, wait.code);
    assert.equal(server.onlineDevices().length, 0);
    server.resolveApproval(req.id, false);
    await until(() => a.raw.find((m) => m.why === 'rejected'), 'rejected');
    assert.equal(a.key, undefined);
    assert.equal(store.listDevices().length, 0);

    const b = await connect(server);
    await until(() => server.pendingApprovals().length, 'istek');
    server.resolveApproval(server.pendingApprovals()[0].id, true);
    await b.msg('ok');
    server.removeDevice(b.id);
    assert.equal((await b.msg('no')).revoked, true);
    assert.equal(store.getDeviceKey(b.id), null);
  });
});

test('Approval queue is capped', async () => {
  await withServer({ approval: true }, async ({ server }) => {
    for (let i = 0; i < 3; i++) await connect(server);
    await until(() => server.pendingApprovals().length === 3, '3 istek');
    const extra = await connect(server);
    await until(() => extra.raw.find((m) => m.why === 'busy'), 'busy');
    assert.equal(server.pendingApprovals().length, 3);
  });
});

test('Browser and home-screen app on the same phone do not kick each other out', async () => {
  await withServer({}, async ({ server }) => {
    const a = await paired(server);
    await paired(server);
    a.send({ a: 'ping' });
    await a.msg('pong');
    assert.ok(!a.raw.some((m) => m.a === 'no'));
  });
});

test('Fallback port is temporary', async () => {
  const port = await freePort();
  const blocker = net.createServer().listen(port, '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  await withServer({ port }, async ({ server, store }) => {
    assert.notEqual(server.port, port);
    assert.equal(store.get('port'), port);
  });
  await new Promise((r) => blocker.close(r));
});

test('No fixed time limit on long uploads', async () => {
  await withServer({}, async ({ server }) => assert.equal(server.httpServer.requestTimeout, 0));
});

test('Simultaneous uploads with the same name keep both files', async () => {
  await withServer({}, async ({ server, saveDir }) => {
    const c = await paired(server);
    c.send({ a: 'up', id: 'a1', name: 'image.jpg', size: 5 });
    c.send({ a: 'up', id: 'a2', name: 'image.jpg', size: 5 });
    const urls = [(await c.msg('upgo', 'a1')).ulUrl, (await c.msg('upgo', 'a2')).ulUrl];
    assert.deepEqual(await Promise.all(urls.map((u, i) => post(server, u, Buffer.from('file' + i)))), [200, 200]);
    assert.deepEqual(fs.readdirSync(saveDir).map((f) => fs.readFileSync(path.join(saveDir, f), 'utf8')).sort(), ['file0', 'file1']);
  });
});

test('A file created during the transfer is not overwritten', async () => {
  await withServer({}, async ({ server, saveDir }) => {
    const c = await paired(server);
    c.send({ a: 'up', id: 'a1', name: 'not.txt', size: 3 });
    const { ulUrl } = await c.msg('upgo');
    fs.writeFileSync(path.join(saveDir, 'not.txt'), 'eski');
    assert.equal(await post(server, ulUrl, Buffer.from('yen')), 200);
    assert.equal(fs.readFileSync(path.join(saveDir, 'not.txt'), 'utf8'), 'eski');
    assert.equal(fs.readFileSync(path.join(saveDir, 'not (2).txt'), 'utf8'), 'yen');
  });
});

for (const [label, size, delay] of [['at the final flush', 1000, 50], ['mid-upload', 20_000_000, 150]]) {
  test(`Disk error ${label} is reported and leaves no file behind`, async () => {
    await withServer({}, async ({ server, saveDir }) => {
      const c = await paired(server);
      let landed = false;
      server.on('file', () => { landed = true; });
      c.send({ a: 'up', id: 'w', name: 'x.bin', size });
      const { ulUrl } = await c.msg('upgo');
      failWrites(server, 'w', delay);
      const status = await Promise.race([
        post(server, ulUrl, Buffer.alloc(size, 1)).catch((e) => e.code),
        sleep(4000).then(() => 'askıda'),
      ]);
      assert.ok([500, 507, 'ECONNRESET', 'EPIPE'].includes(status), String(status));
      assert.equal((await c.msg('uperr')).why, 'write');
      await until(() => fs.readdirSync(saveDir).length === 0, 'geçici dosya silinmeli');
      assert.equal(landed, false);
      assert.ok(!c.msgs.some((m) => m.a === 'upok'));
    });
  });
}

test('No progress is reported after a stalled download is dropped', async () => {
  await withServer({}, async ({ server, root }) => {
    const file = path.join(root, 'v.bin');
    fs.writeFileSync(file, Buffer.alloc(40 * 1024 * 1024));
    const { dlUrl } = server.offer(file);
    const events = [];
    server.on('dl-progress', (i) => events.push(['progress', i.tid]));
    server.on('dl-done', (i) => events.push(['done', i.tid]));
    await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const sock = net.connect(server.port, '127.0.0.1', () => sock.write(`GET ${dlUrl} HTTP/1.1\r\nHost: x\r\n\r\n`));
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.pause();
        setTimeout(() => { sock.destroy(); resolve(); }, 300); // ilerleme aralığından (120 ms) uzun
      });
    })));
    await until(() => events.filter((e) => e[0] === 'done').length === 8, '8 bitiş');
    await sleep(300);
    for (const [, tid] of events.filter((e) => e[0] === 'done')) {
      assert.equal(events.filter((e) => e[1] === tid).at(-1)[0], 'done');
    }
  });
});

test('Every download ends exactly once, with ok=false when the phone drops', async () => {
  await withServer({}, async ({ server, root }) => {
    const file = path.join(root, 'v.bin');
    fs.writeFileSync(file, Buffer.alloc(60 * 1024 * 1024));
    const { dlUrl } = server.offer(file);
    const done = [];
    const seen = new Set();
    server.on('dl-progress', (i) => seen.add(i.tid));
    server.on('dl-done', (i) => done.push(i));

    await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: server.port, path: dlUrl }, (res) => {
        res.on('error', () => {});
        res.once('data', () => { res.destroy(); resolve(); });
      });
    });
    await until(() => done.length === 1, 'yarım indirme');
    assert.equal(done[0].ok, false);

    const got = await new Promise((resolve) => {
      let n = 0;
      http.get({ host: '127.0.0.1', port: server.port, path: dlUrl }, (res) => {
        res.on('data', (d) => { n += d.length; });
        res.on('end', () => resolve(n));
      });
    });
    assert.equal(got, 60 * 1024 * 1024);
    await until(() => done.length === 2, 'tam indirme');
    assert.equal(done[1].ok, true);
    assert.ok([...seen].every((t) => done.some((d) => d.tid === t)));
  });
});
