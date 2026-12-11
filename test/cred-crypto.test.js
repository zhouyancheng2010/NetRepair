'use strict';

// 凭据导出格式的端到端校验（真实调用 app/ps/cred.ps1 的 export / verify 模式）。
// 只扫描与加解密，不写入任何凭据；Windows 上约 10 秒。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PS = path.join(__dirname, '..', 'app', 'ps', 'cred.ps1');
const isWindows = process.platform === 'win32';

function runPS(args) {
  // -NoProfile -NonInteractive：不加载用户配置，避免交互
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS, ...args], {
    windowsHide: true,
    timeout: 120000,
    stdio: 'ignore',
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

test('cred.ps1 导出：弱口令被拒、强口令产出 v2 加密容器', { skip: !isWindows }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-cred-'));
  try {
    const weak = path.join(dir, 'weak.json');
    runPS(['-Mode', 'export', '-Passphrase', 'short', '-Out', weak]);
    const weakJson = readJson(weak);
    assert.equal(weakJson.ok, false);
    assert.equal(weakJson.error, 'PASSPHRASE_TOO_WEAK');

    const strong = path.join(dir, 'strong.json');
    runPS(['-Mode', 'export', '-Passphrase', 'CorrectHorseBattery1', '-Out', strong]);
    const env = readJson(strong);
    assert.equal(env.version, 2);
    assert.equal(env.kdf.alg, 'PBKDF2-SHA256');
    assert.ok(env.kdf.iter >= 200000);
    assert.equal(env.cipher, 'AES-256-CBC+HMAC-SHA256');
    for (const key of ['iv', 'tag', 'data']) {
      assert.ok(typeof env[key] === 'string' && env[key].length > 8, `${key} 缺失`);
    }
    assert.ok(typeof env.kdf.salt === 'string' && env.kdf.salt.length > 8, 'kdf.salt 缺失');
    // 明文绝不能出现在导出文件里
    const raw = fs.readFileSync(strong, 'utf8');
    assert.ok(!raw.includes('"target"'), '导出文件不应包含明文条目');
    assert.ok(!raw.includes('secret'), '导出文件不应包含明文 secret 字段');

    const okOut = path.join(dir, 'verify.json');
    runPS(['-Mode', 'verify', '-In', strong, '-Passphrase', 'CorrectHorseBattery1', '-Out', okOut]);
    const okJson = readJson(okOut);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.version, 2);
    assert.equal(okJson.legacyFormat, false);

    const badOut = path.join(dir, 'bad.json');
    runPS(['-Mode', 'verify', '-In', strong, '-Passphrase', 'WrongPassphrase123', '-Out', badOut]);
    assert.equal(readJson(badOut).error, 'WRONG_PASSPHRASE_OR_TAMPERED');

    // 篡改密文 → MAC 校验失败
    const tampered = readJson(strong);
    const buf = Buffer.from(tampered.data, 'base64');
    buf[5] ^= 0xff;
    tampered.data = buf.toString('base64');
    const tamperedFile = path.join(dir, 'tampered.json');
    fs.writeFileSync(tamperedFile, JSON.stringify(tampered), 'utf8');
    const tamOut = path.join(dir, 'tampered-out.json');
    runPS(['-Mode', 'verify', '-In', tamperedFile, '-Passphrase', 'CorrectHorseBattery1', '-Out', tamOut]);
    assert.equal(readJson(tamOut).error, 'WRONG_PASSPHRASE_OR_TAMPERED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cred.ps1 兼容旧 v1 格式（PBKDF2-SHA1 + CBC，无 MAC）', { skip: !isWindows }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-cred-v1-'));
  try {
    const pass = 'LegacyPassphrase123';
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      computer: 'LEGACY-PC',
      items: [{ target: 'legacy/one', user: 'u', comment: '', type: 1, persist: 2, last: '', secret: 'AAAA' }],
    };
    const gen = path.join(dir, 'gen.ps1');
    fs.writeFileSync(gen, [
      "$ErrorActionPreference = 'Stop'",
      `$pass = '${pass}'`,
      `$json = '${JSON.stringify(payload).replace(/'/g, "''")}'`,
      '$salt = New-Object byte[] 16',
      '[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($salt)',
      '$kdf = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pass, $salt, 100000)',
      '$aes = [System.Security.Cryptography.Aes]::Create()',
      '$aes.Key = $kdf.GetBytes(32)',
      '$aes.GenerateIV()',
      '$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)',
      '$ct = $aes.CreateEncryptor().TransformFinalBlock($bytes, 0, $bytes.Length)',
      '$obj = [ordered]@{ enc = $true; salt = [Convert]::ToBase64String($salt); iv = [Convert]::ToBase64String($aes.IV); data = [Convert]::ToBase64String($ct) }',
      `$obj | ConvertTo-Json -Compress | Set-Content -Path '${path.join(dir, 'v1.json')}' -Encoding UTF8`,
    ].join('\r\n'), 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', gen], { windowsHide: true, timeout: 120000, stdio: 'ignore' });

    const out = path.join(dir, 'v1-out.json');
    runPS(['-Mode', 'verify', '-In', path.join(dir, 'v1.json'), '-Passphrase', pass, '-Out', out]);
    const res = readJson(out);
    assert.equal(res.ok, true);
    assert.equal(res.version, 1);
    assert.equal(res.legacyFormat, true);
    assert.equal(res.count, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
