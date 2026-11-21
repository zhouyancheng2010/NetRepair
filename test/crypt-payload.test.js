'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const payload = require('../app/crypt/payload.js');

/** 生成确定性的伪随机字节，避免测试依赖 crypto。 */
function makeBytes(size) {
  const buf = Buffer.allocUnsafe(size);
  let x = 0x12345678;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

function exactArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

test('1 字节：base64 / hex 在 Buffer、Uint8Array、ArrayBuffer、string 上一致', () => {
  const one = Buffer.from([0x00]);

  assert.deepEqual(payload.toBase64(one), { b64: 'AA==', bytes: 1, truncated: false });
  assert.equal(payload.toHex(one), '00');

  assert.equal(payload.toBase64(new Uint8Array([0x00])).b64, 'AA==');
  assert.equal(payload.toHex(new Uint8Array([0x00])), '00');

  assert.equal(payload.toBase64(exactArrayBuffer(one)).b64, 'AA==');
  assert.equal(payload.toHex(exactArrayBuffer(one)), '00');

  assert.equal(payload.toBase64('\u0000').b64, 'AA==');
  assert.equal(payload.toHex('\u0000'), '00');
});

test('4KB 数据：base64 可无损还原，bytes/truncated 正确', () => {
  const source = makeBytes(4 * 1024);
  const result = payload.toBase64(source);

  assert.equal(result.bytes, 4 * 1024);
  assert.equal(result.truncated, false);
  assert.equal(result.b64.length, 4 * Math.ceil(source.length / 3));
  assert.equal(Buffer.from(result.b64, 'base64').toString('hex'), source.toString('hex'));
});

test('1MB 数据：base64 可无损还原，且不会触发默认 4MB 截断', () => {
  const source = makeBytes(1024 * 1024);
  const result = payload.toBase64(source);

  assert.equal(result.bytes, 1024 * 1024);
  assert.equal(result.truncated, false);
  assert.equal(Buffer.from(result.b64, 'base64').length, 1024 * 1024);
  assert.equal(Buffer.from(result.b64, 'base64').toString('hex'), source.toString('hex'));
});

test('超过 maxBytes 时截断并返回 truncated 标记', () => {
  const source = makeBytes(64);

  const small = payload.toBase64(source, { maxBytes: 16 });
  assert.equal(small.bytes, 64);
  assert.equal(small.truncated, true);
  assert.equal(Buffer.from(small.b64, 'base64').toString('hex'), source.subarray(0, 16).toString('hex'));

  // 长度恰好等于上限时不算截断。
  const exact = payload.toBase64(source, { maxBytes: 64 });
  assert.equal(exact.bytes, 64);
  assert.equal(exact.truncated, false);
  assert.equal(exact.b64.length, 88);

  // maxBytes = 0 是合法边界。
  const zero = payload.toBase64(source, { maxBytes: 0 });
  assert.equal(zero.bytes, 64);
  assert.equal(zero.truncated, true);
  assert.equal(zero.b64, '');
});

test('默认上限为 4MB，超出时截断', () => {
  const source = makeBytes(4 * 1024 * 1024 + 2);
  const result = payload.toBase64(source);

  assert.equal(result.bytes, 4 * 1024 * 1024 + 2);
  assert.equal(result.truncated, true);
  assert.equal(Buffer.from(result.b64, 'base64').length, 4 * 1024 * 1024);

  // 截断后仍是合法 base64，不携带展示用的 …(truncated) 标记。
  assert.match(result.b64, /^[A-Za-z0-9+/]*={0,2}$/);
});

test('splitChunks / joinChunks：默认分块与自定义分块均可拼回', () => {
  const source = makeBytes(1024 * 1024);
  const b64 = payload.toBase64(source).b64;

  const chunks = payload.splitChunks(b64);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 512 * 1024);
  assert.equal(payload.joinChunks(chunks), b64);
  assert.equal(Buffer.from(payload.joinChunks(chunks), 'base64').toString('hex'), source.toString('hex'));

  const oddChunks = payload.splitChunks(b64, 7);
  assert.equal(oddChunks.length, Math.ceil(b64.length / 7));
  assert.equal(payload.joinChunks(oddChunks), b64);

  assert.deepEqual(payload.splitChunks(''), []);
  assert.equal(payload.joinChunks([]), '');
  assert.deepEqual(payload.splitChunks('AAAA', 2), ['AA', 'AA']);
});

test('string 与字节等价（UTF-8），并正确处理 Uint8Array 视图偏移', () => {
  const text = '中文 abc 123 – SM2/SM4 payload';
  const bytes = Buffer.from(text, 'utf8');

  assert.deepEqual(payload.toBase64(text), payload.toBase64(bytes));
  assert.equal(payload.toHex(text), bytes.toString('hex'));

  const backing = new Uint8Array([0xaa, 0xbb, 0x02, 0x03, 0x04, 0x05, 0xcc]);
  const view = backing.subarray(2, 6);
  assert.equal(payload.toHex(view), '02030405');
  assert.equal(payload.toBase64(view).b64, Buffer.from([0x02, 0x03, 0x04, 0x05]).toString('base64'));

  const ab = exactArrayBuffer(bytes);
  assert.deepEqual(payload.toBase64(ab), payload.toBase64(bytes));
  assert.equal(payload.toHex(ab), bytes.toString('hex'));
});

test('display：超过上限截断并追加省略号', () => {
  assert.equal(payload.display('short'), 'short');
  assert.equal(payload.display('a'.repeat(200)), 'a'.repeat(200));
  assert.equal(payload.display('a'.repeat(201)), 'a'.repeat(200) + '…');
  assert.equal(payload.display('a'.repeat(250)).length, 201);
  assert.equal(payload.display('abcdef', 3), 'abc…');
  assert.equal(payload.display('abc', 10), 'abc');
  assert.equal(payload.display(null), '');
  assert.equal(payload.display(undefined, 5), '');
  assert.equal(payload.display(12345, 3), '123…');
});

test('isProbablyBase64：正例与反例', () => {
  const positives = [
    Buffer.from('hello').toString('base64'), // aGVsbG8=
    'aGVsbG8=',                              // 带填充
    'aGVsbG8',                               // 不带填充
    'AAAA',
    Buffer.alloc(300).toString('base64')
  ];
  for (const s of positives) assert.equal(payload.isProbablyBase64(s), true, s);

  const negatives = [
    '',
    '   ',
    'hello world!',
    'abcde',            // 长度 mod 4 === 1
    '====',
    'aGVs bG8=',        // 含空格
    'not_base64_',
    'https://example.com',
    123,
    null,
    undefined
  ];
  for (const s of negatives) assert.equal(payload.isProbablyBase64(s), false, String(s));
});

test('非法入参会抛出中文错误', () => {
  assert.throws(() => payload.toBase64(null), /value 必须是 Buffer、Uint8Array、ArrayBuffer 或 string/);
  assert.throws(() => payload.toHex([1, 2, 3]), /value 必须是 Buffer、Uint8Array、ArrayBuffer 或 string/);
  assert.throws(() => payload.toBase64(Buffer.alloc(1), { maxBytes: -1 }), /maxBytes 必须是非负有限数字/);
  assert.throws(() => payload.splitChunks(Buffer.alloc(1)), /b64 必须是字符串/);
  assert.throws(() => payload.splitChunks('AAAA', 0), /chunkSize 必须是正整数/);
  assert.throws(() => payload.joinChunks('AAAA'), /parts 必须是字符串数组/);
  assert.throws(() => payload.joinChunks([1, 2]), /parts 必须是字符串数组/);
  assert.throws(() => payload.display('abc', -1), /max 必须是非负有限数字/);
});
