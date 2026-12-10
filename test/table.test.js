'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const table = require('../app/table.js');

/** 用 localeCompare('zh') 计算字符串排序的期望顺序，避免硬编码 ICU 细节。 */
function byZh(values) {
  return values.slice().sort((left, right) => left.localeCompare(right, 'zh'));
}

test('sortRows：数字字段升序与降序', () => {
  const rows = [
    { name: 'c', n: 30 },
    { name: 'a', n: 10 },
    { name: 'b', n: 20 },
  ];
  assert.deepEqual(
    table.sortRows(rows, 'n', 'asc', { type: 'number' }).map((row) => row.n),
    [10, 20, 30],
  );
  assert.deepEqual(
    table.sortRows(rows, 'n', 'desc', { type: 'number' }).map((row) => row.n),
    [30, 20, 10],
  );
});

test('sortRows：纯数字字符串在 auto 下按数值排序', () => {
  const rows = [{ v: '10' }, { v: '9' }, { v: '2' }, { v: '-3' }, { v: '1.5' }];
  assert.deepEqual(
    table.sortRows(rows, 'v', 'asc').map((row) => row.v),
    ['-3', '1.5', '2', '9', '10'],
  );
  assert.deepEqual(
    table.sortRows(rows, 'v', 'desc').map((row) => row.v),
    ['10', '9', '2', '1.5', '-3'],
  );
});

test('sortRows：字符串使用 localeCompare("zh") 排序', () => {
  const names = ['张三', '李四', '王五', '赵六'];
  const rows = names.map((name) => ({ name }));
  const expected = byZh(names);
  assert.deepEqual(
    table.sortRows(rows, 'name', 'asc', { type: 'string' }).map((row) => row.name),
    expected,
  );
  assert.deepEqual(
    table.sortRows(rows, 'name', 'desc', { type: 'string' }).map((row) => row.name),
    expected.slice().reverse(),
  );
});

test('sortRows：日期字符串按时间排序（date 与 auto）', () => {
  const rows = [
    { d: '2024-01-02' },
    { d: '2023-12-31' },
    { d: '2024-11-05' },
    { d: '2024/02/29' },
  ];
  const asc = ['2023-12-31', '2024-01-02', '2024/02/29', '2024-11-05'];
  assert.deepEqual(table.sortRows(rows, 'd', 'asc', { type: 'date' }).map((row) => row.d), asc);
  assert.deepEqual(
    table.sortRows(rows, 'd', 'desc', { type: 'date' }).map((row) => row.d),
    asc.slice().reverse(),
  );
  assert.deepEqual(table.sortRows(rows, 'd', 'asc').map((row) => row.d), asc);
});

test('sortRows：Date 实例在 auto 下按日期排序', () => {
  const rows = [
    { id: 'b', at: new Date('2024-05-01T00:00:00Z') },
    { id: 'a', at: new Date('2023-05-01T00:00:00Z') },
  ];
  assert.deepEqual(table.sortRows(rows, 'at', 'asc').map((row) => row.id), ['a', 'b']);
});

test('sortRows：auto 推断，数字与日期都不满足时回退为字符串', () => {
  const mixed = [{ v: '2' }, { v: 'x' }, { v: '10' }];
  const expected = byZh(['2', 'x', '10']);
  assert.deepEqual(table.sortRows(mixed, 'v', 'asc').map((row) => row.v), expected);

  // 只有年份的数字串按数字处理，不按日期处理
  const years = [{ v: '2024' }, { v: '999' }];
  assert.deepEqual(table.sortRows(years, 'v', 'asc').map((row) => row.v), ['999', '2024']);
});

test('sortRows：空值与非法值排在最后（升降序都成立）', () => {
  const rows = [
    { id: 'n', v: null },
    { id: 'five', v: 5 },
    { id: 'empty', v: '' },
    { id: 'two', v: 2 },
    { id: 'undef', v: undefined },
    { id: 'text', v: 'abc' },
  ];
  assert.deepEqual(
    table.sortRows(rows, 'v', 'asc', { type: 'number' }).map((row) => row.id),
    ['two', 'five', 'n', 'empty', 'undef', 'text'],
  );
  assert.deepEqual(
    table.sortRows(rows, 'v', 'desc', { type: 'number' }).map((row) => row.id),
    ['five', 'two', 'n', 'empty', 'undef', 'text'],
  );

  const dates = [
    { id: 'ok', d: '2024-01-01' },
    { id: 'bad', d: '不是日期' },
    { id: 'none', d: null },
    { id: 'old', d: '2020-06-01' },
  ];
  assert.deepEqual(
    table.sortRows(dates, 'd', 'desc', { type: 'date' }).map((row) => row.id),
    ['ok', 'old', 'bad', 'none'],
  );
});

test('sortRows：排序稳定，相等项保持原始顺序', () => {
  const rows = [
    { id: 'a', score: 90 },
    { id: 'b', score: 90 },
    { id: 'c', score: 80 },
    { id: 'd', score: 90 },
    { id: 'e', score: 80 },
  ];
  assert.deepEqual(
    table.sortRows(rows, 'score', 'asc', { type: 'number' }).map((row) => row.id),
    ['c', 'e', 'a', 'b', 'd'],
  );
  assert.deepEqual(
    table.sortRows(rows, 'score', 'desc', { type: 'number' }).map((row) => row.id),
    ['a', 'b', 'd', 'c', 'e'],
  );

  const sameText = [{ id: 1, v: '同名' }, { id: 2, v: '同名' }, { id: 3, v: '同名' }];
  assert.deepEqual(
    table.sortRows(sameText, 'v', 'desc', { type: 'string' }).map((row) => row.id),
    [1, 2, 3],
  );
});

test('sortRows：不修改入参且返回新数组', () => {
  const rows = [{ id: 'b', n: 2 }, { id: 'a', n: 1 }];
  const snapshot = JSON.stringify(rows);
  const result = table.sortRows(rows, 'n', 'desc', { type: 'number' });
  assert.notEqual(result, rows);
  assert.equal(JSON.stringify(rows), snapshot);
  assert.equal(result[0], rows[0]);
  assert.equal(result[1], rows[1]);

  const single = [{ n: 1 }];
  const copy = table.sortRows(single, 'n');
  assert.notEqual(copy, single);
  assert.deepEqual(copy, single);

  const empty = [];
  const emptyCopy = table.sortRows(empty, 'n');
  assert.notEqual(emptyCopy, empty);
  assert.deepEqual(emptyCopy, []);
});

test('sortRows：参数非法时抛出中文错误', () => {
  assert.throws(() => table.sortRows(null, 'n'), /rows 必须是数组/);
  assert.throws(() => table.sortRows([], ''), /key 必须是非空字符串/);
  assert.throws(() => table.sortRows([], 123), /key 必须是非空字符串/);
  assert.throws(() => table.sortRows([{ n: 1 }], 'n', 'asc', { type: 'money' }), /type 必须是/);
  // 方向无法识别时按升序处理
  assert.deepEqual(
    table.sortRows([{ n: 2 }, { n: 1 }], 'n', 'unknown', { type: 'number' }).map((row) => row.n),
    [1, 2],
  );
  // 类型大小写不敏感
  assert.deepEqual(
    table.sortRows([{ n: 2 }, { n: 1 }], 'n', 'asc', { type: 'NUMBER' }).map((row) => row.n),
    [1, 2],
  );
});

test('filterRows：多字段、不区分大小写的包含匹配', () => {
  const rows = [
    { name: 'Alpha', note: '首次安装' },
    { name: 'beta', note: 'alpha 相关' },
    { name: 'Gamma', note: '无关' },
  ];
  assert.deepEqual(
    table.filterRows(rows, 'ALPHA', ['name']).map((row) => row.name),
    ['Alpha'],
  );
  assert.deepEqual(
    table.filterRows(rows, 'alpha', ['name', 'note']).map((row) => row.name),
    ['Alpha', 'beta'],
  );
  // 只命中第二个字段
  assert.deepEqual(
    table.filterRows(rows, '相关', ['name', 'note']).map((row) => row.name),
    ['beta'],
  );
  assert.deepEqual(table.filterRows(rows, '不存在', ['name', 'note']), []);
});

test('filterRows：空查询返回全部（新数组），不修改入参', () => {
  const rows = [{ v: 'a' }, { v: 'b' }];
  for (const query of [undefined, null, '', '   ']) {
    const result = table.filterRows(rows, query, ['v']);
    assert.deepEqual(result, rows);
    assert.notEqual(result, rows);
  }
  assert.deepEqual(table.filterRows(rows, 'a', ['v']).map((row) => row.v), ['a']);
  assert.deepEqual(rows.map((row) => row.v), ['a', 'b']);
});

test('filterRows：keys 省略或为空时匹配所有字段，数值字段可被搜索', () => {
  const rows = [
    { host: '10.0.0.1', port: 8080 },
    { host: '10.0.0.2', port: 443 },
  ];
  assert.deepEqual(table.filterRows(rows, '8080', ['port']).map((row) => row.host), ['10.0.0.1']);
  assert.deepEqual(table.filterRows(rows, '10.0.0.2').map((row) => row.host), ['10.0.0.2']);
  assert.deepEqual(table.filterRows(rows, '443', []).map((row) => row.host), ['10.0.0.2']);
  // 单字符串形式的 keys
  assert.deepEqual(table.filterRows(rows, '443', 'port').map((row) => row.host), ['10.0.0.2']);
  // null / undefined 单元格不参与匹配也不会报错
  const sparse = [{ a: null, b: 'ok' }, { a: undefined, b: 'no' }];
  assert.deepEqual(table.filterRows(sparse, 'ok', ['a', 'b']).map((row) => row.b), ['ok']);
});

test('filterRows：参数非法时抛出中文错误', () => {
  assert.throws(() => table.filterRows('nope', 'x'), /rows 必须是数组/);
  assert.throws(() => table.filterRows([], 'x', [1]), /每一项都必须是字符串/);
  assert.throws(() => table.filterRows([], 'x', 42), /keys 必须是字符串或字符串数组/);
});

test('paginate：第 1 页、最后页与 from/to 计算', () => {
  const rows = Array.from({ length: 25 }, (_, index) => ({ id: index + 1 }));
  const first = table.paginate(rows, 1, 10);
  assert.deepEqual(first, { items: rows.slice(0, 10), page: 1, pages: 3, total: 25, from: 1, to: 10 });

  const second = table.paginate(rows, 2, 10);
  assert.deepEqual(second.items, rows.slice(10, 20));
  assert.equal(second.from, 11);
  assert.equal(second.to, 20);

  const last = table.paginate(rows, 3, 10);
  assert.equal(last.items.length, 5);
  assert.equal(last.from, 21);
  assert.equal(last.to, 25);
  assert.equal(last.pages, 3);

  const exact = table.paginate(rows.slice(0, 20), 2, 10);
  assert.equal(exact.pages, 2);
  assert.equal(exact.to, 20);
});

test('paginate：越界页码夹到有效范围', () => {
  const rows = Array.from({ length: 25 }, (_, index) => ({ id: index + 1 }));
  const tooHigh = table.paginate(rows, 99, 10);
  assert.equal(tooHigh.page, 3);
  assert.equal(tooHigh.from, 21);
  assert.equal(tooHigh.to, 25);

  const tooLow = table.paginate(rows, 0, 10);
  assert.equal(tooLow.page, 1);
  assert.equal(tooLow.from, 1);

  const negative = table.paginate(rows, -5, 10);
  assert.equal(negative.page, 1);

  const notNumber = table.paginate(rows, 'abc', 10);
  assert.equal(notNumber.page, 1);
});

test('paginate：空数据与非法 pageSize', () => {
  assert.deepEqual(table.paginate([], 1, 10), {
    items: [],
    page: 1,
    pages: 0,
    total: 0,
    from: 0,
    to: 0,
  });
  assert.deepEqual(table.paginate([], 7, 20), {
    items: [],
    page: 1,
    pages: 0,
    total: 0,
    from: 0,
    to: 0,
  });

  const rows = Array.from({ length: 25 }, (_, index) => ({ id: index + 1 }));
  // pageSize 为 0 / 负数 / NaN 时按默认 10 处理
  for (const size of [0, -10, NaN, undefined, 'abc']) {
    assert.equal(table.paginate(rows, 1, size).items.length, 10);
  }
  assert.equal(table.paginate(rows, 1, 7).pages, 4);
  assert.throws(() => table.paginate(null, 1, 10), /rows 必须是数组/);
});

test('paginate：不修改入参', () => {
  const rows = [{ id: 1 }, { id: 2 }];
  const snapshot = JSON.stringify(rows);
  const result = table.paginate(rows, 1, 10);
  assert.notEqual(result.items, rows);
  assert.equal(JSON.stringify(rows), snapshot);
});

test('pageSizeOptions：按总条数返回可选档位', () => {
  assert.deepEqual(table.pageSizeOptions(100), [10, 20, 50, 100]);
  assert.deepEqual(table.pageSizeOptions(1000), [10, 20, 50, 100]);
  assert.deepEqual(table.pageSizeOptions(49), [10, 20]);
  assert.deepEqual(table.pageSizeOptions(50), [10, 20, 50]);
  assert.deepEqual(table.pageSizeOptions(30), [10, 20]);
  assert.deepEqual(table.pageSizeOptions(10), [10]);
  assert.deepEqual(table.pageSizeOptions(5), [10]);
  assert.deepEqual(table.pageSizeOptions(0), [10]);
  assert.deepEqual(table.pageSizeOptions(-1), [10]);
  assert.deepEqual(table.pageSizeOptions(NaN), [10]);
  assert.deepEqual(table.pageSizeOptions(20), [10, 20]);

  // 返回新数组，调用方修改不会污染内部档位
  const options = table.pageSizeOptions(100);
  options.pop();
  assert.deepEqual(table.pageSizeOptions(100), [10, 20, 50, 100]);
});

test('parseSortDir：归一化为 asc / desc', () => {
  assert.equal(table.parseSortDir('desc'), 'desc');
  assert.equal(table.parseSortDir('DESC'), 'desc');
  assert.equal(table.parseSortDir(' descending '), 'desc');
  assert.equal(table.parseSortDir('descend'), 'desc');
  assert.equal(table.parseSortDir('-1'), 'desc');
  assert.equal(table.parseSortDir(-1), 'desc');
  assert.equal(table.parseSortDir('asc'), 'asc');
  assert.equal(table.parseSortDir('ASCENDING'), 'asc');
  assert.equal(table.parseSortDir('random'), 'asc');
  assert.equal(table.parseSortDir(''), 'asc');
  assert.equal(table.parseSortDir(undefined), 'asc');
  assert.equal(table.parseSortDir(null), 'asc');
});

test('组合使用：排序 → 筛选 → 分页，仅使用临时目录中的数据', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safecenter-table-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const rows = [
    { name: 'Beta', port: 22, seen: '2024-03-02' },
    { name: 'alpha', port: 8080, seen: '2024/01/15' },
    { name: 'Gamma', port: 3306, seen: '2023-12-31' },
    { name: 'delta', port: 443, seen: '2024-02-01' },
  ];
  const file = path.join(dir, 'rows.json');
  fs.writeFileSync(file, JSON.stringify(rows), 'utf8');
  const raw = fs.readFileSync(file, 'utf8');
  const loaded = JSON.parse(raw);

  const sorted = table.sortRows(loaded, 'seen', 'desc', { type: 'date' });
  assert.deepEqual(sorted.map((row) => row.name), ['Beta', 'delta', 'alpha', 'Gamma']);

  const filtered = table.filterRows(sorted, 'a', ['name']);
  assert.deepEqual(filtered.map((row) => row.name), ['Beta', 'delta', 'alpha', 'Gamma']);
  assert.deepEqual(
    table.filterRows(sorted, 'BETA', ['name']).map((row) => row.name),
    ['Beta'],
  );

  const page = table.paginate(filtered, 2, 2);
  assert.equal(page.pages, 2);
  assert.deepEqual(page.items.map((row) => row.name), ['alpha', 'Gamma']);
  assert.equal(page.from, 3);
  assert.equal(page.to, 4);

  // 磁盘文件保持原样，测试数据全部位于临时目录
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal(JSON.stringify(loaded), JSON.stringify(rows));
});
