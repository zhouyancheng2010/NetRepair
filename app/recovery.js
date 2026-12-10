'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fsp = fs.promises;

const DEFAULT_LIMIT = 200;
const DEFAULT_OLDER_THAN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SEQ = 9999;

let tmpSeq = 0;
// 清单读改写串行化，避免并发隔离/恢复互相覆盖
let lockChain = Promise.resolve();

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

function withLock(task) {
  const result = lockChain.then(task, task);
  lockChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function pad3(value) {
  return String(value).padStart(3, '0');
}

function displayPath(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return String(value);
  } catch (e) {
    return '';
  }
}

// 隔离区目录：默认 %LOCALAPPDATA%\SafeCenter\Quarantine，测试可用环境变量覆盖
function quarantineRoot() {
  const override = process.env.SAFECENTER_QUARANTINE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.resolve(path.join(localAppData, 'SafeCenter', 'Quarantine'));
}

// 严格判断 target 是否位于 root 内部（不含 root 自身）
function isInside(root, target) {
  if (typeof target !== 'string' || !target.trim()) return false;
  const base = path.resolve(root);
  const full = path.resolve(target);
  if (full === base) return false;
  const rel = path.relative(base, full);
  if (!rel || path.isAbsolute(rel)) return false;
  const head = rel.split(/[\\/]/)[0];
  return head !== '..';
}

async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

/**
 * 恢复目标是否落在系统/程序目录：清单文件可被同用户改写，
 * 恢复前必须挡住"把隔离文件写回 SystemRoot / Program Files / ProgramData"这类目标。
 */
function isProtectedTarget(target) {
  const lower = path.resolve(target).toLowerCase();
  const roots = [
    process.env.SystemRoot || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.ProgramData || 'C:\\ProgramData',
  ];
  return roots.some((root) => {
    const r = String(root).toLowerCase().replace(/\\+$/, '');
    return r !== '' && (lower === r || lower.startsWith(r + '\\'));
  });
}

async function renameWithRetry(from, to, attempts = 5) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      lastError = err;
      const transient = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
      if (!transient || i === attempts - 1) throw err;
      await delay(20 * (i + 1));
    }
  }
  throw lastError;
}

// 移动文件或目录；跨卷时退化为复制后删除
async function movePath(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await renameWithRetry(from, to);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    await fsp.cp(from, to, { recursive: true, force: false, errorOnExist: true });
    await fsp.rm(from, { recursive: true, force: true });
  }
}

async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return 0;
    throw err;
  }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue; // 不跟随链接，避免循环与越界
    if (entry.isDirectory()) {
      total += await dirSize(child);
    } else if (entry.isFile()) {
      try {
        const stat = await fsp.lstat(child);
        total += stat.size;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
  }
  return total;
}

async function sizeOfStat(target, stat) {
  if (stat.isDirectory()) return dirSize(target);
  if (stat.isFile()) return stat.size;
  return 0;
}

async function measureOrZero(target) {
  try {
    return await sizeOf(target);
  } catch (e) {
    return 0;
  }
}

/**
 * 统计文件或目录占用的字节数。
 * @param {string} target 文件或目录路径
 * @returns {Promise<number>}
 */
async function sizeOf(target) {
  if (typeof target !== 'string' || !target.trim()) {
    throw new Error('路径不能为空');
  }
  const resolved = path.resolve(target.trim());
  let stat;
  try {
    stat = await fsp.lstat(resolved);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw new Error(`路径不存在：${resolved}`);
    }
    throw new Error(`无法读取路径：${errorText(err)}`);
  }
  return sizeOfStat(resolved, stat);
}

function normalizeEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const original = typeof value.original === 'string' ? value.original : '';
  const stored = typeof value.stored === 'string' ? value.stored : '';
  if (!id || !original || !stored) return null;
  const size = Number(value.size);
  return {
    id,
    original,
    stored,
    size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0,
    at: typeof value.at === 'string' ? value.at : '',
    reason: typeof value.reason === 'string' ? value.reason : '',
  };
}

async function readManifest(root) {
  const file = path.join(root, 'manifest.json');
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return []; // 清单损坏时按空清单处理，不影响新的隔离记录
  }
  if (!Array.isArray(parsed)) return [];
  const entries = [];
  const seen = new Set();
  for (const value of parsed) {
    const entry = normalizeEntry(value);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

// 原子写清单：先写临时文件，再 rename 覆盖
async function writeManifest(root, entries) {
  await fsp.mkdir(root, { recursive: true });
  const file = path.join(root, 'manifest.json');
  tmpSeq += 1;
  const tmp = path.join(root, `.manifest.${process.pid}.${tmpSeq}.tmp`);
  try {
    await fsp.writeFile(tmp, JSON.stringify(entries, null, 2), 'utf8');
    await renameWithRetry(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function nextId(root, used) {
  const stamp = Date.now();
  for (let seq = 1; seq <= MAX_SEQ; seq += 1) {
    const id = `${stamp}-${pad3(seq)}`;
    if (used.has(id)) continue;
    if (await lstatOrNull(path.join(root, id))) continue;
    return id;
  }
  throw new Error('隔离编号生成失败');
}

function timeOf(entry) {
  const time = Date.parse(entry.at);
  return Number.isFinite(time) ? time : 0;
}

function normalizeLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit < 0) return DEFAULT_LIMIT;
  return Math.floor(limit);
}

function normalizeDays(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_OLDER_THAN_DAYS;
  const days = Number(value);
  if (!Number.isFinite(days) || days < 0) return DEFAULT_OLDER_THAN_DAYS;
  return days;
}

function normalizeId(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

async function quarantineInner(paths, reason) {
  const items = [];
  const failed = [];
  const root = quarantineRoot();

  let entries;
  try {
    await fsp.mkdir(root, { recursive: true });
    entries = await readManifest(root);
  } catch (err) {
    for (const value of paths) {
      failed.push({ path: displayPath(value), error: `创建隔离区失败：${errorText(err)}` });
    }
    return { ok: false, items, failed };
  }

  const used = new Set(entries.map((entry) => entry.id));

  for (const value of paths) {
    if (typeof value !== 'string') {
      failed.push({ path: displayPath(value), error: '隔离路径必须是字符串' });
      continue;
    }
    const display = value;
    const source = value.trim();
    if (!source) {
      failed.push({ path: display, error: '隔离路径不能为空' });
      continue;
    }
    const target = path.resolve(source);

    let stat;
    try {
      stat = await fsp.lstat(target);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        failed.push({ path: display, error: `路径不存在：${target}` });
      } else {
        failed.push({ path: display, error: `无法访问路径：${errorText(err)}` });
      }
      continue;
    }

    let size;
    try {
      size = await sizeOfStat(target, stat);
    } catch (err) {
      failed.push({ path: display, error: `无法计算大小：${errorText(err)}` });
      continue;
    }

    let id;
    try {
      id = await nextId(root, used);
    } catch (err) {
      failed.push({ path: display, error: errorText(err) });
      continue;
    }
    used.add(id);

    const base = path.basename(target) || 'root';
    const stored = path.join(root, id, base);
    try {
      await movePath(target, stored);
    } catch (err) {
      await fsp.rm(path.join(root, id), { recursive: true, force: true }).catch(() => {});
      failed.push({ path: display, error: `移动到隔离区失败：${errorText(err)}` });
      continue;
    }

    items.push({
      id,
      original: target,
      stored,
      size,
      at: new Date().toISOString(),
    });
  }

  if (items.length > 0) {
    try {
      const merged = entries.concat(items.map((item) => ({ ...item, reason })));
      await writeManifest(root, merged);
    } catch (err) {
      // 清单落盘失败则回滚移动，避免出现无法追溯的隔离文件
      for (const item of items) {
        try {
          await movePath(item.stored, item.original);
          await fsp.rmdir(path.dirname(item.stored)).catch(() => {});
        } catch (e) {
          // 回滚失败时保留隔离文件，交由人工处理
        }
        failed.push({ path: item.original, error: `写入隔离清单失败：${errorText(err)}` });
      }
      items.length = 0;
    }
  }

  return { ok: failed.length === 0 && items.length > 0, items, failed };
}

/**
 * 将文件或目录移入隔离区（不直接删除）。
 * @param {string[]|string} paths 待隔离的路径
 * @param {{reason?: string}} [options]
 * @returns {Promise<{ok: boolean, items: Array<{id: string, original: string, stored: string, size: number, at: string}>, failed: Array<{path: string, error: string}>}>}
 */
async function quarantine(paths, options = {}) {
  let list;
  if (Array.isArray(paths)) list = paths;
  else if (typeof paths === 'string') list = [paths];
  else throw new Error('待隔离路径必须是非空数组');
  if (list.length === 0) throw new Error('待隔离路径必须是非空数组');
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  return withLock(() => quarantineInner(list, reason));
}

/**
 * 列出隔离记录，按隔离时间倒序。
 * @param {{limit?: number}} [options]
 * @returns {Promise<Array<{id: string, original: string, stored: string, size: number, at: string, reason: string}>>}
 */
async function list(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const limit = normalizeLimit(opts.limit);
  let entries;
  try {
    entries = await readManifest(quarantineRoot());
  } catch (e) {
    return [];
  }
  return entries
    .sort((a, b) => timeOf(b) - timeOf(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .slice(0, limit);
}

async function restoreInner(id, options) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const key = normalizeId(id);
  if (!key) return { ok: false, restored: '', error: '隔离编号不能为空' };

  const root = quarantineRoot();
  let entries;
  try {
    entries = await readManifest(root);
  } catch (err) {
    return { ok: false, restored: '', error: `读取隔离清单失败：${errorText(err)}` };
  }
  const entry = entries.find((item) => item.id === key);
  if (!entry) {
    return { ok: false, restored: '', error: `未找到隔离编号为 ${key} 的隔离记录` };
  }
  if (!isInside(root, entry.stored)) {
    return { ok: false, restored: '', error: `隔离记录路径越界，已拒绝恢复：${entry.stored}` };
  }

  // 指定 to 时按完整目标路径处理，不再拼接原文件名
  const rawTo = typeof opts.to === 'string' ? opts.to.trim() : '';
  if (!rawTo && !entry.original) {
    return { ok: false, restored: '', error: `隔离记录缺少原始路径：${key}` };
  }
  const target = rawTo ? path.resolve(rawTo) : path.resolve(entry.original);

  // 清单可被同用户改写：恢复目标必须是绝对路径，且不能落在系统/程序目录
  if (!path.isAbsolute(target)) {
    return { ok: false, restored: '', error: `恢复目标必须是绝对路径：${target}` };
  }
  if (isProtectedTarget(target)) {
    return { ok: false, restored: '', error: `拒绝恢复到系统/程序目录：${target}` };
  }

  if (await lstatOrNull(target)) {
    return { ok: false, restored: '', error: `目标路径已存在，无法恢复：${target}` };
  }
  if (!(await lstatOrNull(entry.stored))) {
    return { ok: false, restored: '', error: `隔离文件不存在：${entry.stored}` };
  }

  try {
    await movePath(entry.stored, target);
  } catch (err) {
    return { ok: false, restored: '', error: `恢复失败：${errorText(err)}` };
  }

  try {
    await writeManifest(
      root,
      entries.filter((item) => item.id !== key),
    );
  } catch (err) {
    // 清单更新失败则把文件放回隔离区，保持清单与磁盘一致
    try {
      await movePath(target, entry.stored);
    } catch (e) {
      // 无法回滚时文件已在目标位置，交由人工处理
    }
    return { ok: false, restored: '', error: `更新隔离清单失败：${errorText(err)}` };
  }

  await fsp.rmdir(path.dirname(entry.stored)).catch(() => {});
  return { ok: true, restored: target };
}

/**
 * 把隔离项恢复到原路径或指定路径。
 * @param {string} id 隔离编号
 * @param {{to?: string}} [options]
 * @returns {Promise<{ok: boolean, restored: string, error?: string}>}
 */
async function restore(id, options = {}) {
  return withLock(() => restoreInner(id, options));
}

async function purgeInner(options) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const key = normalizeId(opts.id);
  // 显式传入空白 id 时拒绝，避免误触发按天数批量清理
  if (typeof opts.id === 'string' && opts.id.length > 0 && !key) {
    return { ok: false, removed: 0, freedBytes: 0, error: '隔离编号不能为空' };
  }
  const root = quarantineRoot();

  let entries;
  try {
    entries = await readManifest(root);
  } catch (err) {
    return { ok: false, removed: 0, freedBytes: 0, error: `读取隔离清单失败：${errorText(err)}` };
  }

  if (key) {
    const entry = entries.find((item) => item.id === key);
    if (!entry) {
      return { ok: false, removed: 0, freedBytes: 0, error: `未找到隔离编号为 ${key} 的隔离记录` };
    }
    if (!isInside(root, entry.stored)) {
      return {
        ok: false,
        removed: 0,
        freedBytes: 0,
        error: `隔离记录路径越界，已拒绝清理：${entry.stored}`,
      };
    }
    const freedBytes = await measureOrZero(entry.stored);
    try {
      await fsp.rm(entry.stored, { recursive: true, force: true });
    } catch (err) {
      return { ok: false, removed: 0, freedBytes: 0, error: `清理隔离文件失败：${errorText(err)}` };
    }
    try {
      await writeManifest(
        root,
        entries.filter((item) => item.id !== key),
      );
    } catch (err) {
      return {
        ok: false,
        removed: 1,
        freedBytes,
        error: `清理完成但更新隔离清单失败：${errorText(err)}`,
      };
    }
    await fsp.rmdir(path.dirname(entry.stored)).catch(() => {});
    return { ok: true, removed: 1, freedBytes };
  }

  const cutoff = Date.now() - normalizeDays(opts.olderThanDays) * DAY_MS;
  const kept = [];
  let removed = 0;
  let freedBytes = 0;

  for (const entry of entries) {
    const time = Date.parse(entry.at);
    // 时间不可解析或未过期：保留
    if (!Number.isFinite(time) || time > cutoff) {
      kept.push(entry);
      continue;
    }
    // 越界记录不参与自动清理，避免误删隔离区外的文件
    if (!isInside(root, entry.stored)) {
      kept.push(entry);
      continue;
    }
    const freed = await measureOrZero(entry.stored);
    try {
      await fsp.rm(entry.stored, { recursive: true, force: true });
    } catch (e) {
      kept.push(entry);
      continue;
    }
    freedBytes += freed;
    removed += 1;
    await fsp.rmdir(path.dirname(entry.stored)).catch(() => {});
  }

  if (removed === 0) return { ok: true, removed: 0, freedBytes: 0 };

  try {
    await writeManifest(root, kept);
  } catch (err) {
    return {
      ok: false,
      removed,
      freedBytes,
      error: `清理完成但更新隔离清单失败：${errorText(err)}`,
    };
  }
  return { ok: true, removed, freedBytes };
}

/**
 * 彻底清理隔离项：指定 id 删除单个，否则按保留天数清理。
 * @param {{olderThanDays?: number, id?: string}} [options]
 * @returns {Promise<{ok: boolean, removed: number, freedBytes: number, error?: string}>}
 */
async function purge(options = {}) {
  return withLock(() => purgeInner(options));
}

module.exports = { quarantineRoot, quarantine, list, restore, purge, sizeOf };
