'use strict';

/**
 * SM2 公钥加密 / 私钥解密测试（GM/T 0003.4-2012）。
 *
 * 运行：node --test test/crypt-sm2-crypt.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const sm2 = require('../app/crypt/sm2.js');

// GB/T 32918.5 示例密钥对。
const D_HEX = '3945208f7b2144b13f36e38ac6d39f95889393692860b51a42fb81ef4df7c5b8';
const PX = '09f9df311e5421a150dd7d161e4bc5c672179fad1833fc076bb08ff356f35020';
const PY = 'ccea490ce26775a52dc6ea718cc1aa600aed05fbf35e084a6632f6072da9ad13';
const PUB = PX + PY; // x || y
const PUB_04 = `04${PUB}`; // 04 || x || y

const MODES = ['C1C3C2', 'C1C2C3'];

// C1 固定 65 字节（04 || x || y），C3 固定 32 字节。
const C1_LEN = 65;
const C3_LEN = 32;

function assertLayout(ciphertext, mode, plaintextLength) {
  assert.ok(Buffer.isBuffer(ciphertext), '密文必须是 Buffer');
  assert.equal(ciphertext.length, C1_LEN + C3_LEN + plaintextLength);
  assert.equal(ciphertext[0], 0x04, 'C1 必须以 04 前缀开头');
  if (mode === 'C1C3C2') {
    // C1 || C3(32B) || C2
    assert.equal(ciphertext.length - (C1_LEN + C3_LEN), plaintextLength);
  } else {
    // C1 || C2 || C3(32B)
    assert.equal(ciphertext.length - (C1_LEN + C3_LEN), plaintextLength);
  }
}

function roundtrip(message, mode) {
  const ciphertext = sm2.encrypt(message, PUB_04, { mode });
  const plaintext = sm2.decrypt(ciphertext, D_HEX, { mode });
  return { ciphertext, plaintext };
}

test('固定私钥推导公钥与 GB/T 32918.5 向量一致', () => {
  const publicKey = sm2.getPublicKey(D_HEX);
  assert.deepEqual(publicKey, { x: PX, y: PY });
});

test('GM/T 0003.4 标准示例密文可正确解密（两种密文布局）', () => {
  // M = "encryption standard"，k = 59276E27D506861A16680F3AD9C02DCCEF3CC1FA3CDBE4CE6D54B80DEAC1BC21
  const C1 = '04' +
    '04ebfc718e8d1798620432268e77feb6415e2ede0e073c0f4f640ecd2e149a73' +
    'e858f9d81e5430a57b36daab8f950a3c64e6ee6a63094d99283aff767e124df0';
  const C2 = '21886ca989ca9c7d58087307ca93092d651efa';
  const C3 = '59983c18f809e262923c53aec295d30383b54e39d609d160afcb1908d0bd8766';
  const expected = 'encryption standard';

  const c1c3c2 = Buffer.from(C1 + C3 + C2, 'hex');
  assert.equal(c1c3c2.length, C1_LEN + C3_LEN + Buffer.byteLength(expected));
  assert.equal(sm2.decrypt(c1c3c2, D_HEX).toString('utf8'), expected);

  const c1c2c3 = Buffer.from(C1 + C2 + C3, 'hex');
  assert.equal(
    sm2.decrypt(c1c2c3, D_HEX, { mode: 'C1C2C3' }).toString('utf8'),
    expected
  );
});

test('encrypt→decrypt 往返：中文（两种密文布局）', () => {
  const message = '国密 SM2 公钥加密测试：中文、标点、emoji 🔐 与换行\n第二行。';
  const expected = Buffer.from(message, 'utf8');

  for (const mode of MODES) {
    const { ciphertext, plaintext } = roundtrip(message, mode);
    assertLayout(ciphertext, mode, expected.length);
    assert.deepEqual(plaintext, expected);
    assert.equal(plaintext.toString('utf8'), message);
  }
});

test('encrypt→decrypt 往返：空串（两种密文布局）', () => {
  for (const mode of MODES) {
    const { ciphertext, plaintext } = roundtrip('', mode);
    assertLayout(ciphertext, mode, 0);
    assert.equal(ciphertext.length, C1_LEN + C3_LEN);
    assert.deepEqual(plaintext, Buffer.alloc(0));
    assert.equal(sm2.decrypt(ciphertext, D_HEX, { mode }).length, 0);
  }
});

test('encrypt→decrypt 往返：1000 字节随机数据（两种密文布局）', () => {
  for (const mode of MODES) {
    const message = randomBytes(1000);
    const { ciphertext, plaintext } = roundtrip(message, mode);
    assertLayout(ciphertext, mode, 1000);
    assert.equal(plaintext.length, 1000);
    assert.deepEqual(plaintext, message);
  }
});

test('同一明文两次加密密文不同（随机 k），但都能解回', () => {
  for (const mode of MODES) {
    const message = 'SM2 随机化加密：相同明文应产生不同密文';
    const first = sm2.encrypt(message, PUB_04, { mode });
    const second = sm2.encrypt(message, PUB_04, { mode });

    assert.notEqual(first.toString('hex'), second.toString('hex'));
    assert.equal(sm2.decrypt(first, D_HEX, { mode }).toString('utf8'), message);
    assert.equal(sm2.decrypt(second, D_HEX, { mode }).toString('utf8'), message);
  }
});

test('篡改 C2 后 decrypt 抛中文 Error', () => {
  for (const mode of MODES) {
    const message = 'C2 完整性保护';
    const ciphertext = sm2.encrypt(message, PUB_04, { mode });
    const c2Offset = mode === 'C1C3C2' ? C1_LEN + C3_LEN : C1_LEN;

    const tampered = Buffer.from(ciphertext);
    tampered[c2Offset] ^= 0x01;

    assert.throws(
      () => sm2.decrypt(tampered, D_HEX, { mode }),
      /SM2 解密失败：C3 校验不通过/
    );
  }
});

test('篡改 C3 后 decrypt 抛中文 Error', () => {
  for (const mode of MODES) {
    const message = 'C3 完整性保护';
    const ciphertext = sm2.encrypt(message, PUB_04, { mode });
    const c3Offset = mode === 'C1C3C2' ? C1_LEN : ciphertext.length - C3_LEN;

    const tampered = Buffer.from(ciphertext);
    tampered[c3Offset + 31] ^= 0x80;

    assert.throws(
      () => sm2.decrypt(tampered, D_HEX, { mode }),
      /SM2 解密失败：C3 校验不通过/
    );
  }
});

test('篡改 C1 后 decrypt 抛中文 Error（C1 不在曲线上）', () => {
  const ciphertext = sm2.encrypt('C1 点校验', PUB_04);

  const tamperedX = Buffer.from(ciphertext);
  tamperedX[1] ^= 0x01;
  assert.throws(() => sm2.decrypt(tamperedX, D_HEX), /C1|密文/);

  const tamperedPrefix = Buffer.from(ciphertext);
  tamperedPrefix[0] = 0x02;
  assert.throws(() => sm2.decrypt(tamperedPrefix, D_HEX), /C1|密文/);
});

test('错误私钥解密：C3 校验不通过', () => {
  const message = '错误私钥不应解出明文';
  const ciphertext = sm2.encrypt(message, PUB_04);

  const other = sm2.getPublicKey('1'.padStart(64, '0'));
  assert.notEqual(other.x, PX);

  const otherPrivate = '1'.padStart(64, '0');
  assert.throws(
    () => sm2.decrypt(ciphertext, otherPrivate),
    /SM2 解密失败：C3 校验不通过/
  );

  // 用另一密钥加密后，本私钥同样无法解出。
  const otherCipher = sm2.encrypt(message, other.x + other.y);
  assert.throws(
    () => sm2.decrypt(otherCipher, D_HEX),
    /SM2 解密失败：C3 校验不通过/
  );
});

test('两种布局互不通用（非空明文按错误布局解密必然失败）', () => {
  const message = 'layout ordering matters';
  const c1c3c2 = sm2.encrypt(message, PUB_04, { mode: 'C1C3C2' });

  assert.throws(
    () => sm2.decrypt(c1c3c2, D_HEX, { mode: 'C1C2C3' }),
    /SM2 解密失败：C3 校验不通过/
  );
});

test('公钥支持 04||x||y、x||y、大写 hex、Buffer 与 { x, y }', () => {
  const message = 'public key formats';
  const fromXY = sm2.encrypt(message, PUB);
  const fromPrefixed = sm2.encrypt(message, PUB_04);

  assert.equal(sm2.decrypt(fromXY, D_HEX).toString('utf8'), message);
  assert.equal(sm2.decrypt(fromPrefixed, D_HEX).toString('utf8'), message);

  const upperPrefixed = sm2.encrypt(message, PUB_04.toUpperCase());
  assert.equal(sm2.decrypt(upperPrefixed, D_HEX).toString('utf8'), message);

  const fromBuffer = sm2.encrypt(message, Buffer.from(PUB_04, 'hex'));
  assert.equal(sm2.decrypt(fromBuffer, D_HEX).toString('utf8'), message);

  const fromObject = sm2.encrypt(message, { x: PX, y: PY });
  assert.equal(sm2.decrypt(fromObject, D_HEX).toString('utf8'), message);

  assert.equal(sm2.encrypt(message, PUB_04, { mode: 'c1c3c2' }).length,
    sm2.encrypt(message, PUB_04).length);
  assert.equal(
    sm2.decrypt(sm2.encrypt(message, PUB_04, { mode: 'c1c2c3' }), D_HEX, { mode: 'c1c2c3' })
      .toString('utf8'),
    message
  );
});

test('非法公钥抛中文 Error（不在曲线 / 长度错 / 非十六进制）', () => {
  const message = 'invalid public key';

  const offCurve = PX + PY.slice(0, -1) + '0';
  assert.throws(() => sm2.encrypt(message, offCurve), /公钥/);

  assert.throws(() => sm2.encrypt(message, 'f'.repeat(128)), /公钥/);
  assert.throws(() => sm2.encrypt(message, PUB.slice(0, 126)), /公钥/);
  assert.throws(() => sm2.encrypt(message, PUB_04.slice(0, 128)), /公钥/);
  assert.throws(() => sm2.encrypt(message, 'zz'.repeat(64)), /公钥/);
  assert.throws(() => sm2.encrypt(message, undefined), /公钥/);
  assert.throws(() => sm2.encrypt(message, ''), /公钥/);
});

test('密文长度不足 / 格式错误抛中文 Error', () => {
  assert.throws(() => sm2.decrypt(Buffer.alloc(0), D_HEX), /密文/);
  assert.throws(() => sm2.decrypt(Buffer.alloc(96), D_HEX), /C1|密文/);
  assert.throws(() => sm2.decrypt(Buffer.alloc(50), D_HEX), /密文/);
  assert.throws(() => sm2.decrypt('xyz', D_HEX), /密文/);
  assert.throws(() => sm2.decrypt('abc', D_HEX), /密文/);
  assert.throws(() => sm2.decrypt(123, D_HEX), /密文/);

  const valid = sm2.encrypt('truncate', PUB_04);
  assert.throws(() => sm2.decrypt(valid.subarray(0, 90), D_HEX), /C1|密文/);
  assert.throws(() => sm2.decrypt(valid.subarray(0, 64), D_HEX), /密文/);
});

test('密文接受 Buffer / Uint8Array / 十六进制字符串', () => {
  const message = 'ciphertext input types';
  const ciphertext = sm2.encrypt(message, PUB_04);

  assert.equal(sm2.decrypt(ciphertext, D_HEX).toString('utf8'), message);
  assert.equal(
    sm2.decrypt(new Uint8Array(ciphertext), D_HEX).toString('utf8'),
    message
  );
  assert.equal(
    sm2.decrypt(ciphertext.toString('hex'), D_HEX).toString('utf8'),
    message
  );
  assert.equal(
    sm2.decrypt(ciphertext.toString('hex').toUpperCase(), D_HEX).toString('utf8'),
    message
  );
});

test('mode 非法抛中文 Error', () => {
  const ciphertext = sm2.encrypt('mode check', PUB_04);

  assert.throws(() => sm2.encrypt('m', PUB_04, { mode: 'C1C3' }), /mode/);
  assert.throws(() => sm2.decrypt(ciphertext, D_HEX, { mode: 'C2C1C3' }), /mode/);
  assert.throws(() => sm2.encrypt('m', PUB_04, { mode: 123 }), /mode/);
});

test('参数格式错误抛中文 Error（message / 私钥）', () => {
  assert.throws(() => sm2.encrypt(123, PUB_04), /message 必须是/);
  assert.throws(() => sm2.encrypt(null, PUB_04), /message 必须是/);

  const ciphertext = sm2.encrypt('bad private key', PUB_04);
  assert.throws(() => sm2.decrypt(ciphertext, 'not-hex'), /私钥/);
  assert.throws(() => sm2.decrypt(ciphertext, '0'.repeat(64)), /私钥/);
});

test('加密不修改输入的 Buffer / Uint8Array', () => {
  const buffer = Buffer.from('不可变输入 buffer', 'utf8');
  const copy = Buffer.from(buffer);
  const ciphertext = sm2.encrypt(buffer, PUB_04);

  assert.deepEqual(buffer, copy);
  assert.deepEqual(sm2.decrypt(ciphertext, D_HEX), copy);

  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const bytesCopy = Uint8Array.from(bytes);
  const fromBytes = sm2.encrypt(bytes, PUB_04);
  assert.deepEqual(bytes, bytesCopy);
  assert.deepEqual(sm2.decrypt(fromBytes, D_HEX), Buffer.from(bytesCopy));
});
