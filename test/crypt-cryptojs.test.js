'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  parseOpenSslCiphertext,
  isPassphrase,
  buildKdfStep,
  roundTripCheck,
} = require('../app/crypt/cryptojs.js');

/** OpenSSL / CryptoJS 盐化密文魔数。 */
const MAGIC = Buffer.from('Salted__', 'ascii');

/**
 * 测试侧独立实现 EVP_BytesToKey 哈希链（MD5，单轮），
 * 不调用 kdf.js / 被测模块，用于生成逐字节可信的样本。
 */
function referenceEvpBytesToKey(password, salt, keyLen, ivLen, digest = 'md5') {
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

/**
 * 按 CryptoJS 口令模式构造样本：
 * 随机 8 字节 salt + EVP_BytesToKey(MD5) + AES-CBC/ECB + "Salted__" 头。
 */
function makeCryptoJsSample(spec) {
  const mode = spec.mode || 'cbc';
  const keyLen = spec.keyLen || 32;
  const ivLen = mode === 'ecb' ? 0 : (spec.ivLen === undefined ? 16 : spec.ivLen);
  const salt = crypto.randomBytes(8);
  const plaintextBuf = Buffer.isBuffer(spec.plaintext)
    ? spec.plaintext
    : Buffer.from(spec.plaintext, 'utf8');
  const { key, iv } = referenceEvpBytesToKey(spec.password, salt, keyLen, ivLen, 'md5');

  const cipherName = `aes-${keyLen * 8}-${mode}`;
  const cipher = crypto.createCipheriv(cipherName, key, mode === 'ecb' ? null : iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const openssl = Buffer.concat([MAGIC, salt, ciphertext]);

  return {
    name: spec.name,
    password: spec.password,
    mode,
    keyLen,
    ivLen,
    plaintext: spec.plaintext,
    plaintextBuf,
    salt,
    key,
    iv,
    ciphertext,
    openssl,
    b64: openssl.toString('base64'),
    saltHex: salt.toString('hex'),
  };
}

const SAMPLE_SPECS = [
  {
    name: 'CBC/256：中文明文 + emoji',
    password: '口令-Passw0rd!',
    plaintext: 'CryptoJS 口令模式：你好，世界 🌍',
    mode: 'cbc',
    keyLen: 32,
    ivLen: 16,
  },
  {
    name: 'CBC/256：恰好 16 字节块边界',
    password: 'block-boundary',
    plaintext: Buffer.from('0123456789abcdef', 'ascii'),
    mode: 'cbc',
    keyLen: 32,
    ivLen: 16,
  },
  {
    name: 'CBC/128：纯中文明文',
    password: '中文口令🔑',
    plaintext: '加解密工作台',
    mode: 'cbc',
    keyLen: 16,
    ivLen: 16,
  },
  {
    name: 'ECB/256：无 IV 模式',
    password: 'ecb-passphrase',
    plaintext: 'ECB 模式没有 IV',
    mode: 'ecb',
    keyLen: 32,
    ivLen: 0,
  },
];

const SAMPLES = SAMPLE_SPECS.map(makeCryptoJsSample);

/**
 * 断言回调抛出中文 Error，并可选匹配进一步信息。
 * @param {() => unknown} fn
 * @param {RegExp} [pattern]
 */
function assertChineseError(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof Error, '应抛出 Error 实例');
    assert.match(error.message, /[\u4e00-\u9fa5]/, `错误信息必须是中文: ${error.message}`);
    if (pattern) {
      assert.match(error.message, pattern);
    }
    return true;
  });
}

test('parseOpenSslCiphertext：识别 Salted__ 头，salt 逐字节相等', () => {
  for (const sample of SAMPLES) {
    assert.ok(
      sample.b64.startsWith('U2FsdGVkX1'),
      `${sample.name}: base64 应以 U2FsdGVkX1 开头`,
    );

    const parsed = parseOpenSslCiphertext(sample.b64);
    assert.equal(parsed.salted, true, `${sample.name}: salted`);
    assert.ok(Buffer.isBuffer(parsed.salt), `${sample.name}: salt 应为 Buffer`);
    assert.equal(parsed.salt.length, 8, `${sample.name}: salt 长度`);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(parsed.salt[i], sample.salt[i], `${sample.name}: salt 第 ${i} 字节`);
    }
    assert.deepEqual(parsed.salt, sample.salt, `${sample.name}: salt 整体`);
    assert.deepEqual(parsed.ciphertext, sample.ciphertext, `${sample.name}: 纯密文`);
    assert.equal(
      parsed.ciphertext.length,
      sample.openssl.length - 16,
      `${sample.name}: 去掉 8 字节魔数 + 8 字节 salt`,
    );

    // 原始 Buffer 输入与 base64 字符串输入结果一致。
    const fromBuffer = parseOpenSslCiphertext(sample.openssl);
    assert.deepEqual(fromBuffer, parsed, `${sample.name}: Buffer 输入`);

    // 带换行/空白的 base64 仍可解析。
    const wrapped = sample.b64.replace(/(.{20})/g, '$1\n  ');
    assert.deepEqual(parseOpenSslCiphertext(wrapped), parsed, `${sample.name}: 空白容错`);
  }
});

test('parseOpenSslCiphertext：16 字节块边界的密文长度符合分组填充', () => {
  const sample = SAMPLES[1];
  assert.equal(sample.plaintextBuf.length, 16, '样本明文应恰好 16 字节');
  // 恰好整块时 PKCS#7 仍需追加一整块填充。
  assert.equal(sample.ciphertext.length, 32, '16 字节明文的 CBC 密文应为 32 字节');
  assert.equal(sample.openssl.length, 48, 'Salted__ + salt + 密文总长应为 48 字节');
});

test('buildKdfStep：生成可直接下发的工作台步骤，并还原纯密文与 salt', () => {
  const expectedStepKeys = [
    'type',
    'dir',
    'mode',
    'keySource',
    'kdfAlgo',
    'password',
    'salt',
    'saltEnc',
    'padding',
  ].sort();

  for (const sample of SAMPLES) {
    const built = buildKdfStep({
      passphrase: sample.password,
      ciphertextB64: sample.b64,
      mode: sample.mode,
      keyLen: sample.keyLen,
      ivLen: sample.ivLen,
    });

    assert.deepEqual(
      Object.keys(built.step).sort(),
      expectedStepKeys,
      `${sample.name}: 步骤字段与约定一致`,
    );
    assert.equal(built.step.type, 'aes', `${sample.name}: type`);
    assert.equal(built.step.dir, 'decrypt', `${sample.name}: dir`);
    assert.equal(built.step.mode, sample.mode, `${sample.name}: mode`);
    assert.equal(built.step.keySource, 'kdf', `${sample.name}: keySource`);
    assert.equal(built.step.kdfAlgo, 'evp-md5', `${sample.name}: kdfAlgo`);
    assert.equal(built.step.password, sample.password, `${sample.name}: password`);
    assert.equal(built.step.salt, sample.saltHex, `${sample.name}: salt`);
    assert.equal(built.step.saltEnc, 'hex', `${sample.name}: saltEnc`);
    assert.equal(built.step.padding, 'auto', `${sample.name}: padding`);

    assert.equal(built.saltHex, sample.saltHex, `${sample.name}: 返回的 saltHex`);
    assert.equal(
      built.ciphertextB64,
      sample.ciphertext.toString('base64'),
      `${sample.name}: 去掉 salt 头后的密文 base64`,
    );

    // 用还原出的 salt 与纯密文可重新拼回原始 OpenSSL 密文。
    const rebuilt = Buffer.concat([
      MAGIC,
      Buffer.from(built.saltHex, 'hex'),
      Buffer.from(built.ciphertextB64, 'base64'),
    ]);
    assert.deepEqual(rebuilt, sample.openssl, `${sample.name}: 重新拼接后与原始密文一致`);
  }
});

test('roundTripCheck：3 组以上样本（含中文与块边界）均能解回原明文', () => {
  assert.ok(SAMPLES.length >= 3, '至少 3 组样本');

  for (const sample of SAMPLES) {
    const ok = roundTripCheck({
      passphrase: sample.password,
      ciphertextB64: sample.b64,
      plaintext: sample.plaintext,
      mode: sample.mode,
      keyLen: sample.keyLen,
      ivLen: sample.ivLen,
    });
    assert.equal(ok, true, `${sample.name}: roundTripCheck 应返回 true`);

    // Buffer 形式的明文同样支持。
    const okBuffer = roundTripCheck({
      passphrase: sample.password,
      ciphertextB64: sample.openssl,
      plaintext: sample.plaintextBuf,
      mode: sample.mode,
      keyLen: sample.keyLen,
      ivLen: sample.ivLen,
    });
    assert.equal(okBuffer, true, `${sample.name}: Buffer 输入应返回 true`);
  }
});

test('roundTripCheck：错误口令或错误明文返回 false', () => {
  const sample = SAMPLES[0];

  assert.equal(
    roundTripCheck({
      passphrase: '错误的口令',
      ciphertextB64: sample.b64,
      plaintext: sample.plaintext,
      mode: sample.mode,
      keyLen: sample.keyLen,
      ivLen: sample.ivLen,
    }),
    false,
    '错误口令不应匹配明文',
  );

  assert.equal(
    roundTripCheck({
      passphrase: sample.password,
      ciphertextB64: sample.b64,
      plaintext: '这段明文与样本不一致',
      mode: sample.mode,
      keyLen: sample.keyLen,
      ivLen: sample.ivLen,
    }),
    false,
    '明文不一致应返回 false',
  );
});

test('非 Salted 输入：salted=false、salt=null，buildKdfStep 抛中文错误', () => {
  const raw = Buffer.from('这不是 CryptoJS 口令密文，只是普通字节。', 'utf8');
  const b64 = raw.toString('base64');
  assert.equal(b64.startsWith('U2FsdGVkX1'), false, '样本不应以 Salted__ 开头');

  const parsed = parseOpenSslCiphertext(b64);
  assert.equal(parsed.salted, false);
  assert.equal(parsed.salt, null);
  assert.deepEqual(parsed.ciphertext, raw);

  const parsedFromBuffer = parseOpenSslCiphertext(raw);
  assert.equal(parsedFromBuffer.salted, false);
  assert.equal(parsedFromBuffer.salt, null);
  assert.deepEqual(parsedFromBuffer.ciphertext, raw);

  assertChineseError(
    () => buildKdfStep({ passphrase: '任意口令', ciphertextB64: b64 }),
    /不是 CryptoJS 口令模式|缺少 salt|Salted__/,
  );
  assertChineseError(
    () => roundTripCheck({ passphrase: '任意口令', ciphertextB64: b64, plaintext: 'x' }),
    /不是 CryptoJS 口令模式|缺少 salt|Salted__/,
  );
});

test('parseOpenSslCiphertext：Salted__ 头不完整（缺 8 字节 salt）抛中文错误', () => {
  // 仅 Salted__ + 4 字节，salt 不足 8 字节。
  const truncated = Buffer.concat([MAGIC, Buffer.from([0x01, 0x02, 0x03, 0x04])]);
  assertChineseError(
    () => parseOpenSslCiphertext(truncated),
    /不完整|缺少 8 字节 salt/,
  );

  // "Salted__A" 的 base64 解码后为 9 字节（Salted__ + 1 字节），同样不完整。
  const magicPlusOne = Buffer.concat([MAGIC, Buffer.from([0x41])]).toString('base64');
  assertChineseError(
    () => parseOpenSslCiphertext(magicPlusOne),
    /不完整|缺少 8 字节 salt/,
  );

  // 恰好 Salted__（8 字节）也缺少 salt。
  assertChineseError(() => parseOpenSslCiphertext(MAGIC), /不完整|缺少 8 字节 salt/);
});

test('isPassphrase：string=true，WordArray 形状=false，其它抛中文错误', () => {
  assert.equal(isPassphrase('passphrase'), true);
  assert.equal(isPassphrase(''), true, '空字符串仍是口令模式');
  assert.equal(isPassphrase('中文口令🔑'), true);

  assert.equal(isPassphrase({ words: [0x11223344, 0x55667788], sigBytes: 8 }), false);
  assert.equal(isPassphrase({ words: [], sigBytes: 0 }), false, '空 WordArray 也是直接 key');
  assert.equal(
    isPassphrase({ words: [-1, 0x7fffffff], sigBytes: 8 }),
    false,
    'CryptoJS 的有符号 32 位 word 应被接受',
  );

  const invalidArgs = [
    null,
    undefined,
    123,
    true,
    [],
    Buffer.from('key'),
    {},
    { words: [], sigBytes: 4 },
    { words: [], sigBytes: -1 },
    { words: [], sigBytes: '8' },
    { words: 'not-an-array', sigBytes: 0 },
    { words: [], sigBytes: 0.5 },
  ];
  for (const bad of invalidArgs) {
    assertChineseError(() => isPassphrase(bad), /keyArg 必须是字符串.*WordArray/);
  }
});

test('非法输入（空值、乱码 base64）抛中文 Error', () => {
  const emptyInputs = ['', '   ', '\n\t ', Buffer.alloc(0), null, undefined, 0, [], {}];
  for (const bad of emptyInputs) {
    assertChineseError(() => parseOpenSslCiphertext(bad), /密文不能为空|密文必须是 base64 字符串或 Buffer/);
  }

  const garbageInputs = [
    '!!!!',
    'not-base64!!!',
    '这不是 base64',
    'U2FsdGVkX1@@@',
    'abcde',
    '====',
    'AB CD EF!',
  ];
  for (const bad of garbageInputs) {
    assertChineseError(() => parseOpenSslCiphertext(bad), /合法的 base64 字符串/);
  }
});

test('buildKdfStep / roundTripCheck：参数校验抛中文错误', () => {
  const sample = SAMPLES[0];

  assertChineseError(() => buildKdfStep(null), /配置对象/);
  assertChineseError(
    () => buildKdfStep({ passphrase: 123, ciphertextB64: sample.b64 }),
    /passphrase 必须是字符串口令/,
  );
  assertChineseError(
    () => buildKdfStep({ passphrase: 'x', ciphertextB64: sample.b64, mode: '  ' }),
    /mode 必须是非空字符串/,
  );
  assertChineseError(
    () => buildKdfStep({ passphrase: 'x', ciphertextB64: sample.b64, keyLen: 20 }),
    /keyLen 必须是 16 \/ 24 \/ 32/,
  );
  assertChineseError(
    () => buildKdfStep({ passphrase: 'x', ciphertextB64: sample.b64, ivLen: -1 }),
    /ivLen 必须是非负整数/,
  );

  assertChineseError(() => roundTripCheck(null), /配置对象/);
  assertChineseError(
    () =>
      roundTripCheck({
        passphrase: 'x',
        ciphertextB64: sample.b64,
        plaintext: 'x',
        mode: 'gcm',
      }),
    /仅支持 cbc \/ ecb/,
  );
  assertChineseError(
    () =>
      roundTripCheck({
        passphrase: 'x',
        ciphertextB64: sample.b64,
        plaintext: 'x',
        mode: 'cbc',
        ivLen: 8,
      }),
    /CBC 模式的 ivLen 必须是 16/,
  );
  assertChineseError(
    () =>
      roundTripCheck({
        passphrase: 'x',
        ciphertextB64: sample.b64,
        plaintext: 123,
        mode: 'cbc',
      }),
    /plaintext 必须是字符串或 Buffer/,
  );
});
