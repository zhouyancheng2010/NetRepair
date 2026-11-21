'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const rsaCheck = require('../app/crypt/rsa-check.js');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPkcs1Pem = publicKey.export({ type: 'pkcs1', format: 'pem' });
const privatePkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' });

const MESSAGE = Buffer.from('安全卫士 RSA 复算核对测试 🚀 — NetRepair', 'utf8');

const ENCRYPT_PADDINGS = [
  {
    name: 'pkcs1',
    constant: crypto.constants.RSA_PKCS1_PADDING,
  },
  {
    name: 'oaep',
    constant: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
  },
];

/**
 * 断言错误是 Error、消息包含中文，并可选匹配指定模式。
 */
function isReadableChineseError(pattern) {
  return (error) => {
    assert.ok(error instanceof Error, '应当抛出 Error');
    assert.match(error.message, /[\u4e00-\u9fff]/u, `错误信息应包含中文：${error.message}`);
    if (pattern) {
      assert.match(error.message, pattern);
    }
    return true;
  };
}

/**
 * 按指定填充模式加密；key 可以是公钥或私钥 PEM。
 * 使用私钥时 node:crypto 会自动推导出对应公钥，效果等价于公钥加密。
 */
function encrypt(pem, data, paddingSpec) {
  const options = {
    key: pem,
    padding: paddingSpec.constant,
  };
  if (paddingSpec.name === 'oaep') {
    options.oaepHash = paddingSpec.oaepHash;
  }
  return crypto.publicEncrypt(options, data);
}

test('RSA 加密带随机填充：同一明文两次加密密文不同，不能复算比对', () => {
  for (const spec of ENCRYPT_PADDINGS) {
    const first = encrypt(publicPem, MESSAGE, spec);
    const second = encrypt(publicPem, MESSAGE, spec);

    assert.ok(Buffer.isBuffer(first));
    assert.ok(Buffer.isBuffer(second));
    assert.equal(first.length, 256);
    assert.notDeepEqual(
      first,
      second,
      `${spec.name} 加密两次应因随机填充得到不同密文`,
    );
    assert.notEqual(first.toString('hex'), second.toString('hex'));

    // 两份不同密文解出的明文仍然相同，说明差异只来自随机填充。
    assert.deepEqual(
      rsaCheck.decryptWithPrivateKey(privatePem, first, { padding: spec.name }),
      MESSAGE,
    );
    assert.deepEqual(
      rsaCheck.decryptWithPrivateKey(privatePem, second, { padding: spec.name }),
      MESSAGE,
    );

    const capability = rsaCheck.canReencryptMatch(spec.name);
    assert.equal(capability.possible, false);
    assert.match(capability.reason, /[\u4e00-\u9fff]/u);
    assert.match(capability.reason, /随机/u);
  }
});

test('私钥加密（等价公钥加密）可由 decryptWithPrivateKey 解回，base64/hex 密文均支持', () => {
  for (const spec of ENCRYPT_PADDINGS) {
    const ciphertext = encrypt(privatePem, MESSAGE, spec);

    const fromBase64 = rsaCheck.decryptWithPrivateKey(
      privatePem,
      ciphertext.toString('base64'),
      { padding: spec.name, ciphertextEnc: 'base64' },
    );
    assert.deepEqual(fromBase64, MESSAGE, `${spec.name} base64 密文应能解回明文`);

    const fromHex = rsaCheck.decryptWithPrivateKey(
      privatePem,
      ciphertext.toString('hex'),
      { padding: spec.name, ciphertextEnc: 'hex' },
    );
    assert.deepEqual(fromHex, MESSAGE, `${spec.name} hex 密文应能解回明文`);

    const fromBuffer = rsaCheck.decryptWithPrivateKey(privatePem, ciphertext, {
      padding: spec.name,
    });
    assert.deepEqual(fromBuffer, MESSAGE);
  }

  // 默认 padding 为 pkcs1、默认 ciphertextEnc 为 base64。
  const defaultCiphertext = encrypt(privatePem, MESSAGE, ENCRYPT_PADDINGS[0]);
  assert.deepEqual(
    rsaCheck.decryptWithPrivateKey(privatePem, defaultCiphertext.toString('base64')),
    MESSAGE,
  );
});

test('PKCS#1 v1.5 签名是确定性的，compareSignature 可复算并逐字节比对', () => {
  const first = rsaCheck.signDeterministic(privatePem, MESSAGE, { hash: 'sha256' });
  const second = rsaCheck.signDeterministic(privatePem, MESSAGE, { hash: 'sha256' });

  assert.ok(Buffer.isBuffer(first));
  assert.equal(first.length, 256);
  assert.deepEqual(first, second, '相同私钥、数据和 hash 的 PKCS#1 v1.5 签名应逐字节相同');
  assert.deepEqual(
    rsaCheck.signDeterministic(privatePkcs1Pem, MESSAGE, { hash: 'sha256' }),
    first,
    'PKCS#8 与 PKCS#1 私钥应产生相同签名',
  );

  assert.equal(rsaCheck.verifySignature(publicPem, MESSAGE, first), true);
  assert.equal(rsaCheck.verifySignature(privatePem, MESSAGE, first), true);

  const good = rsaCheck.compareSignature({
    pem: privatePem,
    data: MESSAGE,
    signature: first.toString('base64'),
    hash: 'sha256',
  });
  assert.equal(good.ok, true);
  assert.equal(good.match, true);
  assert.equal(good.computedB64, first.toString('base64'));
  assert.equal(good.error, undefined);

  const goodFromBuffer = rsaCheck.compareSignature({
    pem: privatePem,
    data: MESSAGE,
    signature: first,
  });
  assert.equal(goodFromBuffer.ok, true);
  assert.equal(goodFromBuffer.match, true);

  const tamperedData = Buffer.from(MESSAGE);
  tamperedData[0] ^= 0x01;

  const badData = rsaCheck.compareSignature({
    pem: privatePem,
    data: tamperedData,
    signature: first.toString('base64'),
  });
  assert.equal(badData.ok, true);
  assert.equal(badData.match, false);

  const otherSignature = rsaCheck.signDeterministic(privatePem, Buffer.from('另一段数据'));
  const badSignature = rsaCheck.compareSignature({
    pem: privatePem,
    data: MESSAGE,
    signature: otherSignature,
  });
  assert.equal(badSignature.ok, true);
  assert.equal(badSignature.match, false);

  const tamperedSignature = Buffer.from(first);
  tamperedSignature[tamperedSignature.length - 1] ^= 0xff;
  assert.equal(
    rsaCheck.compareSignature({
      pem: privatePem,
      data: MESSAGE,
      signature: tamperedSignature,
    }).match,
    false,
  );
  assert.equal(rsaCheck.verifySignature(publicPem, MESSAGE, tamperedSignature), false);
  assert.equal(rsaCheck.verifySignature(publicPem, tamperedData, first), false);
});

test('inspectKey 返回正确的类型、位数与公钥 DER 指纹', () => {
  const expectedFingerprint = crypto.createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');

  const publicInfo = rsaCheck.inspectKey(publicPem);
  assert.deepEqual(publicInfo, {
    type: 'public',
    bits: 2048,
    modulusLength: 2048,
    fingerprintSha256: expectedFingerprint,
  });
  assert.match(publicInfo.fingerprintSha256, /^[0-9a-f]{64}$/u);

  const privateInfo = rsaCheck.inspectKey(privatePem);
  assert.deepEqual(privateInfo, {
    type: 'private',
    bits: 2048,
    modulusLength: 2048,
    fingerprintSha256: expectedFingerprint,
  });

  // 同一密钥对中的公钥，无论 SPKI 还是 PKCS#1 编码，指纹都应一致。
  const pkcs1PublicInfo = rsaCheck.inspectKey(publicPkcs1Pem);
  assert.equal(pkcs1PublicInfo.type, 'public');
  assert.equal(pkcs1PublicInfo.bits, 2048);
  assert.equal(pkcs1PublicInfo.fingerprintSha256, expectedFingerprint);

  const pkcs1PrivateInfo = rsaCheck.inspectKey(privatePkcs1Pem);
  assert.equal(pkcs1PrivateInfo.type, 'private');
  assert.equal(pkcs1PrivateInfo.fingerprintSha256, expectedFingerprint);
});

test('公钥调用 decryptWithPrivateKey 与 compareSignature 均抛出/返回中文错误', () => {
  const ciphertext = encrypt(publicPem, MESSAGE, ENCRYPT_PADDINGS[0]);

  assert.throws(
    () => rsaCheck.decryptWithPrivateKey(publicPem, ciphertext.toString('base64')),
    isReadableChineseError(/私钥/u),
  );

  assert.throws(
    () => rsaCheck.signDeterministic(publicPem, MESSAGE),
    isReadableChineseError(/私钥/u),
  );

  const compared = rsaCheck.compareSignature({
    pem: publicPem,
    data: MESSAGE,
    signature: Buffer.alloc(256),
  });
  assert.equal(compared.ok, false);
  assert.equal(compared.match, false);
  assert.equal(compared.computedB64, null);
  assert.match(compared.error, /[\u4e00-\u9fff]/u);
  assert.match(compared.error, /私钥/u);
});

test('非法 PEM 与非法输入抛出可读中文错误', () => {
  const invalidPems = [
    'this is not a pem key',
    '-----BEGIN PUBLIC KEY-----\nZm9vYmFy\n-----END PUBLIC KEY-----\n',
    '',
  ];

  for (const badPem of invalidPems) {
    assert.throws(
      () => rsaCheck.inspectKey(badPem),
      isReadableChineseError(/PEM/u),
      `inspectKey 应拒绝非法 PEM：${badPem}`,
    );
    assert.throws(
      () => rsaCheck.signDeterministic(badPem, MESSAGE),
      isReadableChineseError(/PEM/u),
    );
    assert.throws(
      () => rsaCheck.verifySignature(badPem, MESSAGE, Buffer.alloc(256)),
      isReadableChineseError(/PEM/u),
    );
    assert.throws(
      () => rsaCheck.decryptWithPrivateKey(badPem, Buffer.alloc(256)),
      isReadableChineseError(/PEM/u),
    );
  }

  assert.throws(
    () => rsaCheck.decryptWithPrivateKey(privatePem, '不是 base64 的密文！！！', {
      ciphertextEnc: 'base64',
    }),
    isReadableChineseError(/base64/u),
  );
  assert.throws(
    () => rsaCheck.decryptWithPrivateKey(privatePem, 'zz', { ciphertextEnc: 'hex' }),
    isReadableChineseError(/hex/u),
  );
  assert.throws(
    () => rsaCheck.decryptWithPrivateKey(privatePem, Buffer.alloc(256), {
      padding: 'pss',
    }),
    isReadableChineseError(/padding/u),
  );

  const { publicKey: ecPublicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  assert.throws(
    () => rsaCheck.inspectKey(ecPublicKey.export({ type: 'spki', format: 'pem' })),
    isReadableChineseError(/RSA/u),
  );
});

test('explainEncryptionRandomness 返回非空中文说明', () => {
  const explanation = rsaCheck.explainEncryptionRandomness();
  assert.equal(typeof explanation, 'string');
  assert.ok(explanation.trim().length > 20);
  assert.match(explanation, /[\u4e00-\u9fff]/u);
  assert.match(explanation, /随机/u);
  assert.match(explanation, /签名/u);
  assert.match(explanation, /PKCS#1 v1\.5/u);
});
