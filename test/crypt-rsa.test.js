'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const rsa = require('../app/crypt/rsa.js');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPkcs1Pem = publicKey.export({ type: 'pkcs1', format: 'pem' });
const privatePkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' });

const { publicKey: otherPublicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const otherPublicPem = otherPublicKey.export({ type: 'spki', format: 'pem' });

const MESSAGE = Buffer.from('安全卫士 RSA 测试 🚀 — NetRepair', 'utf8');

/**
 * 断言错误是 Error、消息为中文，并可选匹配指定模式。
 */
function isReadableChineseError(pattern) {
  return (error) => {
    assert.ok(error instanceof Error, '应当抛出 Error');
    assert.match(error.message, /[\u4e00-\u9fff]/, `错误信息应包含中文：${error.message}`);
    if (pattern) {
      assert.match(error.message, pattern);
    }
    return true;
  };
}

test('pkcs1 encrypt/decrypt round-trip', () => {
  const ciphertext = rsa.publicEncrypt(publicPem, MESSAGE, { padding: 'pkcs1' });
  assert.ok(Buffer.isBuffer(ciphertext));
  assert.equal(ciphertext.length, 256);
  assert.notDeepEqual(ciphertext, MESSAGE);

  const plaintext = rsa.privateDecrypt(privatePem, ciphertext, { padding: 'pkcs1' });
  assert.ok(Buffer.isBuffer(plaintext));
  assert.deepEqual(plaintext, MESSAGE);
});

test('oaep encrypt/decrypt round-trip with default sha256', () => {
  const ciphertext = rsa.publicEncrypt(publicPem, MESSAGE, { padding: 'oaep' });
  assert.ok(Buffer.isBuffer(ciphertext));
  assert.equal(ciphertext.length, 256);

  const plaintext = rsa.privateDecrypt(privatePem, ciphertext, { padding: 'oaep' });
  assert.deepEqual(plaintext, MESSAGE);
});

test('oaep encrypt/decrypt round-trip with explicit sha1', () => {
  const options = { padding: 'oaep', oaepHash: 'sha1' };
  const ciphertext = rsa.publicEncrypt(publicPem, MESSAGE, options);
  const plaintext = rsa.privateDecrypt(privatePem, ciphertext, options);
  assert.deepEqual(plaintext, MESSAGE);
});

test('utf8 string input is accepted and returned as Buffer', () => {
  const text = '公钥加密文本往返：Hello RSA';
  const ciphertext = rsa.publicEncrypt(publicPem, text, { padding: 'pkcs1' });
  const plaintext = rsa.privateDecrypt(privatePem, ciphertext, { padding: 'pkcs1' });
  assert.ok(Buffer.isBuffer(plaintext));
  assert.equal(plaintext.toString('utf8'), text);
});

test('sign/verify returns true and tampered data returns false', () => {
  const signature = rsa.sign(privatePem, MESSAGE, { hash: 'sha256' });
  assert.ok(Buffer.isBuffer(signature));
  assert.equal(signature.length, 256);

  assert.equal(rsa.verify(publicPem, MESSAGE, signature, { hash: 'sha256' }), true);

  const tampered = Buffer.from(MESSAGE);
  tampered[0] ^= 0x01;
  assert.equal(rsa.verify(publicPem, tampered, signature, { hash: 'sha256' }), false);
});

test('sign/verify works with sha512 option', () => {
  const signature = rsa.sign(privatePem, MESSAGE, { hash: 'sha512' });
  assert.equal(rsa.verify(publicPem, MESSAGE, signature, { hash: 'sha512' }), true);
});

test('verify returns false for a different key or a tampered signature', () => {
  const signature = rsa.sign(privatePem, MESSAGE);
  assert.equal(rsa.verify(otherPublicPem, MESSAGE, signature), false);

  const tamperedSignature = Buffer.from(signature);
  tamperedSignature[tamperedSignature.length - 1] ^= 0xff;
  assert.equal(rsa.verify(publicPem, MESSAGE, tamperedSignature), false);

  assert.equal(rsa.verify(publicPem, MESSAGE, Buffer.alloc(0)), false);
});

test('publicEncrypt/verify also accept private key PEM', () => {
  const ciphertext = rsa.publicEncrypt(privatePem, MESSAGE, { padding: 'oaep' });
  const plaintext = rsa.privateDecrypt(privatePem, ciphertext, { padding: 'oaep' });
  assert.deepEqual(plaintext, MESSAGE);

  const signature = rsa.sign(privatePem, MESSAGE);
  assert.equal(rsa.verify(privatePem, MESSAGE, signature), true);
});

test('pkcs1 PEM formats (RSA PRIVATE KEY / RSA PUBLIC KEY) are supported', () => {
  const ciphertext = rsa.publicEncrypt(publicPkcs1Pem, MESSAGE, { padding: 'pkcs1' });
  const plaintext = rsa.privateDecrypt(privatePkcs1Pem, ciphertext, { padding: 'pkcs1' });
  assert.deepEqual(plaintext, MESSAGE);

  const signature = rsa.sign(privatePkcs1Pem, MESSAGE);
  assert.equal(rsa.verify(publicPkcs1Pem, MESSAGE, signature), true);
});

test('inspectPublicKey identifies public and private keys with 2048 bits', () => {
  const publicInfo = rsa.inspectPublicKey(publicPem);
  assert.deepEqual(publicInfo, { type: 'public', bits: 2048, modulusLength: 2048 });

  const privateInfo = rsa.inspectPublicKey(privatePem);
  assert.deepEqual(privateInfo, { type: 'private', bits: 2048, modulusLength: 2048 });

  const pkcs1Info = rsa.inspectPublicKey(publicPkcs1Pem);
  assert.equal(pkcs1Info.type, 'public');
  assert.equal(pkcs1Info.bits, 2048);
});

test('inspectPublicKey rejects a non-RSA (EC) key', () => {
  const { publicKey: ecPublicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const ecPublicPem = ecPublicKey.export({ type: 'spki', format: 'pem' });

  assert.throws(
    () => rsa.inspectPublicKey(ecPublicPem),
    isReadableChineseError(/RSA/),
  );
});

test('invalid PEM throws a readable Chinese Error', () => {
  const invalidPems = [
    'this is not a pem key',
    '-----BEGIN PUBLIC KEY-----\nZm9vYmFy\n-----END PUBLIC KEY-----\n',
    '',
  ];

  for (const badPem of invalidPems) {
    assert.throws(() => rsa.inspectPublicKey(badPem), isReadableChineseError(/PEM/));
    assert.throws(
      () => rsa.publicEncrypt(badPem, Buffer.from('data')),
      isReadableChineseError(/PEM/),
    );
    assert.throws(
      () => rsa.privateDecrypt(badPem, Buffer.alloc(256)),
      isReadableChineseError(/PEM/),
    );
    assert.throws(
      () => rsa.sign(badPem, Buffer.from('data')),
      isReadableChineseError(/PEM/),
    );
    assert.throws(
      () => rsa.verify(badPem, Buffer.from('data'), Buffer.alloc(256)),
      isReadableChineseError(/PEM/),
    );
  }
});

test('only pkcs1 and oaep padding values are accepted', () => {
  assert.throws(
    () => rsa.publicEncrypt(publicPem, MESSAGE, { padding: 'pkcs1v15' }),
    isReadableChineseError(/padding/),
  );
  assert.throws(
    () => rsa.publicEncrypt(publicPem, MESSAGE, { padding: 'pss' }),
    isReadableChineseError(/padding/),
  );
  assert.throws(
    () => rsa.privateDecrypt(privatePem, Buffer.alloc(256), { padding: 'oaep-256' }),
    isReadableChineseError(/padding/),
  );
});

test('sign requires a private key and decrypt requires a private key', () => {
  assert.throws(
    () => rsa.sign(publicPem, MESSAGE),
    isReadableChineseError(/私钥/),
  );
  assert.throws(
    () => rsa.privateDecrypt(publicPem, Buffer.alloc(256)),
    isReadableChineseError(/私钥/),
  );
});

test('oaep hash mismatch fails with a readable Chinese Error', () => {
  const ciphertext = rsa.publicEncrypt(publicPem, MESSAGE, {
    padding: 'oaep',
    oaepHash: 'sha256',
  });

  assert.throws(
    () => rsa.privateDecrypt(privatePem, ciphertext, { padding: 'oaep', oaepHash: 'sha1' }),
    isReadableChineseError(/解密失败/),
  );
});
