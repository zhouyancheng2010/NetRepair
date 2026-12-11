'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const hints = require('../app/clean-item-hints.js');
const { LEVEL_META } = require('../app/bigfile-rules.js');

/** 清理项最小结构。 */
function item(id, safety, name) {
  return { id, safety: safety || 'safe', name: name || id, bytes: 1024, count: 1, note: '' };
}

test('hintsFor：清理页每一项都有「一句话后果 + 建议」', () => {
  const ids = [
    'temp-user', 'temp-win', 'wu-cache', 'do-cache', 'win-logs', 'prefetch', 'dumps',
    'recycle-bin', 'browser-cache', 'browser-shader', 'd3d-cache', 'pip-cache', 'npm-cache',
    'js-cache', 'dotnet-cache', 'jvm-cache', 'go-cache', 'dev-cache', 'updater-leftovers',
    'wps-backup', 'wps-cloud-cache', 'memdump', 'panther', 'cbs-logs', 'config-msi',
    'upgrade-leftovers', 'inetcache', 'office-cache', 'firefox-cache', 'service-logs',
    'im-cache', 'windows-old', 'user-profiles', 'hiberfil', 'winsxs', 'drivers', 'restorepoints',
  ];
  for (const id of ids) {
    const h = hints.hintsFor(item(id));
    assert.ok(h.consequence && h.consequence.length >= 8, `${id} 缺少后果说明`);
    assert.ok(h.suggestion && h.suggestion.length >= 4, `${id} 缺少建议`);
    assert.ok(['safe', 'careful'].includes(h.level), `${id} 档位非法：${h.level}`);
    assert.equal(h.levelText, LEVEL_META[h.level].text);
    assert.equal(h.tone, LEVEL_META[h.level].tone);
  }
});

test('hintsFor：截图里那几项的具体文案', () => {
  assert.match(hints.hintsFor(item('pip-cache')).consequence, /重新下载/);
  assert.match(hints.hintsFor(item('npm-cache')).consequence, /重新下载/);
  assert.match(hints.hintsFor(item('updater-leftovers')).consequence, /不影响/);
  assert.match(hints.hintsFor(item('wps-backup')).consequence, /7 天/);
  assert.match(hints.hintsFor(item('panther')).consequence, /日志/);
  assert.match(hints.hintsFor(item('cbs-logs')).consequence, /日志/);
});

test('hintsFor：高风险项一律谨慎，且后果写清不可逆', () => {
  const careful = ['recycle-bin', 'windows-old', 'user-profiles', 'hiberfil', 'winsxs', 'drivers', 'restorepoints', 'im-cache'];
  for (const id of careful) {
    const h = hints.hintsFor(item(id, 'safe'));
    assert.equal(h.level, 'careful', `${id} 应为谨慎`);
    assert.match(h.consequence, /(无法|永久|会丢|不可|失效|重新下载|回滚)/, `${id} 的后果不够具体：${h.consequence}`);
  }
});

test('hintsFor：C++ 的 safety=careful 在没有登记时兜底成谨慎', () => {
  const h = hints.hintsFor(item('unknown-careful-id', 'careful', '某未知项'));
  assert.equal(h.level, 'careful');
  assert.match(h.consequence, /无法自动恢复/);
  assert.match(h.suggestion, /打开位置/);
});

test('hintsFor：未知的安全项兜底成可清理', () => {
  const h = hints.hintsFor(item('unknown-safe-id', 'safe', '某缓存'));
  assert.equal(h.level, 'safe');
  assert.match(h.consequence, /重建|重新下载/);
});

test('hintsFor：脏入参不抛错', () => {
  for (const bad of [null, undefined, {}, { id: null }, { id: 42 }, 'x']) {
    const h = hints.hintsFor(bad);
    assert.ok(['safe', 'careful'].includes(h.level));
    assert.ok(h.consequence);
    assert.ok(h.suggestion);
  }
});

test('hintsAll：批量附加 hints 并汇总数量，不修改入参', () => {
  const items = [item('pip-cache'), item('restorepoints', 'careful'), item('temp-win')];
  const out = hints.hintsAll(items);
  assert.equal(out.items.length, 3);
  assert.deepEqual(out.counts, { safe: 2, careful: 1, total: 3 });
  assert.equal(out.items[1].hints.level, 'careful');
  assert.equal(items[1].hints, undefined, '不应修改入参对象');
});

test('hintsAll：非数组入参返回空结果', () => {
  for (const bad of [null, undefined, 'x', 1, {}]) {
    const out = hints.hintsAll(bad);
    assert.deepEqual(out.items, []);
    assert.deepEqual(out.counts, { safe: 0, careful: 0, total: 0 });
  }
});
