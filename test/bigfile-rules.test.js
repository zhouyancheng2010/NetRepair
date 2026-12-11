'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const rules = require('../app/bigfile-rules.js');

/** 构造条目：只关心 path / bytes。 */
function file(p, bytes) {
  return { path: p, bytes: bytes === undefined ? 1024 * 1024 : bytes, date: '2026-12-10' };
}

test('classify：截图里的真实文件都能被识别（三档齐全）', () => {
  const cases = [
    // [路径, 期望档位, 期望类别]
    ['C:\\Users\\Administrator\\AppData\\Local\\Microsoft\\Windows\\DeliveryOptimization\\Cache\\1e90cf8e-c2e6-440e-b69a-fe3f458e338a\\content.bin', 'safe', '更新缓存'],
    ['C:\\Users\\Administrator\\AppData\\Local\\Docker\\wsl.old-20261204-1440\\disk\\docker_data.vhdx', 'careful', '虚拟磁盘'],
    ['C:\\Windows\\System32\\winevt\\Logs\\Security.evtx', 'keep', '系统日志'],
    ['C:\\Recovery\\WindowsRE\\winre.wim', 'keep', '恢复环境'],
    ['C:\\Users\\Administrator\\Downloads\\Docker Desktop Installer (1).exe', 'safe', '旧安装包'],
    ['C:\\Users\\Administrator\\Downloads\\Docker Desktop Installer.exe', 'safe', '旧安装包'],
    ['C:\\Program Files (x86)\\Google\\Update\\crx_cache\\d56318d1c92ddff2bdda78924e8ea5c9ddab90c677302f1eba0ddbffeb64633', 'safe', '浏览器缓存'],
    ['C:\\Users\\Administrator\\AppData\\Roaming\\Code\\CachedExtensionVSIXs\\msrcode.marscode-extension-1.7.18', 'safe', 'IDE 缓存'],
    ['C:\\Users\\Administrator\\.marscode\\ai-chat\\binary\\1.7.18\\modules\\ai-agent\\ai-agent.exe', 'keep', '程序二进制'],
    ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\158.0.4370.61\\msedge.dll', 'keep', '程序文件'],
    ['C:\\Users\\Administrator\\Downloads\\某个安装包.msi', 'safe', '旧安装包'],
  ];
  for (const [p, level, category] of cases) {
    const info = rules.classify(file(p));
    assert.equal(info.level, level, `${p} 档位应为 ${level}，实际 ${info.level}（${info.category}）`);
    assert.equal(info.category, category, `${p} 类别应为 ${category}，实际 ${info.category}`);
    assert.ok(info.title && info.reason && info.suggestion, `${p} 必须有中文说明`);
    assert.equal(info.levelText, rules.LEVEL_META[level].text);
    assert.equal(info.tone, rules.LEVEL_META[level].tone);
  }
});

test('classify：keep 优先——系统目录里的日志/程序即使像缓存也不删', () => {
  assert.equal(rules.classify(file('C:\\Windows\\System32\\winevt\\Logs\\Application.evtx')).level, 'keep');
  assert.equal(rules.classify(file('C:\\Windows\\WinSxS\\x86_microsoft-windows-x\\a.dll')).level, 'keep');
  assert.equal(rules.classify(file('C:\\Windows\\servicing\\Packages\\x.cab')).level, 'keep');
  assert.equal(rules.classify(file('C:\\Program Files\\App\\cache\\big.bin')).level, 'keep');
  assert.equal(rules.classify(file('C:\\ProgramData\\Vendor\\App\\data.bin')).level, 'keep');
});

test('classify：careful 场景（回收站/旧系统/项目依赖/ISO/压缩包/安装包缓存）', () => {
  assert.equal(rules.classify(file('C:\\$Recycle.Bin\\S-1-5-21\\$R123456.bin')).level, 'careful');
  assert.equal(rules.classify(file('C:\\Windows.old\\Windows\\System32\\a.dll')).level, 'careful');
  assert.equal(rules.classify(file('D:\\work\\proj\\node_modules\\pkg\\index.js')).level, 'careful');
  assert.equal(rules.classify(file('D:\\work\\proj\\.git\\objects\\pack\\pack-1.pack')).level, 'careful');
  assert.equal(rules.classify(file('D:\\iso\\Win11_23H2.iso')).level, 'careful');
  assert.equal(rules.classify(file('D:\\备份\\资料.zip')).level, 'careful');
  assert.equal(rules.classify(file('C:\\ProgramData\\Package Cache\\{GUID}\\setup.exe')).level, 'careful');
  assert.equal(rules.classify(file('C:\\data\\database.vmdk')).level, 'careful');
});

test('classify：safe 场景（缓存/临时/转储/日志/包管理器）', () => {
  assert.equal(rules.classify(file('C:\\Windows\\SoftwareDistribution\\Download\\abc\\x.cab')).level, 'safe');
  assert.equal(rules.classify(file('C:\\Users\\u\\AppData\\Local\\Temp\\big.tmp')).level, 'safe');
  assert.equal(rules.classify(file('C:\\Windows\\Temp\\installer.tmp')).level, 'safe');
  assert.equal(rules.classify(file('C:\\Users\\u\\AppData\\Local\\CrashDumps\\app.dmp')).level, 'safe');
  assert.equal(rules.classify(file('C:\\Users\\u\\AppData\\Local\\app.log')).level, 'safe');
  assert.equal(rules.classify(file('C:\\Users\\u\\AppData\\Roaming\\npm-cache\\_cacache\\x')).level, 'safe');
  assert.equal(rules.classify(file('C:\\Users\\u\\.nuget\\packages\\newtonsoft\\lib\\x.dll')).level, 'safe');
});

test('classify：虚拟内存文件不允许手动删', () => {
  for (const name of ['pagefile.sys', 'hiberfil.sys', 'swapfile.sys']) {
    const info = rules.classify(file('C:\\' + name));
    assert.equal(info.level, 'keep', `${name} 应为保留`);
    assert.equal(info.category, '页面文件');
  }
});

test('classify：无扩展名的 VSIX 缓存目录也能识别', () => {
  const info = rules.classify(file('C:\\Users\\u\\AppData\\Roaming\\Code\\CachedExtensionVSIXs\\a4a89578-eae2-4902-9a35-b533'));
  assert.equal(info.level, 'safe');
  assert.equal(info.category, 'IDE 缓存');
});

test('classify：未知文件落到「谨慎」，不诱导删除', () => {
  const info = rules.classify(file('C:\\Users\\u\\Documents\\mystery.bin'));
  assert.equal(info.level, 'careful');
  assert.equal(info.category, '其他');
  assert.match(info.reason, /无法确认/);
  assert.match(info.suggestion, /打开位置/);
});

test('classify：脏入参不抛错', () => {
  for (const bad of [null, undefined, {}, { path: '' }, { path: null }, { path: 123 }, 'x']) {
    const info = rules.classify(bad);
    assert.equal(info.level, 'careful');
    assert.ok(info.reason);
  }
});

test('normalizePath / baseName：统一分隔符、去尾斜杠、取文件名', () => {
  assert.equal(rules.normalizePath('C:/a//b/\\c'), 'C:\\a\\b\\c');
  assert.equal(rules.normalizePath('D:\\dir\\'), 'D:\\dir');
  assert.equal(rules.baseName('C:\\a\\b\\c.txt'), 'c.txt');
  assert.equal(rules.baseName('no-dir.txt'), 'no-dir.txt');
  assert.equal(rules.baseName(''), '');
});

test('classifyAll：批量附带 info 并汇总三档数量', () => {
  const items = [
    file('C:\\Windows\\System32\\winevt\\Logs\\Security.evtx', 1e9),
    file('C:\\Users\\u\\AppData\\Local\\Temp\\a.tmp', 1e8),
    file('C:\\Users\\u\\Downloads\\Setup.exe', 1e8),
    file('D:\\vm\\disk.vhdx', 1e9),
  ];
  const out = rules.classifyAll(items);
  assert.equal(out.items.length, 4);
  assert.equal(out.counts.total, 4);
  assert.equal(out.counts.keep, 1);
  assert.equal(out.counts.safe, 2);
  assert.equal(out.counts.careful, 1);
  assert.ok(out.items[0].info && out.items[0].info.levelText);
  // 不修改入参对象
  assert.equal(items[0].info, undefined);
});

test('classifyAll：非数组入参返回空结果', () => {
  for (const bad of [null, undefined, 'x', 42, {}]) {
    const out = rules.classifyAll(bad);
    assert.deepEqual(out.items, []);
    assert.deepEqual(out.counts, { safe: 0, careful: 0, keep: 0, total: 0 });
  }
});

test('LEVEL_META：三档文案齐全且互不相同', () => {
  const texts = ['safe', 'careful', 'keep'].map((k) => rules.LEVEL_META[k].text);
  assert.deepEqual(texts, ['可清理', '谨慎', '保留']);
  const hints = ['safe', 'careful', 'keep'].map((k) => rules.LEVEL_META[k].hint);
  assert.equal(new Set(hints).size, 3);
});
