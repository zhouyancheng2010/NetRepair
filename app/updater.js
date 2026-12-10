'use strict';

// 在线升级包的 SHA256 完整性校验工具（CommonJS，无第三方依赖）。

const crypto = require('node:crypto');
const fs = require('node:fs');

const HEX64_RE = /^[0-9a-fA-F]{64}$/;

/** 计算 Buffer 的 SHA256，返回小写 hex。 */
function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 流式计算文件的 SHA256，返回小写 hex。 */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      reject(new Error('文件路径无效'));
      return;
    }

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      reject(new Error(`文件不存在: ${filePath}`));
      return;
    }
    if (!stat.isFile()) {
      reject(new Error(`不是文件: ${filePath}`));
      return;
    }

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      finish(reject, new Error(`读取文件失败: ${filePath}（${err.message}）`));
    });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => finish(resolve, hash.digest('hex')));
  });
}

/** 在 GitHub Release assets 中查找包含指定版本号的 .sha256 附件。 */
function pickShaAsset(assets, version) {
  if (!Array.isArray(assets) || version === undefined || version === null) return null;
  const ver = String(version);
  for (const asset of assets) {
    if (!asset || typeof asset.name !== 'string') continue;
    if (typeof asset.browser_download_url !== 'string') continue;
    if (!asset.name.toLowerCase().endsWith('.sha256')) continue;
    if (!asset.name.includes(ver)) continue;
    return asset.browser_download_url;
  }
  return null;
}

/** 解析 .sha256 内容：支持 "<hash>  <filename>"、纯 hash 等形式。 */
function parseShaFile(text) {
  if (typeof text !== 'string') return null;
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const line = (lines.find((item) => item.trim()) || '').trim();
  // 兼容 GNU 工具输出的 "*filename" 前缀。
  const match = line.match(/^([0-9a-fA-F]{64})(?:[ \t]+\*?.+)?$/);
  return match ? match[1].toLowerCase() : null;
}

/** 校验文件 SHA256；比较不区分大小写。 */
async function verifyFile(filePath, expectedHex) {
  if (typeof expectedHex !== 'string' || !HEX64_RE.test(expectedHex)) {
    throw new Error(`期望的 SHA256 值无效（需 64 位十六进制）: ${String(expectedHex)}`);
  }
  const expected = expectedHex.toLowerCase();
  const actual = await sha256File(filePath);
  return { ok: actual === expected, actual, expected };
}

module.exports = {
  sha256File,
  sha256Buffer,
  pickShaAsset,
  parseShaFile,
  verifyFile,
};
