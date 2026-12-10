'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recovery = require('../app/recovery.js');

const ORIGINAL = {
  SAFECENTER_QUARANTINE: process.env.SAFECENTER_QUARANTINE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
};

function restoreEnv(name) {
  if (ORIGINAL[name] === undefined) delete process.env[name];
  else process.env[name] = ORIGINAL[name];
}

// 每个用例独立临时目录，禁止触碰真实用户目录
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-recovery-'));
  const quarantineDir = path.join(root, 'quarantine');
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  process.env.SAFECENTER_QUARANTINE = quarantineDir;
  process.env.LOCALAPPDATA = path.join(root, 'fake-localappdata');
  t.after(() => {
    restoreEnv('SAFECENTER_QUARANTINE');
    restoreEnv('LOCALAPPDATA');
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, quarantineDir, work };
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function manifestFile(dir) {
  return path.join(dir, 'manifest.json');
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(manifestFile(dir), 'utf8'));
}

function writeManifestRaw(dir, entries) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(manifestFile(dir), JSON.stringify(entries, null, 2), 'utf8');
}

test('quarantineRoot：环境变量优先，默认落在 LOCALAPPDATA', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-root-'));
  t.after(() => {
    restoreEnv('SAFECENTER_QUARANTINE');
    restoreEnv('LOCALAPPDATA');
    fs.rmSync(root, { recursive: true, force: true });
  });

  const override = path.join(root, 'override', 'quarantine');
  process.env.SAFECENTER_QUARANTINE = override;
  assert.equal(recovery.quarantineRoot(), path.resolve(override));

  delete process.env.SAFECENTER_QUARANTINE;
  const localAppData = path.join(root, 'localappdata');
  process.env.LOCALAPPDATA = localAppData;
  assert.equal(
    recovery.quarantineRoot(),
    path.resolve(path.join(localAppData, 'SafeCenter', 'Quarantine')),
  );
});

test('quarantine：单文件隔离保留大小并写入清单', async (t) => {
  const { quarantineDir, work } = setup(t);
  const content = 'hello-safecenter';
  const file = writeFile(path.join(work, 'a.txt'), content);
  const before = Date.now();

  const result = await recovery.quarantine([file], { reason: ' 测试隔离 ' });

  assert.equal(result.ok, true);
  assert.deepEqual(result.failed, []);
  assert.equal(result.items.length, 1);

  const item = result.items[0];
  assert.match(item.id, /^\d+-\d{3}$/);
  assert.equal(item.original, path.resolve(file));
  assert.equal(item.stored, path.join(quarantineDir, item.id, 'a.txt'));
  assert.equal(item.size, Buffer.byteLength(content));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(item.stored, 'utf8'), content);
  const at = Date.parse(item.at);
  assert.ok(Number.isFinite(at) && at >= before && at <= Date.now(), 'at 应为当前 ISO 时间');

  const manifest = readManifest(quarantineDir);
  assert.equal(Array.isArray(manifest), true);
  assert.equal(manifest.length, 1);
  assert.deepEqual(manifest[0], { ...item, reason: '测试隔离' });
  // 原子写不残留临时文件
  assert.deepEqual(
    fs.readdirSync(quarantineDir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('quarantine：目录递归计算大小并保持目录结构', async (t) => {
  const { quarantineDir, work } = setup(t);
  const dir = path.join(work, 'logs');
  writeFile(path.join(dir, 'a.log'), '12345'); // 5
  writeFile(path.join(dir, 'sub', 'b.log'), '123'); // 3
  writeFile(path.join(dir, 'sub', 'deep', 'c.log'), '12'); // 2

  const result = await recovery.quarantine(dir);

  assert.equal(result.ok, true);
  assert.equal(result.failed.length, 0);
  assert.equal(result.items[0].size, 10);

  const item = result.items[0];
  assert.equal(path.basename(item.stored), 'logs');
  assert.equal(path.dirname(item.stored), path.join(quarantineDir, item.id));
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(item.stored, 'sub', 'deep', 'c.log'), 'utf8'), '12');
});

test('quarantine：部分失败不中断，成功项照常入清单', async (t) => {
  const { quarantineDir, work } = setup(t);
  const missing = path.join(work, 'missing.txt');
  const existing = writeFile(path.join(work, 'ok.txt'), 'ok');

  const result = await recovery.quarantine([missing, existing, '', 42]);

  assert.equal(result.ok, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].original, path.resolve(existing));
  assert.equal(fs.existsSync(existing), false);
  assert.equal(result.failed.length, 3);
  assert.equal(result.failed[0].path, missing);
  assert.match(result.failed[0].error, /路径不存在/);
  assert.match(result.failed[1].error, /不能为空/);
  assert.match(result.failed[2].error, /必须是字符串/);
  assert.equal(readManifest(quarantineDir).length, 1);
});

test('quarantine：非法入参抛中文错误', async () => {
  await assert.rejects(() => recovery.quarantine([]), /非空数组/);
  await assert.rejects(() => recovery.quarantine(null), /非空数组/);
  await assert.rejects(() => recovery.quarantine(undefined), /非空数组/);
});

test('list：按隔离时间倒序并支持 limit', async (t) => {
  const { work } = setup(t);
  const files = ['1.txt', '2.txt', '3.txt'].map((name, index) =>
    writeFile(path.join(work, name), String(index)),
  );
  const ids = [];
  for (const file of files) {
    const result = await recovery.quarantine(file);
    ids.push(result.items[0].id);
  }

  const all = await recovery.list();
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((entry) => entry.id), ids.slice().reverse());
  for (let i = 1; i < all.length; i += 1) {
    assert.ok(Date.parse(all[i - 1].at) >= Date.parse(all[i].at), '结果应按 at 倒序');
  }

  const limited = await recovery.list({ limit: 2 });
  assert.deepEqual(limited.map((entry) => entry.id), all.slice(0, 2).map((entry) => entry.id));
  assert.deepEqual(await recovery.list({ limit: 0 }), []);
});

test('list：清单不存在时返回空数组', async (t) => {
  setup(t);
  assert.deepEqual(await recovery.list(), []);
  assert.deepEqual(await recovery.list({ limit: 200 }), []);
});

test('restore：恢复到原始路径并移出清单', async (t) => {
  const { quarantineDir, work } = setup(t);
  const file = writeFile(path.join(work, 'restore-me.txt'), '原始内容');
  const item = (await recovery.quarantine(file)).items[0];

  const restored = await recovery.restore(item.id);

  assert.equal(restored.ok, true);
  assert.equal(restored.restored, path.resolve(file));
  assert.equal(fs.readFileSync(file, 'utf8'), '原始内容');
  assert.equal(fs.existsSync(item.stored), false);
  assert.equal(fs.existsSync(path.join(quarantineDir, item.id)), false);
  assert.deepEqual(readManifest(quarantineDir), []);
  assert.deepEqual(await recovery.list(), []);
});

test('restore：支持恢复到指定路径并自动创建父目录', async (t) => {
  const { work } = setup(t);
  const file = writeFile(path.join(work, 'src.txt'), 'abc');
  const item = (await recovery.quarantine(file)).items[0];
  const target = path.join(work, 'out', 'deep', 'renamed.txt');

  const restored = await recovery.restore(item.id, { to: target });

  assert.equal(restored.ok, true);
  assert.equal(restored.restored, path.resolve(target));
  assert.equal(fs.readFileSync(target, 'utf8'), 'abc');
  assert.equal(fs.existsSync(file), false);
});

test('restore：目标已存在时返回 ok:false 且不移动文件', async (t) => {
  const { quarantineDir, work } = setup(t);
  const file = writeFile(path.join(work, 'dup.txt'), '旧内容');
  const item = (await recovery.quarantine(file)).items[0];
  writeFile(file, '新内容');

  const restored = await recovery.restore(item.id);

  assert.equal(restored.ok, false);
  assert.equal(restored.restored, '');
  assert.match(restored.error, /已存在/);
  assert.equal(fs.readFileSync(file, 'utf8'), '新内容');
  assert.equal(fs.existsSync(item.stored), true);
  assert.deepEqual(readManifest(quarantineDir).map((entry) => entry.id), [item.id]);
});

test('restore：未知或空 id 返回 ok:false 中文错误', async (t) => {
  setup(t);
  const unknown = await recovery.restore('20260101000000000-001');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.restored, '');
  assert.match(unknown.error, /未找到/);

  const empty = await recovery.restore('');
  assert.equal(empty.ok, false);
  assert.match(empty.error, /编号不能为空/);
});

test('restore：stored 越界时拒绝且不移动文件', async (t) => {
  const { root, quarantineDir, work } = setup(t);
  const victim = writeFile(path.join(root, 'outside', 'victim.txt'), 'outside');
  const id = '20260101000000000-001';
  writeManifestRaw(quarantineDir, [
    {
      id,
      original: path.join(work, 'victim.txt'),
      stored: victim,
      size: Buffer.byteLength('outside'),
      at: new Date().toISOString(),
      reason: '',
    },
  ]);

  const restored = await recovery.restore(id);
  assert.equal(restored.ok, false);
  assert.match(restored.error, /越界/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'outside');
  assert.equal(fs.existsSync(path.join(work, 'victim.txt')), false);

  const purged = await recovery.purge({ id });
  assert.equal(purged.ok, false);
  assert.match(purged.error, /越界/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'outside');
});

test('purge：按 id 清理单个并返回释放字节', async (t) => {
  const { quarantineDir, work } = setup(t);
  const first = (await recovery.quarantine(writeFile(path.join(work, 'a.bin'), '1234567'))).items[0];
  const second = (await recovery.quarantine(writeFile(path.join(work, 'b.bin'), '12345'))).items[0];

  const result = await recovery.purge({ id: first.id });

  assert.equal(result.ok, true);
  assert.equal(result.removed, 1);
  assert.equal(result.freedBytes, 7);
  assert.equal(fs.existsSync(first.stored), false);
  assert.equal(fs.existsSync(path.dirname(first.stored)), false);
  assert.equal(fs.existsSync(second.stored), true);
  assert.deepEqual(readManifest(quarantineDir).map((entry) => entry.id), [second.id]);
});

test('purge：未知 id 返回 ok:false 中文错误', async (t) => {
  const { work } = setup(t);
  await recovery.quarantine(writeFile(path.join(work, 'x.txt'), 'x'));

  const result = await recovery.purge({ id: '20990101000000000-999' });

  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.freedBytes, 0);
  assert.match(result.error, /未找到/);

  const blank = await recovery.purge({ id: '   ' });
  assert.equal(blank.ok, false);
  assert.match(blank.error, /编号不能为空/);
});

test('purge：按天数清理过期记录并保留新记录', async (t) => {
  const { quarantineDir, work } = setup(t);
  const oldItem = (await recovery.quarantine(writeFile(path.join(work, 'old.txt'), '0123456789'))).items[0];
  const newItem = (await recovery.quarantine(writeFile(path.join(work, 'new.txt'), '12345'))).items[0];

  const entries = readManifest(quarantineDir);
  const oldAt = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
  for (const entry of entries) {
    if (entry.id === oldItem.id) entry.at = oldAt;
  }
  writeManifestRaw(quarantineDir, entries);

  const result = await recovery.purge({ olderThanDays: 30 });

  assert.equal(result.ok, true);
  assert.equal(result.removed, 1);
  assert.equal(result.freedBytes, 10);
  assert.equal(fs.existsSync(oldItem.stored), false);
  assert.equal(fs.existsSync(newItem.stored), true);
  assert.deepEqual(readManifest(quarantineDir).map((entry) => entry.id), [newItem.id]);

  const rest = await recovery.purge({ olderThanDays: 0 });
  assert.equal(rest.ok, true);
  assert.equal(rest.removed, 1);
  assert.equal(rest.freedBytes, 5);
  assert.deepEqual(readManifest(quarantineDir), []);
  assert.deepEqual(await recovery.list(), []);
});

test('sizeOf：文件、目录递归与缺失路径', async (t) => {
  const { work } = setup(t);
  const file = writeFile(path.join(work, 's.txt'), '1234567');
  assert.equal(await recovery.sizeOf(file), 7);
  assert.equal(await recovery.sizeOf(work), 7);

  const empty = path.join(work, 'empty');
  fs.mkdirSync(empty);
  assert.equal(await recovery.sizeOf(empty), 0);

  const nested = path.join(work, 'nested');
  writeFile(path.join(nested, 'a', 'a.bin'), '123');
  writeFile(path.join(nested, 'b.bin'), '12345');
  assert.equal(await recovery.sizeOf(nested), 8);

  await assert.rejects(() => recovery.sizeOf(path.join(work, 'nope.txt')), /路径不存在/);
  await assert.rejects(() => recovery.sizeOf(''), /路径不能为空/);
});

test('manifest：数组结构、reason 字段与原子写不残留临时文件', async (t) => {
  const { quarantineDir, work } = setup(t);
  await recovery.quarantine(writeFile(path.join(work, 'm.txt'), 'abc'), { reason: '清理日志' });

  const names = fs.readdirSync(quarantineDir);
  assert.ok(names.includes('manifest.json'));
  assert.deepEqual(names.filter((name) => name.endsWith('.tmp')), []);

  const manifest = readManifest(quarantineDir);
  assert.equal(Array.isArray(manifest), true);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].reason, '清理日志');
  for (const key of ['id', 'original', 'stored', 'size', 'at', 'reason']) {
    assert.ok(Object.hasOwn(manifest[0], key), `缺少字段 ${key}`);
  }
});
