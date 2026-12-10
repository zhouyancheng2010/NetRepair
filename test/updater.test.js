'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  sha256File,
  sha256Buffer,
  pickShaAsset,
  parseShaFile,
  verifyFile,
} = require('../app/updater.js');

const ABC_HASH = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const ZERO_HASH = '0'.repeat(64);

let tmpDir;

test.before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'netrepair-updater-'));
});

test.after(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

async function writeTemp(name, content) {
  const filePath = path.join(tmpDir, name);
  await fs.writeFile(filePath, content);
  return filePath;
}

test('sha256Buffer：已知内容 "abc" 与空内容', () => {
  assert.equal(sha256Buffer(Buffer.from('abc')), ABC_HASH);
  assert.equal(
    sha256Buffer(Buffer.alloc(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
});

test('sha256File：小写 hex，且与 crypto 结果一致', async () => {
  const content = crypto.randomBytes(256 * 1024);
  const filePath = await writeTemp('sample.bin', content);

  const actual = await sha256File(filePath);

  assert.match(actual, /^[0-9a-f]{64}$/);
  assert.equal(actual, crypto.createHash('sha256').update(content).digest('hex'));
});

test('sha256File：文件不存在时抛中文错误', async () => {
  await assert.rejects(
    sha256File(path.join(tmpDir, 'missing.bin')),
    /文件不存在/,
  );
});

test('verifyFile：校验成功，expected 大小写不敏感', async () => {
  const filePath = await writeTemp('ok.txt', 'abc');

  const result = await verifyFile(filePath, ABC_HASH.toUpperCase());

  assert.deepEqual(result, { ok: true, actual: ABC_HASH, expected: ABC_HASH });
});

test('verifyFile：校验失败时返回 ok:false 与两端实际值', async () => {
  const filePath = await writeTemp('bad.txt', 'abc');

  const result = await verifyFile(filePath, ZERO_HASH);

  assert.deepEqual(result, { ok: false, actual: ABC_HASH, expected: ZERO_HASH });
});

test('verifyFile：expected 非法（非 64 位 hex）抛中文错误', async () => {
  const filePath = await writeTemp('invalid.txt', 'abc');

  await assert.rejects(verifyFile(filePath, 'not-a-hash'), /SHA256 值无效/);
  await assert.rejects(verifyFile(filePath, ABC_HASH.slice(0, 63)), /SHA256 值无效/);
  await assert.rejects(verifyFile(filePath, ` ${ABC_HASH}`), /SHA256 值无效/);
  await assert.rejects(verifyFile(filePath, null), /SHA256 值无效/);
});

test('verifyFile：文件不存在时抛中文错误', async () => {
  await assert.rejects(
    verifyFile(path.join(tmpDir, 'missing-for-verify.bin'), ABC_HASH),
    /文件不存在/,
  );
});

test('pickShaAsset：命中包含目标版本的 .sha256 附件', () => {
  const assets = [
    {
      name: 'SafeCenter-2.4.96-Setup.exe',
      browser_download_url: 'https://example.com/setup.exe',
    },
    {
      name: 'SafeCenter-2.4.95-Setup.exe.sha256',
      browser_download_url: 'https://example.com/old.sha256',
    },
    {
      name: 'SafeCenter-2.4.96-Setup.exe.sha256',
      browser_download_url: 'https://example.com/new.sha256',
    },
  ];

  assert.equal(
    pickShaAsset(assets, '2.4.96'),
    'https://example.com/new.sha256',
  );
});

test('pickShaAsset：未命中时返回 null', () => {
  assert.equal(pickShaAsset([], '2.4.96'), null);
  assert.equal(pickShaAsset(null, '2.4.96'), null);
  assert.equal(
    pickShaAsset(
      [
        {
          name: 'SafeCenter-2.4.96-Setup.exe',
          browser_download_url: 'https://example.com/setup.exe',
        },
      ],
      '2.4.96',
    ),
    null,
  );
  assert.equal(
    pickShaAsset(
      [
        {
          name: 'SafeCenter-2.4.95-Setup.exe.sha256',
          browser_download_url: 'https://example.com/old.sha256',
        },
      ],
      '2.4.96',
    ),
    null,
  );
});

test('parseShaFile：支持 "<hash>  <filename>" 格式（统一转小写）', () => {
  const text = `${ABC_HASH.toUpperCase()}  SafeCenter-2.4.96-Setup.exe\r\n`;
  assert.equal(parseShaFile(text), ABC_HASH);
});

test('parseShaFile：支持纯 hash 格式', () => {
  assert.equal(parseShaFile(ABC_HASH), ABC_HASH);
  assert.equal(parseShaFile(`\n  ${ABC_HASH.toUpperCase()}  \n`), ABC_HASH);
});

test('parseShaFile：内容非法时返回 null', () => {
  assert.equal(parseShaFile(''), null);
  assert.equal(parseShaFile('not-a-hash'), null);
  assert.equal(parseShaFile(`${ABC_HASH.slice(0, 63)}  file.exe`), null);
});
