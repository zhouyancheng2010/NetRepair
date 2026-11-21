'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const sm2 = require('../app/crypt/sm2.js');

// GB/T 32918.5 示例向量：私钥、公钥与固定 k 的签名结果。
const D_HEX = '3945208f7b2144b13f36e38ac6d39f95889393692860b51a42fb81ef4df7c5b8';
const PX = '09f9df311e5421a150dd7d161e4bc5c672179fad1833fc076bb08ff356f35020';
const PY = 'ccea490ce26775a52dc6ea718cc1aa600aed05fbf35e084a6632f6072da9ad13';
const PUB = PX + PY;
const KNOWN_SIG = Buffer.from(
  'f5a03b0648d2c4630eeac513e1bb81a15944da3827d5b74143ac7eaceee720b3' +
  'b1b6aa29df212fd8763182bc0d421ca1bb9038fd1f7f42d4840b69c485bbc1aa',
  'hex'
);

const SM2_N_HEX = 'fffffffeffffffffffffffffffffffff7203df6b21c6052b53bbf40939d54123';

// 曲线参数，仅用于在测试中独立计算 ZA。
const CURVE_A = 'fffffffeffffffffffffffffffffffffffffffff00000000fffffffffffffffc';
const CURVE_B = '28e9fa9e9d9f5e344d5a9e4bcf6509a7f39789f515ab8f92ddbcbd414d940e93';
const CURVE_GX = '32c4ae2c1f1981195f9904466a39c9948fe30bbff2660be1715a4589334c74c7';
const CURVE_GY = 'bc3736a2f4f6779c59bdcee36b692153d0a9877cc62a474002df32e52139f0a0';

function computeZA(userId = '1234567812345678') {
  const id = Buffer.from(userId, 'utf8');
  const entl = Buffer.alloc(2);
  entl.writeUInt16BE(id.length * 8, 0);
  return sm2.sm3(Buffer.concat([
    entl,
    id,
    Buffer.from(CURVE_A, 'hex'),
    Buffer.from(CURVE_B, 'hex'),
    Buffer.from(CURVE_GX, 'hex'),
    Buffer.from(CURVE_GY, 'hex'),
    Buffer.from(PX, 'hex'),
    Buffer.from(PY, 'hex')
  ]));
}

function hex32(value) {
  return value.toString(16).padStart(64, '0');
}

test('SM3 标准向量：abc 与空串', () => {
  const abc = sm2.sm3('abc');
  assert.ok(Buffer.isBuffer(abc));
  assert.equal(abc.length, 32);
  assert.equal(abc.toString('hex'), '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0');
  assert.equal(
    sm2.sm3('').toString('hex'),
    '1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b'
  );
});

test('SM3 64 字节分组边界向量（"abcd" 重复 16 次）', () => {
  assert.equal(
    sm2.sm3('abcd'.repeat(16)).toString('hex'),
    'debe9ff92275b8a138604889c18e5a4d6fdb70e5387e5765293dcba39c0c5732'
  );
});

test('SM3 接受 string/Buffer/Uint8Array，且语义一致', () => {
  const text = '国密 SM3 输入类型测试：中英文 mixed ✓';
  const fromBuffer = sm2.sm3(Buffer.from(text, 'utf8'));
  const bytes = new Uint8Array(Buffer.from(text, 'utf8'));
  const fromUint8 = sm2.sm3(bytes);

  assert.equal(fromUint8.toString('hex'), fromBuffer.toString('hex'));
  assert.equal(fromUint8.length, 32);
  // Uint8Array 不应被改写。
  assert.equal(Buffer.from(bytes).toString('utf8'), text);
});

test('GB/T 32918.5 公私钥向量：getPublicKey 逐 hex 一致', () => {
  const publicKey = sm2.getPublicKey(D_HEX);

  assert.deepEqual(publicKey, { x: PX, y: PY });
  assert.match(publicKey.x, /^[0-9a-f]{64}$/);
  assert.match(publicKey.y, /^[0-9a-f]{64}$/);
});

test('GB/T 32918.5 签名向量可被验签', () => {
  assert.equal(KNOWN_SIG.length, 64);
  assert.equal(sm2.verify('message digest', PUB, KNOWN_SIG), true);
  // 消息、公钥任一不符都应失败。
  assert.equal(sm2.verify('message digest!', PUB, KNOWN_SIG), false);
});

test('verifyDigest 直接校验含 ZA 的摘要', () => {
  const za = computeZA();
  const digest = sm2.sm3(Buffer.concat([za, Buffer.from('message digest', 'utf8')]));
  assert.equal(digest.length, 32);

  assert.equal(sm2.verifyDigest(digest, PUB, KNOWN_SIG), true);
  assert.equal(sm2.verifyDigest(digest.toString('hex'), PUB, KNOWN_SIG), true);

  const tampered = Buffer.from(digest);
  tampered[0] ^= 0x01;
  assert.equal(sm2.verifyDigest(tampered, PUB, KNOWN_SIG), false);

  const otherPublicKey = sm2.getPublicKey(hex32(1n));
  assert.equal(
    sm2.verifyDigest(digest, otherPublicKey.x + otherPublicKey.y, KNOWN_SIG),
    false
  );

  assert.throws(() => sm2.verifyDigest(Buffer.alloc(31), PUB, KNOWN_SIG), /摘要必须是 32 字节/);
  assert.throws(() => sm2.verifyDigest('abcd', PUB, KNOWN_SIG), /摘要必须是 32 字节/);
});

test('sign→verify 往返：含中文的消息', () => {
  const message = '国密 SM2 签名测试：中文、标点与 emoji 都应原样参与杂凑。';
  const signature = sm2.sign(message, D_HEX);

  assert.ok(Buffer.isBuffer(signature));
  assert.equal(signature.length, 64);
  assert.equal(sm2.verify(message, PUB, signature), true);
});

test('sign→verify 往返：空消息', () => {
  const signature = sm2.sign('', D_HEX);

  assert.equal(signature.length, 64);
  assert.equal(sm2.verify('', PUB, signature), true);
  assert.equal(sm2.verify('x', PUB, signature), false);
});

test('sign→verify 往返：长文本', () => {
  const message = '长文本 SM2 测试 0123456789 abcdef\n'.repeat(400);
  const signature = sm2.sign(message, D_HEX);

  assert.equal(sm2.verify(message, PUB, signature), true);
  assert.equal(sm2.verify(message.slice(0, -1), PUB, signature), false);
});

test('篡改 message / 签名 / 公钥均验签失败', () => {
  const message = 'SM2 integrity check';
  const signature = sm2.sign(message, D_HEX);

  assert.equal(sm2.verify(`${message} `, PUB, signature), false);

  const tamperedR = Buffer.from(signature);
  tamperedR[0] ^= 0x01;
  assert.equal(sm2.verify(message, PUB, tamperedR), false);

  const tamperedS = Buffer.from(signature);
  tamperedS[63] ^= 0x80;
  assert.equal(sm2.verify(message, PUB, tamperedS), false);

  const otherPublicKey = sm2.getPublicKey(hex32(1n));
  assert.equal(sm2.verify(message, otherPublicKey.x + otherPublicKey.y, signature), false);
});

test('verify 接受 Buffer / hex / base64 / Uint8Array 签名形式', () => {
  const message = 'signature encoding test';
  const signature = sm2.sign(message, D_HEX);

  assert.equal(sm2.verify(message, PUB, signature), true);
  assert.equal(sm2.verify(message, PUB, signature.toString('hex')), true);
  assert.equal(sm2.verify(message, PUB, signature.toString('hex').toUpperCase()), true);
  assert.equal(sm2.verify(message, PUB, signature.toString('base64')), true);
  assert.equal(sm2.verify(message, PUB, new Uint8Array(signature)), true);
});

test('userId 参与 ZA 计算，默认与自定义互不通用', () => {
  const message = 'user id binding';
  const customId = 'alice@example.com';

  const defaultSignature = sm2.sign(message, D_HEX);
  const customSignature = sm2.sign(message, D_HEX, { userId: customId });

  assert.equal(sm2.verify(message, PUB, defaultSignature), true);
  assert.equal(sm2.verify(message, PUB, customSignature, { userId: customId }), true);
  assert.equal(sm2.verify(message, PUB, customSignature), false);
  assert.equal(sm2.verify(message, PUB, defaultSignature, { userId: customId }), false);
});

test('sign 的 publicKey 选项：匹配时可用，不匹配或非法时抛中文错误', () => {
  const message = 'public key option';
  const publicKey = sm2.getPublicKey(D_HEX);

  const signature = sm2.sign(message, D_HEX, { publicKey: PUB });
  assert.equal(sm2.verify(message, PUB, signature), true);

  const signature2 = sm2.sign(message, D_HEX, { publicKey });
  assert.equal(sm2.verify(message, PUB, signature2), true);

  const otherPublicKey = sm2.getPublicKey(hex32(1n));
  assert.throws(
    () => sm2.sign(message, D_HEX, { publicKey: otherPublicKey.x + otherPublicKey.y }),
    /publicKey 与私钥不匹配/
  );

  const offCurve = PX + PY.slice(0, -1) + '0';
  assert.throws(() => sm2.sign(message, D_HEX, { publicKey: offCurve }), /不是曲线 sm2p256v1 上的有效点/);
});

test('非法签名（空、长度错误、r/s 越界）返回 false', () => {
  const message = 'invalid signature';

  assert.equal(sm2.verify(message, PUB, Buffer.alloc(0)), false);
  assert.equal(sm2.verify(message, PUB, Buffer.alloc(63)), false);
  assert.equal(sm2.verify(message, PUB, Buffer.alloc(65)), false);
  assert.equal(sm2.verify(message, PUB, Buffer.alloc(64)), false);
  assert.equal(sm2.verify(message, PUB, Buffer.alloc(64, 0xff)), false);
  assert.equal(sm2.verify(message, PUB, 'not-a-signature'), false);

  const rOutOfRange = Buffer.concat([
    Buffer.from(SM2_N_HEX, 'hex'),
    Buffer.from(hex32(1n), 'hex')
  ]);
  assert.equal(rOutOfRange.length, 64);
  assert.equal(sm2.verify(message, PUB, rOutOfRange), false);

  const sOutOfRange = Buffer.concat([
    Buffer.from(hex32(1n), 'hex'),
    Buffer.from(SM2_N_HEX, 'hex')
  ]);
  assert.equal(sm2.verify(message, PUB, sOutOfRange), false);
});

test('非法公钥：非曲线点返回 false，长度/格式错误抛中文错误', () => {
  const message = 'invalid public key';
  const signature = sm2.sign(message, D_HEX);

  // 与曲线参数无关的随机点：不在曲线上，返回 false。
  const offCurve = PX + PY.slice(0, -1) + '0';
  assert.equal(sm2.verify(message, offCurve, signature), false);

  // 坐标超出域范围。
  assert.equal(sm2.verify(message, 'f'.repeat(128), signature), false);

  // 长度错误 / 非十六进制：格式错误抛中文 Error。
  assert.throws(() => sm2.verify(message, PUB.slice(0, 126), signature), /公钥/);
  assert.throws(() => sm2.verify(message, 'zz'.repeat(64), signature), /公钥/);
  assert.throws(() => sm2.verify(message, undefined, signature), /公钥/);

  // 合法的 04 前缀与 { x, y } 对象应被接受。
  assert.equal(sm2.verify(message, `04${PUB}`, signature), true);
  assert.equal(
    sm2.verify(message, { x: PX, y: PY }, signature),
    true
  );
});

test('参数格式错误抛中文 Error（私钥 / message / userId）', () => {
  assert.throws(() => sm2.sign('m', 'not-hex'), /私钥/);
  assert.throws(() => sm2.sign('m', '0'.repeat(64)), /私钥/);
  assert.throws(() => sm2.sign('m', SM2_N_HEX), /私钥/);
  assert.throws(() => sm2.sign('m', hex32(BigInt(`0x${SM2_N_HEX}`) - 1n)), /私钥/);
  assert.throws(() => sm2.sign('m', `${D_HEX}00`), /私钥/);
  assert.throws(() => sm2.getPublicKey('xyz'), /私钥/);

  assert.throws(() => sm2.sign(123, D_HEX), /message 必须是/);
  assert.throws(() => sm2.verify(123, PUB, Buffer.alloc(64)), /message 必须是/);
  assert.throws(() => sm2.sign('m', D_HEX, { userId: 123 }), /userId 必须是/);
});

test('同一消息的两次签名不同，但都能通过验签', () => {
  const message = 'randomized signatures';
  const first = sm2.sign(message, D_HEX);
  const second = sm2.sign(message, D_HEX);

  assert.notEqual(first.toString('hex'), second.toString('hex'));
  assert.equal(sm2.verify(message, PUB, first), true);
  assert.equal(sm2.verify(message, PUB, second), true);
});
