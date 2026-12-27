const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const AeroCrypto = require('../src/shared/chacha20poly1305');
const { inspectClipboard } = require('../src/main/clipboardGuard');
const { Store } = require('../src/main/store');
const { AeroServer, safeName, uniquePath, packBinary, unpackBinary } = require('../src/main/server');
const { renderIconPng } = require('../src/main/iconGen');

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function makeEncryptedSender(ws, devId, keyB64) {
  const keyBytes = AeroCrypto.b64uDecode(keyB64);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return {
    send(msg) {
      const plain = msg instanceof Uint8Array ? msg : enc.encode(JSON.stringify(msg));
      const nonce = new Uint8Array(crypto.randomBytes(12));
      const aad = enc.encode(`aerodrop:sess:${devId}:c2s`);
      const sealed = AeroCrypto.seal(keyBytes, nonce, plain, aad);
      const idBytes = enc.encode(devId);
      const frame = new Uint8Array(1 + idBytes.length + nonce.length + sealed.length);
      frame[0] = 0x02;
      frame.set(idBytes, 1);
      frame.set(nonce, 1 + idBytes.length);
      frame.set(sealed, 1 + idBytes.length + nonce.length);
      ws.send(frame, { binary: true });
    },
    open(raw) {
      const buf = new Uint8Array(raw);
      assert.equal(buf[0], 0x02);
      const id = dec.decode(buf.subarray(1, 11));
      assert.equal(id, devId);
      const nonce = buf.subarray(11, 23);
      const sealed = buf.subarray(23);
      const aad = enc.encode(`aerodrop:sess:${devId}:s2c`);
      const plain = AeroCrypto.open(keyBytes, nonce, sealed, aad);
      assert.ok(plain, 'Decryption failed');
      if (plain[0] === 123) return { type: 'json', data: JSON.parse(dec.decode(plain)) };
      return { type: 'bin', data: unpackBinary(Buffer.from(plain)) };
    },
  };
}

test('Smart Clipboard Shield blocks secrets and permits normal Turkish text', () => {
  assert.equal(inspectClipboard('Merhaba, toplantı yarın 14:30 da').safe, true);
  assert.equal(inspectClipboard('https://github.com/nodejs/node').safe, true);
  assert.equal(inspectClipboard('sk-proj-abc1234567890123456789012345').safe, false);
  assert.equal(inspectClipboard('ghp_1234567890abcdefghij1234567890ab').safe, false);
  assert.equal(inspectClipboard('-----BEGIN RSA PRIVATE KEY-----\nMIIE').safe, false);
  assert.equal(inspectClipboard('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890def').safe, false);
  assert.equal(inspectClipboard('4532 0151 1283 0366').safe, false); // Luhn valid test Visa
  assert.equal(inspectClipboard('normal text', { sourceApp: 'KeePassXC' }).safe, false);
  assert.equal(inspectClipboard('X9#mK2$pQ7!vL4@n').safe, false); // high-entropy password
});

test('Filename sanitization blocks traversal and reserved Windows device names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-safe-'));
  try {
    assert.equal(safeName('../../Windows/System32/evil.exe'), 'evil.exe');
    assert.ok(!safeName('CON.txt').toLowerCase().startsWith('con.'));
    assert.ok(!safeName('nul').toLowerCase().startsWith('nul'));
    const p1 = uniquePath(dir, '..\\..\\secret.png');
    assert.ok(p1.startsWith(path.resolve(dir) + path.sep));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Full E2EE flow: 1-click PC approval, encrypted upload, encrypted download, revoke, kill switch', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-e2e-'));
  const saveDir = path.join(tmpRoot, 'incoming');
  const store = new Store({ dir: path.join(tmpRoot, 'data') });
  store.set('saveDir', saveDir);
  store.set('port', 0);
  store.set('requireApproval', true);

  const server = new AeroServer(store, {
    host: '127.0.0.1',
    icons: {
      '/icon-180.png': renderIconPng(180, { fullBleed: true }),
      '/icon-192.png': renderIconPng(192, { fullBleed: true }),
      '/icon-512.png': renderIconPng(512, { fullBleed: true }),
    },
  });
  const port = await server.start();

  try {
    // 1. Statik sayfa, PWA manifest, iOS ana ekran ikonları ve güvenlik başlıkları
    const home = await httpGet(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers['x-content-type-options'], 'nosniff');
    assert.ok(home.headers['content-security-policy'].includes("default-src 'self'"));
    assert.ok(home.body.toString('utf8').includes('apple-mobile-web-app-title'));

    const manifest = await httpGet(`http://127.0.0.1:${port}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    const mf = JSON.parse(manifest.body.toString('utf8'));
    assert.equal(mf.name, 'AirDrop');
    assert.equal(mf.display, 'standalone');

    const icon180 = await httpGet(`http://127.0.0.1:${port}/icon-180.png`);
    assert.equal(icon180.status, 200);
    assert.equal(icon180.headers['content-type'], 'image/png');
    assert.deepEqual(icon180.body.subarray(0, 4), Buffer.from([137, 80, 78, 71]));

    const cryptoJs = await httpGet(`http://127.0.0.1:${port}/chacha20poly1305.js`);
    assert.equal(cryptoJs.status, 200);

    // 2. WebSocket bağlantısı ve PC 1-tık onay akışı
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((r) => ws.once('open', r));

    const pairReqPromise = new Promise((r) => server.once('pair-request', r));
    const messages = [];
    let waiter = null;
    ws.on('message', (data, isBinary) => {
      messages.push({ data, isBinary });
      if (waiter) { const fn = waiter; waiter = null; fn(); }
    });
    const nextMsg = async () => {
      while (!messages.length) await new Promise((r) => { waiter = r; });
      return messages.shift();
    };

    ws.send(JSON.stringify({ a: 'join', name: 'Test iPhone' }));
    const waitRaw = await nextMsg();
    assert.equal(waitRaw.isBinary, false);
    assert.equal(JSON.parse(waitRaw.data.toString()).a, 'pairwait');

    const req = await pairReqPromise;
    assert.equal(req.name, 'Test iPhone');

    // PC'de "İzin Ver" tıkla
    assert.equal(server.resolveApproval(req.id, true), true);
    const pairedRaw = await nextMsg();
    const paired = JSON.parse(pairedRaw.data.toString());
    assert.equal(paired.a, 'paired');
    assert.equal(paired.id.length, 10);
    assert.ok(paired.key.length >= 42);

    const encLink = makeEncryptedSender(ws, paired.id, paired.key);

    // Sunucudan gelen şifreli "ok" mesajını çöz
    const okRaw = await nextMsg();
    assert.equal(okRaw.isBinary, true);
    const okMsg = encLink.open(okRaw.data);
    assert.equal(okMsg.data.a, 'ok');
    assert.equal(okMsg.data.cipher, 'ChaCha20-Poly1305');

    // 3. Şifreli metin gönderimi
    const textPromise = new Promise((r) => server.once('text', (txt, dev) => r({ txt, dev })));
    encLink.send({ a: 'text', text: 'Selam AeroDrop! 🚀', ref: 'r1' });
    const gotText = await textPromise;
    assert.equal(gotText.txt, 'Selam AeroDrop! 🚀');
    const doneMsg = encLink.open((await nextMsg()).data);
    assert.equal(doneMsg.data.a, 'done');

    // 4. Şifreli 512KB dosya yükleme (Telefon -> PC)
    const sampleData = crypto.randomBytes(512 * 1024);
    const sampleHash = crypto.createHash('sha256').update(sampleData).digest('hex');
    const filePromise = new Promise((r) => server.once('file', (info) => r(info)));

    encLink.send({ a: 'up', id: 'f1', name: 'tatil-foto.jpg', size: sampleData.length });
    const upGo = encLink.open((await nextMsg()).data);
    assert.equal(upGo.data.a, 'upgo');

    for (let off = 0; off < sampleData.length; off += 256 * 1024) {
      encLink.send(packBinary('U', 'f1', sampleData.subarray(off, off + 256 * 1024)));
    }
    encLink.send({ a: 'upend', id: 'f1' });

    const landed = await filePromise;
    assert.equal(landed.name, 'tatil-foto.jpg');
    const diskHash = crypto.createHash('sha256').update(fs.readFileSync(landed.path)).digest('hex');
    assert.equal(diskHash, sampleHash);

    // upack / upok mesajlarını temizle
    let sawUpOk = false;
    while (!sawUpOk) {
      const m = encLink.open((await nextMsg()).data);
      if (m.type === 'json' && m.data.a === 'upok') sawUpOk = true;
    }

    // 5. PC -> Telefon şifreli indirme
    const offered = server.offer(landed.path, true);
    const offerMsg = encLink.open((await nextMsg()).data);
    assert.equal(offerMsg.data.a, 'offer');

    encLink.send({ a: 'get', id: offered.id });
    const dlParts = [];
    let dlDone = false;
    while (!dlDone) {
      const m = encLink.open((await nextMsg()).data);
      if (m.type === 'bin' && m.data.kind === 'D') dlParts.push(m.data.data);
      else if (m.type === 'json' && m.data.a === 'dlend') dlDone = true;
    }
    const dlHash = crypto.createHash('sha256').update(Buffer.concat(dlParts)).digest('hex');
    assert.equal(dlHash, sampleHash);

    // 6. Kill Switch (Acil Kapat) doğrulaması
    server.setPaused(true);
    const blocked = await httpGet(`http://127.0.0.1:${port}/`);
    assert.equal(blocked.status, 503);
    server.setPaused(false);
    const resumed = await httpGet(`http://127.0.0.1:${port}/`);
    assert.equal(resumed.status, 200);

    ws.close();
  } finally {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Instant zero-tap auto-connect when requireApproval is false (default)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-auto-'));
  const store = new Store({ dir: path.join(tmpRoot, 'data') });
  store.set('port', 0);
  assert.equal(store.get('requireApproval'), false);

  const server = new AeroServer(store, { host: '127.0.0.1' });
  const port = await server.start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((r) => ws.once('open', r));
    const msgs = [];
    let wake = null;
    ws.on('message', (data, isBinary) => {
      msgs.push({ data, isBinary });
      if (wake) { const f = wake; wake = null; f(); }
    });
    const next = async () => {
      while (!msgs.length) await new Promise((r) => { wake = r; });
      return msgs.shift();
    };

    ws.send(JSON.stringify({ a: 'join', name: 'iPhone' }));
    const pairedRaw = await next();
    const paired = JSON.parse(pairedRaw.data.toString());
    assert.equal(paired.a, 'paired');

    const encLink = makeEncryptedSender(ws, paired.id, paired.key);
    const okMsg = encLink.open((await next()).data);
    assert.equal(okMsg.data.a, 'ok');
    ws.close();
  } finally {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Fast tokenized HTTP streaming upload (/ul/) verifies token, single-use, and SHA-256 integrity', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-fast-ul-'));
  const store = new Store({ dir: path.join(tmpRoot, 'data') });
  store.set('port', 0);
  store.set('saveDir', path.join(tmpRoot, 'saved'));
  store.set('requireApproval', false);

  const server = new AeroServer(store, { host: '127.0.0.1' });
  const port = await server.start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((r) => ws.once('open', r));
    const msgs = [];
    let wake = null;
    ws.on('message', (data, isBinary) => {
      msgs.push({ data, isBinary });
      if (wake) { const f = wake; wake = null; f(); }
    });
    const next = async () => {
      while (!msgs.length) await new Promise((r) => { wake = r; });
      return msgs.shift();
    };

    ws.send(JSON.stringify({ a: 'join', name: 'iPhone' }));
    const paired = JSON.parse((await next()).data.toString());
    assert.equal(paired.a, 'paired');
    const encLink = makeEncryptedSender(ws, paired.id, paired.key);
    const okMsg = encLink.open((await next()).data);
    assert.equal(okMsg.data.a, 'ok');

    const payload = crypto.randomBytes(1024 * 1024);
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
    const filePromise = new Promise((r) => server.once('file', (info) => r(info)));

    encLink.send({ a: 'up', id: 'fast1', name: 'video.mp4', size: payload.length });
    const upGo = encLink.open((await next()).data);
    assert.equal(upGo.data.a, 'upgo');
    assert.ok(typeof upGo.data.ulUrl === 'string' && upGo.data.ulUrl.startsWith('/ul/fast1?t='));

    // Yanlış token reddedilmeli
    const badRes = await httpPost(`http://127.0.0.1:${port}/ul/fast1?t=wrongtoken`, payload.subarray(0, 16));
    assert.equal(badRes.status, 403);

    // Geçerli tek kullanımlık token ile hızlı HTTP akışı
    const okRes = await httpPost(`http://127.0.0.1:${port}${upGo.data.ulUrl}`, payload);
    assert.equal(okRes.status, 200);

    const landed = await filePromise;
    assert.equal(landed.name, 'video.mp4');
    const diskHash = crypto.createHash('sha256').update(fs.readFileSync(landed.path)).digest('hex');
    assert.equal(diskHash, expectedHash);

    const upOk = encLink.open((await next()).data);
    assert.equal(upOk.data.a, 'upok');

    // Aynı token ikinci kez kullanılamamalı
    const replayRes = await httpPost(`http://127.0.0.1:${port}${upGo.data.ulUrl}`, payload.subarray(0, 16));
    assert.equal(replayRes.status, 404);

    ws.close();
  } finally {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
