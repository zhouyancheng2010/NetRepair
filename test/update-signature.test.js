'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const sig = require('../app/update-signature.js');

const PIN = '068EBEAC616A305CB38214EE9EFB540190BA1D4B';

/** 假 spawn：立刻返回固定输出。 */
function fakeSpawn(output, capture) {
  return (cmd, args) => {
    if (capture) capture.cmd = cmd, capture.args = args;
    const ee = new EventEmitter();
    ee.stdout = new EventEmitter();
    setTimeout(() => {
      ee.stdout.emit('data', Buffer.from(output));
      ee.emit('close', 0);
    }, 5);
    return ee;
  };
}

test('psSingleQuote：单引号翻倍，路径无法逃逸', () => {
  assert.equal(sig.psSingleQuote('C:\\a b\\c.exe'), "'C:\\a b\\c.exe'");
  assert.equal(sig.psSingleQuote("x'; Remove-Item C:\\ -Recurse; '"), "'x''; Remove-Item C:\\ -Recurse; '''");
});

test('verifyAuthenticode：命令里用 LiteralPath + 单引号转义，解析 Status|Thumbprint', async () => {
  const cap = {};
  const res = await sig.verifyAuthenticode("C:\\a b\\x.exe", { spawn: fakeSpawn('Valid|' + PIN, cap) });
  const command = String(cap.args[cap.args.length - 1]);
  assert.equal(cap.cmd, 'powershell.exe');
  assert.match(command, /Get-AuthenticodeSignature/);
  assert.match(command, /LiteralPath 'C:\\a b\\x\.exe'/);
  assert.equal(res.status, 'Valid');
  assert.equal(res.thumbprint, PIN);
});

test('verifyAuthenticode：没有签名时返回 NOSIG', async () => {
  const res = await sig.verifyAuthenticode('C:\\x.exe', { spawn: fakeSpawn('NOSIG|') });
  assert.equal(res.status, 'NOSIG');
  assert.equal(res.thumbprint, '');
});

test('verifyAuthenticode：输出异常时返回 UNKNOWN 而不是抛错', async () => {
  const res = await sig.verifyAuthenticode('C:\\x.exe', { spawn: fakeSpawn('乱码输出没有分隔符') });
  assert.equal(res.status, 'UNKNOWN');
});

test('verifyAuthenticode：空路径直接拒绝', async () => {
  await assert.rejects(() => sig.verifyAuthenticode('   ', { spawn: fakeSpawn('Valid|X') }), /缺少待校验文件/);
});

test('signatureTrusted：Valid + 指纹匹配才算可信', () => {
  const policy = { thumbprint: PIN, require: true };
  assert.equal(sig.signatureTrusted({ status: 'Valid', thumbprint: PIN }, policy), true);
  assert.equal(sig.signatureTrusted({ status: 'Valid', thumbprint: PIN.toLowerCase() }, policy), true, '大小写不敏感');
  assert.equal(sig.signatureTrusted({ status: 'UnknownError', thumbprint: PIN }, policy), false, '未信任的根不算 Valid');
  assert.equal(sig.signatureTrusted({ status: 'Valid', thumbprint: 'AABB' }, policy), false, '指纹不匹配');
  assert.equal(sig.signatureTrusted(null, policy), false);
  assert.equal(sig.signatureTrusted({ status: 'Valid', thumbprint: '' }, policy), false);
});

test('signatureTrusted：策略未固定指纹时只要求 Valid', () => {
  assert.equal(sig.signatureTrusted({ status: 'Valid', thumbprint: 'AABB' }, { thumbprint: '' }), true);
  assert.equal(sig.signatureTrusted({ status: 'NotSigned', thumbprint: 'AABB' }, { thumbprint: '' }), false);
});

test('loadPolicy：读取 signing.json；缺失/损坏退回默认', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-sig-'));
  try {
    const p1 = sig.loadPolicy(dir);
    assert.equal(p1.thumbprint, sig.DEFAULT_POLICY.thumbprint);
    assert.equal(p1.require, false);

    fs.writeFileSync(path.join(dir, 'signing.json'), JSON.stringify({ thumbprint: 'ABCDEF', require: true }), 'utf8');
    const p2 = sig.loadPolicy(dir);
    assert.equal(p2.thumbprint, 'ABCDEF');
    assert.equal(p2.require, true);

    fs.writeFileSync(path.join(dir, 'signing.json'), '{ not json', 'utf8');
    assert.equal(sig.loadPolicy(dir).thumbprint, sig.DEFAULT_POLICY.thumbprint);

    fs.writeFileSync(path.join(dir, 'signing.json'), JSON.stringify({ thumbprint: '  ', require: 'yes' }), 'utf8');
    const p4 = sig.loadPolicy(dir);
    assert.equal(p4.thumbprint, sig.DEFAULT_POLICY.thumbprint, '空白指纹应被忽略');
    assert.equal(p4.require, false, '非布尔 require 应被忽略');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('仓库里的 app/signing.json 与证书指纹一致', () => {
  const policy = sig.loadPolicy(path.join(__dirname, '..', 'app'));
  assert.equal(policy.thumbprint.toUpperCase(), PIN);
  assert.equal(typeof policy.require, 'boolean');
});
