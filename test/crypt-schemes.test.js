'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const schemes = require('../app/crypt/schemes.js');

/** 捕获异常；没有抛出时让测试失败。 */
function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('期望抛出错误，但函数正常返回了');
  return null;
}

/** 断言抛出 Error、信息为中文，并可额外匹配 pattern。 */
function assertChineseError(fn, pattern) {
  const err = captureError(fn);
  assert.ok(err instanceof Error, `期望 Error，实际为 ${Object.prototype.toString.call(err)}`);
  assert.match(err.message, /[\u4e00-\u9fa5]/, `错误信息应为中文：${err.message}`);
  if (pattern) assert.match(err.message, pattern);
  return err;
}

test('CURRENT_VERSION 为 2，必需接口全部导出', () => {
  assert.equal(schemes.CURRENT_VERSION, 2);
  for (const name of [
    'validateSteps',
    'createScheme',
    'serialize',
    'parse',
    'merge',
    'toExportBundle',
    'fromImportBundle',
  ]) {
    assert.equal(typeof schemes[name], 'function', `缺少导出 ${name}`);
  }
});

test('validateSteps：合法步骤通过，并补齐方向/模式/填充等默认值', () => {
  const steps = schemes.validateSteps([
    { type: 'AES', key: '0123456789abcdef', mode: 'CBC', padding: 'pkcs7', iv: '0000000000000000', ivEnc: 'hex' },
    { type: 'des', key: '12345678' },
    { type: '3des', keySource: 'kdf', password: '口令', salt: 'abcd', mode: 'ecb' },
    { type: 'sm4', key: '0123456789abcdef', mode: 'ECB', padding: 'none' },
    { type: 'rsa', dir: 'encrypt', key: '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----' },
    { type: 'sm2', dir: 'verify', publicKey: '04abcd', signature: 'c2ln' },
    { type: 'b64', dir: 'ENCODE' },
    { type: 'hex', dir: 'decode' },
    { type: 'url', dir: 'encode' },
    { type: 'hash', alg: 'SHA256' },
    { type: 'hmac', alg: 'sha1', key: 'secret' },
  ]);

  assert.equal(steps.length, 11);

  const aes = steps[0];
  assert.equal(aes.type, 'aes');
  assert.equal(aes.dir, 'decrypt');
  assert.equal(aes.mode, 'cbc');
  assert.equal(aes.padding, 'auto'); // pkcs7 规范化为 auto
  assert.equal(aes.keySource, 'literal');
  assert.equal(aes.keyEnc, 'utf8');
  assert.equal(aes.ivEnc, 'hex');

  const kdfAes = steps[2];
  assert.equal(kdfAes.keySource, 'kdf');
  assert.equal(kdfAes.kdfAlgo, 'evp-md5');
  assert.equal(kdfAes.mode, 'ecb');
  assert.equal(kdfAes.saltEnc, 'utf8');

  const rsa = steps[4];
  assert.equal(rsa.dir, 'encrypt');
  assert.equal(rsa.padding, 'pkcs1');

  const sm2 = steps[5];
  assert.equal(sm2.userId, '1234567812345678');
  assert.equal(sm2.sigEnc, 'base64');

  assert.equal(steps[6].dir, 'encode');
  assert.equal(steps[9].alg, 'sha256');
  assert.equal(steps[10].alg, 'sha1');
  assert.equal(steps[10].keyEnc, 'utf8');
});

test('validateSteps：独立 kdf 步骤作为参数说明保留（不参与数据变换）', () => {
  const [step] = schemes.validateSteps([
    {
      type: 'kdf',
      algo: 'pbkdf2-sha256',
      password: '团队口令',
      salt: 'abcdef',
      keyLen: 32,
      ivLen: 16,
      note: '仅说明密钥来源',
    },
  ]);

  assert.equal(step.type, 'kdf');
  assert.equal(step.algo, 'pbkdf2-sha256');
  assert.equal(step.iterations, 100000);
  assert.equal(step.saltEnc, 'utf8');
  assert.equal(step.password, '团队口令');
  assert.equal(step.note, '仅说明密钥来源');
});

test('validateSteps：未知字段保留、深拷贝且不影响输入对象', () => {
  const input = {
    type: 'b64',
    dir: 'encode',
    meta: { future: { enabled: true }, list: [1, '二', null] },
    enabled: false,
  };

  const [step] = schemes.validateSteps([input]);
  assert.deepEqual(step.meta, { future: { enabled: true }, list: [1, '二', null] });
  assert.equal(step.enabled, false);
  assert.notEqual(step, input);

  input.meta.future.enabled = false;
  input.meta.list.push(3);
  assert.equal(step.meta.future.enabled, true);
  assert.equal(step.meta.list.length, 3);
});

test('validateSteps：非法 type / 非数组 / 非对象步骤抛中文错误', () => {
  assertChineseError(() => schemes.validateSteps([{ type: 'xor', key: 'k' }]), /type 不受支持/);
  assertChineseError(() => schemes.validateSteps([{}]), /缺少 type/);
  assertChineseError(() => schemes.validateSteps([{ type: 123 }]), /type 必须是字符串/);
  assertChineseError(() => schemes.validateSteps('not-an-array'), /steps 必须是数组/);
  assertChineseError(() => schemes.validateSteps([null]), /第 1 步/);
  assertChineseError(() => schemes.validateSteps([{ type: 'b64' }, 'bad']), /第 2 步/);
});

test('validateSteps：对称算法缺 key、非法 keySource 抛中文错误', () => {
  assertChineseError(
    () => schemes.validateSteps([{ type: 'aes', mode: 'cbc', padding: 'auto' }]),
    /缺少 key/,
  );
  assertChineseError(() => schemes.validateSteps([{ type: 'sm4', keySource: 'literal' }]), /缺少 key/);
  assertChineseError(() => schemes.validateSteps([{ type: 'aes', key: 'k', keySource: 'hsm' }]), /keySource 非法/);
  assertChineseError(() => schemes.validateSteps([{ type: 'hmac', alg: 'sha256' }]), /缺少 key/);
});

test('validateSteps：非法 mode / padding 抛中文错误', () => {
  assertChineseError(() => schemes.validateSteps([{ type: 'aes', key: 'k', mode: 'xyz' }]), /mode 非法/);
  assertChineseError(() => schemes.validateSteps([{ type: 'sm4', key: 'k', mode: 'gcm' }]), /mode 非法/);
  assertChineseError(
    () => schemes.validateSteps([{ type: 'aes', key: 'k', mode: 'cbc', padding: 'zero' }]),
    /padding 非法/,
  );
  assertChineseError(
    () => schemes.validateSteps([{ type: 'rsa', key: 'pem', dir: 'encrypt', padding: 'pss' }]),
    /padding 非法/,
  );
  assertChineseError(
    () =>
      schemes.validateSteps([
        { type: 'aes', key: 'k', mode: 'cbc' },
        { type: 'aes', key: 'k', mode: 'nope' },
      ]),
    /第 2 步/,
  );
});

test('validateSteps：非法 dir 抛中文错误', () => {
  for (const dir of ['encrypt', 'ENC', 'sideways', 'DECODEX']) {
    assertChineseError(() => schemes.validateSteps([{ type: 'b64', dir }]), /dir 非法/);
  }
  assertChineseError(() => schemes.validateSteps([{ type: 'rsa', key: 'pem' }]), /缺少 dir/);
  assertChineseError(
    () => schemes.validateSteps([{ type: 'rsa', key: 'pem', dir: 'frobnicate' }]),
    /dir 非法/,
  );
  assertChineseError(() => schemes.validateSteps([{ type: 'sm2', dir: 'encrypt' }]), /publicKey/);
  assertChineseError(() => schemes.validateSteps([{ type: 'sm2', dir: 'sign' }]), /privateKey/);
  assertChineseError(() => schemes.validateSteps([{ type: 'sm2' }]), /缺少 dir/);
});

test('validateSteps：危险键 __proto__ / constructor / prototype 被拒绝且不污染原型', () => {
  const protoStep = JSON.parse(
    '{"type":"aes","key":"k","mode":"cbc","padding":"auto","__proto__":{"polluted":true}}',
  );
  const err = assertChineseError(() => schemes.validateSteps([protoStep]), /危险键/);
  assert.match(err.message, /__proto__/);
  assert.equal({}.polluted, undefined);

  const nestedConstructor = JSON.parse(
    '{"type":"b64","dir":"encode","meta":{"constructor":{"prototype":{"polluted":true}}}}',
  );
  assertChineseError(() => schemes.validateSteps([nestedConstructor]), /危险键/);

  const nestedPrototype = JSON.parse('{"type":"b64","dir":"encode","list":[{"prototype":true}]}');
  assertChineseError(() => schemes.validateSteps([nestedPrototype]), /危险键/);

  const ownConstructor = JSON.parse('{"type":"b64","dir":"encode","constructor":{}}');
  assertChineseError(() => schemes.validateSteps([ownConstructor]), /危险键/);

  assert.equal({}.polluted, undefined);
});

test('validateSteps：函数、Date、循环引用等不可序列化值抛中文错误', () => {
  assertChineseError(
    () => schemes.validateSteps([{ type: 'b64', dir: 'encode', extra: () => 1 }]),
    /函数/,
  );
  assertChineseError(
    () => schemes.validateSteps([{ type: 'b64', dir: 'encode', extra: new Date() }]),
    /普通对象/,
  );

  const circular = { type: 'b64', dir: 'encode' };
  circular.self = circular;
  assertChineseError(() => schemes.validateSteps([circular]), /循环引用/);
});

test('createScheme：生成 version 2 方案，非法步骤带步骤序号', () => {
  const scheme = schemes.createScheme({
    name: '  团队方案  ',
    inputEnc: 'utf8',
    outputEnc: 'base64',
    steps: [{ type: 'b64', dir: 'encode' }],
    note: '备注',
  });

  assert.equal(scheme.version, 2);
  assert.equal(scheme.name, '团队方案');
  assert.match(scheme.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(scheme), [
    'version',
    'name',
    'createdAt',
    'note',
    'inputEnc',
    'outputEnc',
    'steps',
  ]);
  assert.deepEqual(scheme.steps, [{ type: 'b64', dir: 'encode' }]);

  assertChineseError(() => schemes.createScheme({ name: '', steps: [] }), /name/);
  assertChineseError(() => schemes.createScheme({ name: 'x' }), /steps 必须是数组/);
  assertChineseError(
    () => schemes.createScheme({ name: 'x', steps: [], inputEnc: 'rot13' }),
    /inputEnc 非法/,
  );
  assertChineseError(
    () =>
      schemes.createScheme({
        name: 'x',
        steps: [{ type: 'b64', dir: 'encode' }, { type: 'aes' }],
      }),
    /第 2 步/,
  );
});

test('serialize / parse：往返一致，中文名称与备注不乱码', () => {
  const name = '团队共享·中文方案 A';
  const note = '备注：含中文、标点（测试）→ ✓，不要乱码。';
  const scheme = schemes.createScheme({
    name,
    note,
    inputEnc: 'utf8',
    outputEnc: 'hex',
    steps: [
      {
        type: 'aes',
        key: '0123456789abcdef',
        mode: 'cbc',
        padding: 'auto',
        iv: '0000000000000000',
        ivEnc: 'hex',
        // 未来版本新增的字段应被保留，便于前向兼容。
        xFuture: { label: '未来参数', nested: [1, '二'] },
      },
      { type: 'sm2', dir: 'verify', publicKey: '04ab', signature: 'c2ln' },
    ],
  });

  const text = schemes.serialize(scheme);
  assert.ok(text.includes('"version": 2'));
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.includes('\uFFFD'), '序列化结果不应包含替换字符');

  const parsed = schemes.parse(text);
  assert.deepEqual(parsed, scheme);
  assert.deepEqual(parsed.steps[0].xFuture, { label: '未来参数', nested: [1, '二'] });
  assert.equal(parsed.name, name);
  assert.equal(parsed.note, note);
  assert.equal(
    Buffer.from(parsed.name, 'utf8').toString('hex'),
    Buffer.from(name, 'utf8').toString('hex'),
  );
  assert.equal(
    Buffer.from(parsed.note, 'utf8').toString('hex'),
    Buffer.from(note, 'utf8').toString('hex'),
  );

  // 规范化是幂等的：再次序列化结果完全相同。
  assert.equal(schemes.serialize(parsed), text);
});

test('parse：version 1 旧格式 { name, steps } 迁移到 version 2', () => {
  const migrated = schemes.parse(
    JSON.stringify({
      name: '旧版中文方案',
      note: '旧备注',
      steps: [{ type: 'b64', dir: 'encode' }],
    }),
  );

  assert.equal(migrated.version, 2);
  assert.equal(migrated.name, '旧版中文方案');
  assert.equal(migrated.note, '旧备注');
  assert.equal(migrated.inputEnc, 'utf8');
  assert.equal(migrated.outputEnc, 'utf8');
  assert.match(migrated.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(migrated.steps, [{ type: 'b64', dir: 'encode' }]);

  const explicitV1 = schemes.parse(
    JSON.stringify({ version: 1, name: '旧版方案二', steps: [{ type: 'hash', alg: 'md5' }] }),
  );
  assert.equal(explicitV1.version, 2);
  assert.deepEqual(explicitV1.steps, [{ type: 'hash', alg: 'md5' }]);
});

test('parse：坏 JSON / 不支持的 version / 数组输入抛中文错误', () => {
  assertChineseError(() => schemes.parse('{ 不是 JSON'), /JSON 解析失败/);
  assertChineseError(() => schemes.parse(''), /不能为空/);
  assertChineseError(() => schemes.parse(123), /必须是字符串/);
  assertChineseError(
    () => schemes.parse(JSON.stringify({ version: 3, name: 'x', steps: [] })),
    /version 不受支持/,
  );
  assertChineseError(
    () => schemes.parse(JSON.stringify([{ name: 'x', steps: [] }])),
    /数组/,
  );
  assertChineseError(
    () => schemes.parse(JSON.stringify({ version: 2, schemes: [] })),
    /fromImportBundle/,
  );
  assertChineseError(
    () =>
      schemes.parse(
        JSON.stringify({ version: 2, name: 'x', steps: [{ type: 'b64', dir: 'nope' }] }),
      ),
    /第 1 步/,
  );
});

test('merge：新增、同名替换、createdAt 保留且不修改输入', () => {
  const baseA = schemes.createScheme({
    name: '方案A',
    note: '旧备注',
    steps: [{ type: 'b64', dir: 'encode' }],
    createdAt: '2025-01-02T03:04:05.000Z',
  });
  const baseB = schemes.createScheme({
    name: '方案B',
    steps: [{ type: 'hex', dir: 'encode' }],
    createdAt: '2025-02-02T00:00:00.000Z',
  });
  const incomingA = schemes.createScheme({
    name: '方案A',
    note: '新备注',
    steps: [{ type: 'b64', dir: 'decode' }],
  });

  const replaced = schemes.merge([baseA, baseB], incomingA);
  assert.equal(replaced.added, 0);
  assert.equal(replaced.replaced, 1);
  assert.equal(replaced.list.length, 2);
  assert.equal(replaced.list[0].name, '方案A');
  assert.equal(replaced.list[0].note, '新备注');
  assert.equal(replaced.list[0].createdAt, '2025-01-02T03:04:05.000Z');
  assert.deepEqual(replaced.list[0].steps, [{ type: 'b64', dir: 'decode' }]);
  assert.equal(replaced.list[1].name, '方案B');
  assert.equal(replaced.list[1].createdAt, '2025-02-02T00:00:00.000Z');

  // 原对象未被修改。
  assert.equal(baseA.note, '旧备注');
  assert.deepEqual(baseA.steps, [{ type: 'b64', dir: 'encode' }]);

  const added = schemes.merge([baseA, baseB], [
    schemes.createScheme({ name: '方案C', steps: [] }),
  ]);
  assert.equal(added.added, 1);
  assert.equal(added.replaced, 0);
  assert.equal(added.list.length, 3);
  assert.equal(added.list[2].name, '方案C');

  // 同时包含替换与新增。
  const mixed = schemes.merge([baseA], [
    schemes.createScheme({ name: '方案A', steps: [{ type: 'hash', alg: 'sha256' }] }),
    schemes.createScheme({ name: '方案D', steps: [] }),
  ]);
  assert.equal(mixed.added, 1);
  assert.equal(mixed.replaced, 1);
  assert.deepEqual(
    mixed.list.map((s) => s.name),
    ['方案A', '方案D'],
  );
});

test('merge：空或非法 existingList 按空处理，非法旧条目跳过', () => {
  for (const bad of [undefined, null, '', 42, { schemes: '不是数组' }, [null, { name: '', steps: [] }]]) {
    const result = schemes.merge(bad, schemes.createScheme({ name: '兜底方案', steps: [] }));
    assert.deepEqual(
      result.list.map((s) => s.name),
      ['兜底方案'],
    );
    assert.equal(result.added, 1);
    assert.equal(result.replaced, 0);
  }

  const baseA = schemes.createScheme({ name: '方案A', steps: [] });
  const skipped = schemes.merge(
    [baseA, { name: '', steps: [] }, { name: '坏方案', steps: [{ type: 'aes' }] }],
    [],
  );
  assert.deepEqual(
    skipped.list.map((s) => s.name),
    ['方案A'],
  );
  assert.equal(skipped.added, 0);
  assert.equal(skipped.replaced, 0);

  // 导入包形状的 existingList 也接受。
  const fromBundle = schemes.merge(
    { version: 2, schemes: [baseA] },
    schemes.createScheme({ name: '方案B', steps: [] }),
  );
  assert.equal(fromBundle.added, 1);
  assert.deepEqual(
    fromBundle.list.map((s) => s.name),
    ['方案A', '方案B'],
  );
});

test('toExportBundle / fromImportBundle：三种输入形式都能解析', () => {
  const a = schemes.createScheme({
    name: '共享方案·甲',
    note: '中文备注甲',
    steps: [{ type: 'b64', dir: 'encode' }],
  });
  const b = schemes.createScheme({
    name: '共享方案·乙',
    steps: [{ type: 'hash', alg: 'sha256' }],
  });

  const bundleText = schemes.toExportBundle([a, b]);
  const bundleObj = JSON.parse(bundleText);
  assert.equal(bundleObj.version, 2);
  assert.equal(bundleObj.schemes.length, 2);
  assert.equal(bundleObj.schemes[0].name, '共享方案·甲');
  assert.ok(!bundleText.includes('\uFFFD'));

  const fromBundle = schemes.fromImportBundle(bundleText);
  assert.equal(fromBundle.version, 2);
  assert.deepEqual(fromBundle.schemes, [a, b]);

  const fromSingle = schemes.fromImportBundle(schemes.serialize(a));
  assert.equal(fromSingle.version, 2);
  assert.deepEqual(fromSingle.schemes, [a]);
  assert.equal(fromSingle.schemes[0].name, '共享方案·甲');

  const fromArray = schemes.fromImportBundle(JSON.stringify([a, b]));
  assert.equal(fromArray.version, 2);
  assert.deepEqual(fromArray.schemes, [a, b]);

  // 单方案旧格式也会迁移。
  const v1Single = schemes.fromImportBundle(
    JSON.stringify({ name: '旧版单方案', steps: [{ type: 'b64', dir: 'decode' }] }),
  );
  assert.equal(v1Single.schemes.length, 1);
  assert.equal(v1Single.schemes[0].version, 2);
  assert.equal(v1Single.schemes[0].name, '旧版单方案');

  // 单方案对象也可以直接导出为导入包。
  const one = schemes.fromImportBundle(schemes.toExportBundle(a));
  assert.deepEqual(one.schemes, [a]);
});

test('toExportBundle / fromImportBundle：坏 JSON 与非法方案抛中文错误', () => {
  const good = schemes.createScheme({ name: '好方案', steps: [] });

  assertChineseError(() => schemes.fromImportBundle('{坏 JSON'), /JSON 解析失败/);
  assertChineseError(() => schemes.fromImportBundle(''), /不能为空/);
  assertChineseError(() => schemes.fromImportBundle(123), /必须是字符串/);
  assertChineseError(
    () => schemes.fromImportBundle(JSON.stringify({ version: 2, schemes: '不是数组' })),
    /schemes 必须是方案数组/,
  );
  assertChineseError(
    () => schemes.fromImportBundle(JSON.stringify({ version: 4, schemes: [] })),
    /version 不受支持/,
  );
  assertChineseError(
    () => schemes.fromImportBundle(JSON.stringify([good, { name: '坏', steps: [{ type: 'aes' }] }])),
    /第 2 个方案/,
  );
  assertChineseError(
    () =>
      schemes.fromImportBundle(
        JSON.stringify({ version: 2, schemes: [{ name: '坏', steps: [{ type: 'aes' }] }] }),
      ),
    /第 1 个方案/,
  );

  assertChineseError(
    () => schemes.toExportBundle([good, { name: '坏方案', steps: [{ type: 'aes' }] }]),
    /第 2 个方案/,
  );
  assertChineseError(() => schemes.toExportBundle('不是方案'), /方案数组/);
});
