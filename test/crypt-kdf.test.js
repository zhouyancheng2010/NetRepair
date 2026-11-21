'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { evpBytesToKey, pbkdf2, derive } = require('../app/crypt/kdf.js');

/**
 * 测试侧独立实现 EVP_BytesToKey 哈希链，仅使用 node:crypto，
 * 不调用被测的 evpBytesToKey，用于逐字节对照。
 */
function referenceEvpBytesToKey(password, salt, keyLen, ivLen, digest) {
  const passwordBuf = Buffer.isBuffer(password) ? password : Buffer.from(password, 'utf8');
  let previous = Buffer.alloc(0);
  const blocks = [];
  let produced = 0;

  while (produced < keyLen + ivLen) {
    const block = crypto
      .createHash(digest)
      .update(previous)
      .update(passwordBuf)
      .update(salt)
      .digest();
    blocks.push(block);
    previous = block;
    produced += block.length;
  }

  const material = Buffer.concat(blocks, produced);
  return {
    key: material.subarray(0, keyLen),
    iv: material.subarray(keyLen, keyLen + ivLen),
  };
}

test('pbkdf2：RFC 6070 HMAC-SHA1 测试向量', () => {
  const salt = Buffer.from('salt', 'utf8');

  assert.equal(
    pbkdf2('password', salt, 1, 20, 'sha1').toString('hex'),
    '0c60c80f961f0e71f3a9b524af6012062fe037a6',
  );
  assert.equal(
    pbkdf2('password', salt, 2, 20, 'sha1').toString('hex'),
    'ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957',
  );
  // RFC 6070 补充向量：c=4096, dkLen=20
  assert.equal(
    pbkdf2('password', salt, 4096, 20, 'sha1').toString('hex'),
    '4b007901b765489abead49d926f721d065a429c1',
  );
});

test('pbkdf2：默认 digest 为 sha256', () => {
  const salt = Buffer.from('demo-salt', 'utf8');
  const expected = crypto.pbkdf2Sync('password', salt, 3, 40, 'sha256');

  assert.deepEqual(pbkdf2('password', salt, 3, 40), expected);
});

test('evpBytesToKey：与独立哈希链实现逐字节一致（md5 / sha256，多种长度）', () => {
  const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const password = '口令-Passw0rd!';
  const cases = [
    { digest: 'md5', keyLen: 16, ivLen: 16 },
    { digest: 'md5', keyLen: 32, ivLen: 8 },
    { digest: 'md5', keyLen: 48, ivLen: 24 },
    { digest: 'sha256', keyLen: 32, ivLen: 16 },
    { digest: 'sha256', keyLen: 40, ivLen: 20 },
    { digest: 'sha256', keyLen: 7, ivLen: 5 },
  ];

  for (const { digest, keyLen, ivLen } of cases) {
    const label = `${digest} keyLen=${keyLen} ivLen=${ivLen}`;
    const actual = evpBytesToKey(password, salt, keyLen, ivLen, digest);
    const expected = referenceEvpBytesToKey(password, salt, keyLen, ivLen, digest);

    assert.equal(actual.key.length, keyLen, `${label}: key 长度`);
    assert.equal(actual.iv.length, ivLen, `${label}: iv 长度`);
    assert.equal(actual.key.toString('hex'), expected.key.toString('hex'), `${label}: key 内容`);
    assert.equal(actual.iv.toString('hex'), expected.iv.toString('hex'), `${label}: iv 内容`);

    // 拼接后必须等于哈希链截取出的前 keyLen + ivLen 字节。
    assert.equal(
      Buffer.concat([actual.key, actual.iv]).toString('hex'),
      Buffer.concat([expected.key, expected.iv]).toString('hex'),
      `${label}: key/iv 拼接切分`,
    );
    assert.notEqual(actual.key.toString('hex'), actual.iv.toString('hex'), `${label}: key 与 iv 不应相同`);
  }
});

test('evpBytesToKey：默认 digest 为 md5', () => {
  const salt = Buffer.from('saltsalt', 'utf8');
  const actual = evpBytesToKey('p', salt, 16, 16);
  const expected = referenceEvpBytesToKey('p', salt, 16, 16, 'md5');

  assert.deepEqual(actual.key, expected.key);
  assert.deepEqual(actual.iv, expected.iv);
});

test('evpBytesToKey：string 与 Buffer 口令等价（UTF-8 编码）', () => {
  const salt = Buffer.from('saltsalt', 'utf8');
  const fromString = evpBytesToKey('中文口令🔑', salt, 24, 16, 'sha256');
  const fromBuffer = evpBytesToKey(Buffer.from('中文口令🔑', 'utf8'), salt, 24, 16, 'sha256');

  assert.deepEqual(fromString.key, fromBuffer.key);
  assert.deepEqual(fromString.iv, fromBuffer.iv);
});

test('derive：四种 algo 均返回期望长度的 key/iv', () => {
  const salt = Buffer.from('0011223344556677', 'hex');
  const cases = [
    { algo: 'evp-md5', keyLen: 32, ivLen: 16 },
    { algo: 'evp-sha256', keyLen: 32, ivLen: 16 },
    { algo: 'pbkdf2-sha256', keyLen: 32, ivLen: 16, iterations: 1000 },
    { algo: 'pbkdf2-sha1', keyLen: 20, ivLen: 8, iterations: 1000 },
  ];

  for (const spec of cases) {
    const result = derive({
      algo: spec.algo,
      password: 'secret',
      salt,
      iterations: spec.iterations,
      keyLen: spec.keyLen,
      ivLen: spec.ivLen,
    });

    assert.ok(Buffer.isBuffer(result.key), `${spec.algo}: key 应为 Buffer`);
    assert.ok(Buffer.isBuffer(result.iv), `${spec.algo}: iv 应为 Buffer`);
    assert.equal(result.key.length, spec.keyLen, `${spec.algo}: key 长度`);
    assert.equal(result.iv.length, spec.ivLen, `${spec.algo}: iv 长度`);
  }
});

test('derive：evp-md5 的结果与 evpBytesToKey 一致', () => {
  const salt = Buffer.from('0011223344556677', 'hex');
  const spec = { algo: 'evp-md5', password: 'secret', salt, keyLen: 32, ivLen: 16 };

  assert.deepEqual(derive(spec), evpBytesToKey('secret', salt, 32, 16, 'md5'));
});

test('derive：pbkdf2-sha256 按 keyLen+ivLen 一次派生后切分', () => {
  const salt = Buffer.from('0011223344556677', 'hex');
  const material = pbkdf2('secret', salt, 1000, 48, 'sha256');
  const result = derive({
    algo: 'pbkdf2-sha256',
    password: 'secret',
    salt,
    iterations: 1000,
    keyLen: 32,
    ivLen: 16,
  });

  assert.deepEqual(result.key, material.subarray(0, 32));
  assert.deepEqual(result.iv, material.subarray(32));
});

test('derive：pbkdf2 省略 iterations 时使用默认迭代次数', () => {
  const salt = Buffer.from('0011223344556677', 'hex');
  const spec = { algo: 'pbkdf2-sha1', password: 'secret', salt, keyLen: 20, ivLen: 8 };

  const first = derive(spec);
  const second = derive(spec);

  assert.equal(first.key.length, 20);
  assert.equal(first.iv.length, 8);
  assert.deepEqual(first, second);
});

test('非法参数抛出中文错误', () => {
  const salt = Buffer.from('saltsalt', 'utf8');

  assert.throws(
    () => derive({ algo: 'aes-256', password: 'x', salt, keyLen: 16, ivLen: 16 }),
    /不支持的 algo/,
  );
  assert.throws(
    () => derive({ algo: 'toString', password: 'x', salt, keyLen: 16, ivLen: 16 }),
    /不支持的 algo/,
  );
  assert.throws(() => derive(null), /配置对象/);
  assert.throws(
    () => derive({ algo: 'evp-sha256', password: 'x', salt, keyLen: 16 }),
    /spec\.ivLen 必须是非负整数/,
  );
  assert.throws(
    () =>
      derive({
        algo: 'pbkdf2-sha256',
        password: 'x',
        salt,
        iterations: 0,
        keyLen: 16,
        ivLen: 16,
      }),
    /spec\.iterations 必须是正整数/,
  );

  assert.throws(() => evpBytesToKey(123, salt, 16, 16), /password 必须是 string 或 Buffer/);
  assert.throws(() => evpBytesToKey('x', 'salt', 16, 16), /salt 必须是 Buffer/);
  assert.throws(() => evpBytesToKey('x', salt, 0, 16), /keyLen 必须是正整数/);
  assert.throws(() => evpBytesToKey('x', salt, 16, -1), /ivLen 必须是非负整数/);
  assert.throws(() => evpBytesToKey('x', salt, 16, 16, 'sha512'), /不支持的 digest/);

  assert.throws(() => pbkdf2('x', salt, 0, 16), /iterations 必须是正整数/);
  assert.throws(() => pbkdf2('x', salt, 1, 0), /keyLen 必须是正整数/);
  assert.throws(() => pbkdf2('x', 'salt', 1, 16), /salt 必须是 Buffer/);
  assert.throws(() => pbkdf2('x', salt, 1, 16, 'not-a-real-digest'), /不支持的 digest/);
});
