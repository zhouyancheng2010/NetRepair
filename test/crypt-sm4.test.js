'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const sm4 = require('../app/crypt/sm4.js');

const KEY_HEX = '0123456789abcdeffedcba9876543210';
const KEY = Buffer.from(KEY_HEX, 'hex');
const IV_HEX = '000102030405060708090a0b0c0d0e0f';
const IV = Buffer.from(IV_HEX, 'hex');

test('GB/T 32907-2016 单块加密/解密向量', () => {
  const plaintext = Buffer.from(KEY_HEX, 'hex');
  const ciphertext = sm4.encryptBlock(KEY, plaintext);

  assert.ok(Buffer.isBuffer(ciphertext));
  assert.equal(ciphertext.length, 16);
  assert.equal(ciphertext.toString('hex'), '681edf34d206965e86b3e94f536e4246');
  assert.equal(sm4.decryptBlock(KEY, ciphertext).toString('hex'), KEY_HEX);
});

test('单块接口接受 Uint8Array，且不修改输入', () => {
  const key = new Uint8Array(KEY);
  const block = new Uint8Array(Buffer.from(KEY_HEX, 'hex'));
  const keyBefore = Buffer.from(key).toString('hex');
  const blockBefore = Buffer.from(block).toString('hex');

  const ciphertext = sm4.encryptBlock(key, block);
  assert.ok(Buffer.isBuffer(ciphertext));
  assert.equal(ciphertext.toString('hex'), '681edf34d206965e86b3e94f536e4246');
  assert.equal(Buffer.from(key).toString('hex'), keyBefore);
  assert.equal(Buffer.from(block).toString('hex'), blockBefore);
});

test('GB/T 32907-2016 1,000,000 次迭代向量', { timeout: 120000 }, () => {
  let block = Buffer.from(KEY_HEX, 'hex');
  for (let i = 0; i < 1000000; i++) {
    block = sm4.encryptBlock(KEY, block);
  }
  assert.equal(block.toString('hex'), '595298c7c6fd271f0402f804c33d3f66');
});

test('CBC + PKCS#7 对非整块数据往返一致', () => {
  const plaintext = Buffer.from(
    'SM4 CBC 测试：按 GB/T 32907-2016 实现，含中文和 ASCII，长度故意不对齐。',
    'utf8'
  );
  const ciphertext = sm4.encryptCBC(KEY, IV, plaintext);
  const expectedLength = 16 * Math.ceil((plaintext.length + 1) / 16);

  assert.ok(Buffer.isBuffer(ciphertext));
  assert.equal(ciphertext.length, expectedLength);
  assert.equal(ciphertext.length % 16, 0);
  assert.notEqual(ciphertext.toString('hex'), plaintext.toString('hex'));
  assert.equal(sm4.decryptCBC(KEY, IV, ciphertext).toString('utf8'), plaintext.toString('utf8'));
});

test('CBC 链接规则正确（首块 = E(明文首块 XOR IV)）', () => {
  const plaintext = Buffer.from('00112233445566778899aabbccddeeffffeeddccbbaa99887766554433221100', 'hex');
  const ciphertext = sm4.encryptCBC(KEY, IV, plaintext, { padding: 'none' });

  const firstInput = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) {
    firstInput[i] = plaintext[i] ^ IV[i];
  }

  assert.equal(
    ciphertext.subarray(0, 16).toString('hex'),
    sm4.encryptBlock(KEY, firstInput).toString('hex')
  );
  assert.equal(sm4.decryptCBC(KEY, IV, ciphertext, { padding: 'none' }).toString('hex'), plaintext.toString('hex'));
});

test('CBC 更换 IV 会改变密文，但都可正确解密', () => {
  const plaintext = Buffer.from('CBC IV sensitivity test', 'utf8');
  const otherIv = Buffer.from('f0e0d0c0b0a090807060504030201000', 'hex');

  const ciphertext1 = sm4.encryptCBC(KEY, IV, plaintext);
  const ciphertext2 = sm4.encryptCBC(KEY, otherIv, plaintext);

  assert.notEqual(ciphertext1.toString('hex'), ciphertext2.toString('hex'));
  assert.equal(sm4.decryptCBC(KEY, IV, ciphertext1).toString(), plaintext.toString());
  assert.equal(sm4.decryptCBC(KEY, otherIv, ciphertext2).toString(), plaintext.toString());
});

test('CBC + padding=none 支持整块数据', () => {
  const plaintext = Buffer.from('00112233445566778899aabbccddeeff'.repeat(2), 'hex');
  const ciphertext = sm4.encryptCBC(KEY, IV, plaintext, { padding: 'none' });

  assert.equal(ciphertext.length, 32);
  assert.equal(
    sm4.decryptCBC(KEY, IV, ciphertext, { padding: 'none' }).toString('hex'),
    plaintext.toString('hex')
  );
});

test('PKCS#7 在整块、空数据和填充边界上的行为', () => {
  const aligned = Buffer.alloc(16, 0x5a);
  const alignedCiphertext = sm4.encryptCBC(KEY, IV, aligned);
  assert.equal(alignedCiphertext.length, 32);
  assert.equal(sm4.decryptCBC(KEY, IV, alignedCiphertext).toString('hex'), aligned.toString('hex'));

  const emptyCiphertext = sm4.encryptCBC(KEY, IV, Buffer.alloc(0));
  assert.equal(emptyCiphertext.length, 16);
  assert.ok(Buffer.isBuffer(emptyCiphertext));
  assert.equal(sm4.decryptCBC(KEY, IV, emptyCiphertext).length, 0);

  const emptyEcbCiphertext = sm4.encryptECB(KEY, Buffer.alloc(0));
  assert.equal(emptyEcbCiphertext.length, 16);
  assert.equal(sm4.decryptECB(KEY, emptyEcbCiphertext).length, 0);
});

test('ECB + PKCS#7 对非整块数据往返一致', () => {
  const plaintext = Buffer.from('SM4 ECB 非对齐数据：round trip 1234567890', 'utf8');
  const ciphertext = sm4.encryptECB(KEY, plaintext);

  assert.ok(Buffer.isBuffer(ciphertext));
  assert.equal(ciphertext.length % 16, 0);
  assert.equal(ciphertext.length, 16 * Math.ceil((plaintext.length + 1) / 16));
  assert.equal(sm4.decryptECB(KEY, ciphertext).toString('utf8'), plaintext.toString('utf8'));
});

test('ECB + padding=none 支持整块数据及多块独立加密', () => {
  const plaintext = Buffer.from('00112233445566778899aabbccddeeff'.repeat(3), 'hex');
  const ciphertext = sm4.encryptECB(KEY, plaintext, { padding: 'none' });

  assert.equal(ciphertext.length, 48);
  assert.equal(
    ciphertext.subarray(0, 16).toString('hex'),
    sm4.encryptBlock(KEY, plaintext.subarray(0, 16)).toString('hex')
  );
  assert.equal(
    ciphertext.subarray(16, 32).toString('hex'),
    sm4.encryptBlock(KEY, plaintext.subarray(16, 32)).toString('hex')
  );
  assert.equal(
    sm4.decryptECB(KEY, ciphertext, { padding: 'none' }).toString('hex'),
    plaintext.toString('hex')
  );
});

test('PKCS#7 非法填充会抛出中文错误', () => {
  const ciphertext = sm4.encryptCBC(KEY, IV, Buffer.from('padding integrity', 'utf8'));
  const tampered = Buffer.from(ciphertext);
  tampered[tampered.length - 1] ^= 0xff;

  assert.throws(() => sm4.decryptCBC(KEY, IV, tampered), /PKCS#7 填充无效/);
  assert.throws(() => sm4.decryptCBC(KEY, IV, Buffer.alloc(0)), /PKCS#7 填充无效/);

  const invalidEcb = sm4.encryptECB(KEY, Buffer.from('padding integrity', 'utf8'));
  invalidEcb[invalidEcb.length - 1] = 0x00;
  assert.throws(() => sm4.decryptECB(KEY, invalidEcb), /PKCS#7 填充无效/);
});

test('key/block 长度错误会抛出中文错误', () => {
  assert.throws(
    () => sm4.encryptBlock(Buffer.alloc(15), Buffer.alloc(16)),
    /key 必须是 16 字节/
  );
  assert.throws(
    () => sm4.encryptBlock(Buffer.alloc(17), Buffer.alloc(16)),
    /key 必须是 16 字节/
  );
  assert.throws(
    () => sm4.decryptBlock(KEY, Buffer.alloc(15)),
    /block 必须是 16 字节/
  );
  assert.throws(
    () => sm4.encryptBlock(KEY, Buffer.alloc(17)),
    /block 必须是 16 字节/
  );
});

test('iv 长度错误会抛出中文错误', () => {
  assert.throws(
    () => sm4.encryptCBC(KEY, Buffer.alloc(15), Buffer.alloc(16)),
    /iv 必须是 16 字节/
  );
  assert.throws(
    () => sm4.decryptCBC(KEY, Buffer.alloc(17), Buffer.alloc(16)),
    /iv 必须是 16 字节/
  );
});

test('padding=none 时非整块数据会抛出中文错误', () => {
  const block = Buffer.alloc(32);
  const notAligned = Buffer.alloc(15);
  const notAlignedCiphertext = Buffer.alloc(31);

  assert.throws(
    () => sm4.encryptCBC(KEY, IV, notAligned, { padding: 'none' }),
    /16 的倍数/
  );
  assert.throws(
    () => sm4.decryptCBC(KEY, IV, notAlignedCiphertext, { padding: 'none' }),
    /16 的倍数/
  );
  assert.throws(
    () => sm4.encryptECB(KEY, notAligned, { padding: 'none' }),
    /16 的倍数/
  );
  assert.throws(
    () => sm4.decryptECB(KEY, notAlignedCiphertext, { padding: 'none' }),
    /16 的倍数/
  );
  assert.doesNotThrow(() => sm4.encryptECB(KEY, block, { padding: 'none' }));
});

test('密文长度不是 16 的倍数时（pkcs7）会抛出中文错误', () => {
  assert.throws(
    () => sm4.decryptCBC(KEY, IV, Buffer.alloc(17)),
    /密文长度必须是 16 的倍数/
  );
  assert.throws(
    () => sm4.decryptECB(KEY, Buffer.alloc(31)),
    /密文长度必须是 16 的倍数/
  );
});

test('非法 padding 选项会抛出中文错误', () => {
  assert.throws(
    () => sm4.encryptECB(KEY, Buffer.alloc(16), { padding: 'zero' }),
    /padding 仅支持 'pkcs7' 或 'none'/
  );
  assert.throws(
    () => sm4.decryptCBC(KEY, IV, Buffer.alloc(16), { padding: null }),
    /padding 仅支持 'pkcs7' 或 'none'/
  );
});

test('data 类型错误会抛出中文错误', () => {
  assert.throws(
    () => sm4.encryptECB(KEY, 'not bytes'),
    /data 必须是 Buffer 或 Uint8Array/
  );
  assert.throws(
    () => sm4.encryptCBC(KEY, IV, [1, 2, 3]),
    /data 必须是 Buffer 或 Uint8Array/
  );
});

test('CBC/ECB 返回值均为 Buffer', () => {
  const plaintext = Buffer.from('buffer return type', 'utf8');
  const cbcCiphertext = sm4.encryptCBC(KEY, IV, plaintext);
  const ecbCiphertext = sm4.encryptECB(KEY, plaintext);

  assert.ok(Buffer.isBuffer(cbcCiphertext));
  assert.ok(Buffer.isBuffer(sm4.decryptCBC(KEY, IV, cbcCiphertext)));
  assert.ok(Buffer.isBuffer(ecbCiphertext));
  assert.ok(Buffer.isBuffer(sm4.decryptECB(KEY, ecbCiphertext)));
});
