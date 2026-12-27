const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const AeroCrypto = require('../src/shared/chacha20poly1305');

function hexToBytes(hex) {
  return new Uint8Array(Buffer.from(hex.replace(/\s+/g, ''), 'hex'));
}

function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

test('RFC 8439 Section 2.8.2 official AEAD test vector', () => {
  const key = hexToBytes(
    '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f'
  );
  const nonce = hexToBytes('070000004041424344454647');
  const aad = hexToBytes('50515253c0c1c2c3c4c5c6c7');
  const plaintext = new Uint8Array(
    Buffer.from(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
      'utf8'
    )
  );
  const expectedCt =
    'd31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6' +
    '3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36' +
    '92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc' +
    '3ff4def08e4b7a9de576d26586cec64b6116';
  const expectedTag = '1ae10b594f09e26a7e902ecbd0600691';

  const sealed = AeroCrypto.seal(key, nonce, plaintext, aad);
  assert.equal(bytesToHex(sealed), expectedCt + expectedTag);

  const opened = AeroCrypto.open(key, nonce, sealed, aad);
  assert.ok(opened);
  assert.equal(Buffer.from(opened).toString('utf8'), Buffer.from(plaintext).toString('utf8'));
});

test('Interoperability & round-trip across sizes (0 B to 256 KB)', () => {
  const hasOpenSSL = crypto.getCiphers().includes('chacha20-poly1305');
  const sizes = [0, 1, 15, 16, 17, 63, 64, 65, 128, 1023, 65536, 262144];
  for (const size of sizes) {
    const key = new Uint8Array(crypto.randomBytes(32));
    const nonce = new Uint8Array(crypto.randomBytes(12));
    const aad = new Uint8Array(crypto.randomBytes(size % 37));
    const pt = new Uint8Array(crypto.randomBytes(size));

    const jsSealed = AeroCrypto.seal(key, nonce, pt, aad);
    const jsSelfOpened = AeroCrypto.open(key, nonce, jsSealed, aad);
    assert.deepEqual(jsSelfOpened, pt, `JS round-trip failed at size ${size}`);

    if (hasOpenSSL) {
      // 1) Pure JS encrypt -> OpenSSL decrypt
      const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(jsSealed.subarray(jsSealed.length - 16));
      const nodeOpened = Buffer.concat([
        decipher.update(jsSealed.subarray(0, jsSealed.length - 16)),
        decipher.final(),
      ]);
      assert.deepEqual(new Uint8Array(nodeOpened), pt, `JS->OpenSSL failed at size ${size}`);

      // 2) OpenSSL encrypt -> Pure JS decrypt
      const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
      cipher.setAAD(aad);
      const nodeCt = Buffer.concat([cipher.update(pt), cipher.final()]);
      const nodeTag = cipher.getAuthTag();
      const nodeSealed = new Uint8Array(nodeCt.length + 16);
      nodeSealed.set(nodeCt, 0);
      nodeSealed.set(nodeTag, nodeCt.length);

      const jsOpened = AeroCrypto.open(key, nonce, nodeSealed, aad);
      assert.ok(jsOpened, `OpenSSL->JS returned null at size ${size}`);
      assert.deepEqual(jsOpened, pt, `OpenSSL->JS mismatch at size ${size}`);
    }
  }
});

test('Rejects tampered ciphertext, tampered tag, wrong AAD, wrong key', () => {
  const key = new Uint8Array(crypto.randomBytes(32));
  const nonce = new Uint8Array(crypto.randomBytes(12));
  const aad = new Uint8Array(Buffer.from('aerodrop:session:c2s'));
  const pt = new Uint8Array(Buffer.from('gizli fotograf verisi 12345'));
  const sealed = AeroCrypto.seal(key, nonce, pt, aad);

  // Tamper ciphertext byte
  const badCt = new Uint8Array(sealed);
  badCt[0] ^= 0x01;
  assert.equal(AeroCrypto.open(key, nonce, badCt, aad), null);

  // Tamper tag byte
  const badTag = new Uint8Array(sealed);
  badTag[badTag.length - 1] ^= 0x80;
  assert.equal(AeroCrypto.open(key, nonce, badTag, aad), null);

  // Wrong AAD (prevents reflection attacks!)
  assert.equal(AeroCrypto.open(key, nonce, sealed, new Uint8Array(Buffer.from('aerodrop:session:s2c'))), null);

  // Wrong key
  const wrongKey = new Uint8Array(crypto.randomBytes(32));
  assert.equal(AeroCrypto.open(wrongKey, nonce, sealed, aad), null);
});
