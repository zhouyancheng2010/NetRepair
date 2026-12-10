'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const widget = require('../app/renderer/table-widget.js');
const table = require('../app/table.js');

/** 取名字列表，便于比对顺序。 */
function names(rows) {
  return rows.map((row) => row.name);
}

test('nextSort：无 → 升序 → 降序 → 无（A9-01 第三次点击恢复原序）', () => {
  let state = widget.nextSort(null, 'name');
  assert.deepEqual(state, { key: 'name', dir: 'asc' });
  state = widget.nextSort(state, 'name');
  assert.deepEqual(state, { key: 'name', dir: 'desc' });
  state = widget.nextSort(state, 'name');
  assert.deepEqual(state, { key: null, dir: null });
  // 换一列重新从升序开始
  assert.deepEqual(widget.nextSort(state, 'pid'), { key: 'pid', dir: 'asc' });
  assert.deepEqual(widget.nextSort({ key: 'name', dir: 'asc' }, 'pid'), { key: 'pid', dir: 'asc' });
});

test('nextSort：空 key 不产生排序状态', () => {
  assert.deepEqual(widget.nextSort({ key: 'name', dir: 'asc' }, ''), { key: null, dir: null });
  assert.deepEqual(widget.nextSort(null, undefined), { key: null, dir: null });
});

test('nextSort：兼容控制器的 { sortKey, sortDir } 形状', () => {
  const live = { sortKey: 'name', sortDir: 'asc' };
  assert.deepEqual(widget.nextSort(live, 'name'), { key: 'name', dir: 'desc' });
  assert.deepEqual(widget.nextSort({ sortKey: 'name', sortDir: 'desc' }, 'name'), { key: null, dir: null });
  assert.deepEqual(widget.nextSort({ sortKey: null, sortDir: null }, 'name'), { key: 'name', dir: 'asc' });
  assert.deepEqual(widget.nextSort({ sortKey: 'pid', sortDir: 'asc' }, 'name'), { key: 'name', dir: 'asc' });
});

test('sortRows：数字字段升序 / 降序，空值恒定排最后', () => {
  const rows = [
    { name: 'a', v: 30 },
    { name: 'b', v: '' },
    { name: 'c', v: 10 },
    { name: 'd', v: null },
    { name: 'e', v: 20 },
  ];
  assert.deepEqual(names(widget.sortRows(rows, 'v', 'asc', { type: 'number' })), ['c', 'e', 'a', 'b', 'd']);
  assert.deepEqual(names(widget.sortRows(rows, 'v', 'desc', { type: 'number' })), ['a', 'e', 'c', 'b', 'd']);
});

test('sortRows：稳定排序，相等项保持原始顺序（降序也不翻转）', () => {
  const rows = [
    { name: 'a', v: 1 },
    { name: 'b', v: 2 },
    { name: 'c', v: 1 },
    { name: 'd', v: 2 },
    { name: 'e', v: 1 },
  ];
  assert.deepEqual(names(widget.sortRows(rows, 'v', 'asc', { type: 'number' })), ['a', 'c', 'e', 'b', 'd']);
  assert.deepEqual(names(widget.sortRows(rows, 'v', 'desc', { type: 'number' })), ['b', 'd', 'a', 'c', 'e']);
});

test('sortRows：与 app/table.js 逐项对拍（number / string / date / auto）', () => {
  const datasets = [
    { rows: [{ name: 'x', v: 3 }, { name: 'y', v: '' }, { name: 'z', v: 1 }], key: 'v', type: 'number' },
    { rows: [{ name: '张三', v: '张三' }, { name: '李四', v: '李四' }, { name: '王五', v: '王五' }], key: 'v', type: 'string' },
    { rows: [{ name: 'a', v: '2024-01-02' }, { name: 'b', v: '2023-12-31' }, { name: 'c', v: '' }], key: 'v', type: 'date' },
    { rows: [{ name: 'a', v: '10' }, { name: 'b', v: '9' }, { name: 'c', v: '2' }], key: 'v', type: 'auto' },
    { rows: [{ name: 'a', v: 'x1' }, { name: 'b', v: 'x10' }, { name: 'c', v: 'x2' }], key: 'v', type: 'auto' },
  ];
  for (const item of datasets) {
    for (const dir of ['asc', 'desc']) {
      const expected = names(table.sortRows(item.rows, item.key, dir, { type: item.type }));
      const actual = names(widget.sortRows(item.rows, item.key, dir, { type: item.type }));
      assert.deepEqual(actual, expected, `${item.type}/${dir} 与 app/table.js 不一致`);
    }
  }
});

test('sortRows：不修改入参数组与行对象', () => {
  const rows = Object.freeze([
    Object.freeze({ name: 'a', v: 2 }),
    Object.freeze({ name: 'b', v: 1 }),
  ]);
  const snapshot = names(rows);
  const sorted = widget.sortRows(rows, 'v', 'asc', { type: 'number' });
  assert.deepEqual(snapshot, ['a', 'b']);
  assert.deepEqual(names(sorted), ['b', 'a']);
  assert.notEqual(sorted, rows);
});

test('sortRows：getValue 支持派生取值（服务状态按等级排序）', () => {
  const rank = { running: 0, stopped: 4, unknown: 9 };
  const rows = [
    { name: 'b', state: 'stopped' },
    { name: 'a', state: 'running' },
    { name: 'c', state: 'unknown' },
  ];
  const sorted = widget.sortRows(rows, 'state', 'asc', { type: 'number', getValue: (row) => rank[row.state] });
  assert.deepEqual(names(sorted), ['a', 'b', 'c']);
});

test('sortRows / filterRows / paginate：非法入参抛中文 TypeError', () => {
  assert.throws(() => widget.sortRows(null, 'v'), /rows 必须是数组/);
  assert.throws(() => widget.sortRows([], '  '), /key 必须是非空字符串/);
  assert.throws(() => widget.filterRows('x', 'a'), /rows 必须是数组/);
  assert.throws(() => widget.paginate({}, 1, 10), /rows 必须是数组/);
});

test('filterRows：不区分大小写，keys 限定字段，空关键字返回全部副本', () => {
  const rows = [
    { name: 'WinHTTP', desc: '代理' },
    { name: 'Spooler', desc: '打印' },
    { name: 'Winmgmt', desc: 'WMI' },
  ];
  assert.deepEqual(names(widget.filterRows(rows, 'win', { keys: ['name'] })), ['WinHTTP', 'Winmgmt']);
  assert.deepEqual(names(widget.filterRows(rows, '打印', { keys: ['name', 'desc'] })), ['Spooler']);
  const all = widget.filterRows(rows, '   ', { keys: ['name'] });
  assert.equal(all.length, 3);
  assert.notEqual(all, rows);
});

test('filterRows：searchText 覆盖字段列表（隐藏字段也能搜）', () => {
  const rows = [
    { name: 'a', hidden: '只看这个' },
    { name: 'b', hidden: '别的' },
  ];
  const hit = widget.filterRows(rows, '这个', { keys: ['name'], searchText: (row) => row.hidden });
  assert.deepEqual(names(hit), ['a']);
});

test('filterRows：空值与数组字段不会抛错', () => {
  const rows = [{ name: null }, { name: ['x', 'y'] }, { name: 'z' }];
  const hit = widget.filterRows(rows, 'y');
  assert.equal(hit.length, 1);
  assert.deepEqual(hit[0].name, ['x', 'y']);
  assert.equal(widget.filterRows(rows, 'nope').length, 0);
});

test('paginate：页码越界夹取，空数据 pages=0', () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ name: 'n' + i }));
  assert.deepEqual(widget.paginate(rows, 1, 10), { items: rows.slice(0, 10), page: 1, pages: 3, total: 25, from: 1, to: 10 });
  const last = widget.paginate(rows, 9, 10);
  assert.equal(last.page, 3);
  assert.equal(last.from, 21);
  assert.equal(last.to, 25);
  assert.deepEqual(widget.paginate(rows, 0, 10).page, 1);
  assert.deepEqual(widget.paginate([], 1, 10), { items: [], page: 1, pages: 0, total: 0, from: 0, to: 0 });
});

test('pageSizeOptions：档位取自 10/20/50，兜底至少 10', () => {
  assert.deepEqual(widget.pageSizeOptions(5), [10]);
  assert.deepEqual(widget.pageSizeOptions(10), [10]);
  assert.deepEqual(widget.pageSizeOptions(25), [10, 20]);
  assert.deepEqual(widget.pageSizeOptions(1000), [10, 20, 50]);
  assert.equal(widget.FILTER_DEBOUNCE_MS, 300, '筛选防抖必须是 300ms');
});

test('computeView：筛选 → 排序 → 分页一次算清（计数同步）', () => {
  const columns = [{ key: 'name', type: 'string' }, { key: 'v', type: 'number', sortable: true }];
  const rows = [
    { name: 'WinA', v: 3 },
    { name: 'WinB', v: 1 },
    { name: 'Other', v: 2 },
  ];
  const view = widget.computeView({
    rows, columns, sortKey: 'v', sortDir: 'asc', query: 'win', page: 1, pageSize: 10,
  });
  assert.equal(view.total, 3);
  assert.equal(view.matched, 2);
  assert.deepEqual(names(view.items), ['WinB', 'WinA']);
  assert.equal(view.pages, 1);
});

test('computeView：取消排序后回到原始顺序（A9-01）', () => {
  const columns = [{ key: 'name', type: 'string', sortable: true }];
  const rows = [{ name: 'c' }, { name: 'a' }, { name: 'b' }];
  const none = widget.computeView({ rows, columns, sortKey: null, sortDir: null, page: 1, pageSize: 10 });
  assert.deepEqual(names(none.items), ['c', 'a', 'b']);
  const asc = widget.computeView({ rows, columns, sortKey: 'name', sortDir: 'asc', page: 1, pageSize: 10 });
  assert.deepEqual(names(asc.items), ['a', 'b', 'c']);
});

test('computeView：空数据返回空页（A9-07 的数据面）', () => {
  const view = widget.computeView({ rows: [], columns: [{ key: 'name' }], page: 1, pageSize: 20 });
  assert.deepEqual(view.items, []);
  assert.equal(view.pages, 0);
  assert.equal(view.matched, 0);
});

test('normalizeOptions：默认排序 / 初始行 / 每页条数被正确读取', () => {
  const rows = [{ name: 'a' }];
  const opts = widget.normalizeOptions({
    columns: [{ key: 'name' }],
    rows,
    sortKey: 'memKB',
    sortDir: 'DESC',
    pageSize: '50',
  });
  assert.equal(opts.sortKey, 'memKB');
  assert.equal(opts.sortDir, 'desc');
  assert.deepEqual(opts.rows, rows);
  assert.notEqual(opts.rows, rows, 'rows 必须是副本');
  assert.equal(opts.pageSize, 50);

  // 缺省：不排序、空行、每页 10、空态文案“暂无数据”
  const empty = widget.normalizeOptions({ columns: [] });
  assert.equal(empty.sortKey, null);
  assert.equal(empty.sortDir, null);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.pageSize, 10);
  assert.equal(empty.emptyText, '暂无数据');

  // 方向非法 / 无排序键时忽略方向
  assert.equal(widget.normalizeOptions({ sortKey: 'x', sortDir: 'sideways' }).sortDir, null);
  assert.equal(widget.normalizeOptions({ sortDir: 'desc' }).sortKey, null);
  assert.equal(widget.normalizeOptions({ sortDir: 'desc' }).sortDir, null);
});

test('filterRows：兼容 app/table.js 的 string / string[] 第三个参数', () => {
  const rows = [
    { name: 'WinHTTP', desc: '代理服务' },
    { name: 'Spooler', desc: '打印' },
  ];
  assert.deepEqual(names(widget.filterRows(rows, 'win', 'name')), ['WinHTTP']);
  assert.deepEqual(names(widget.filterRows(rows, 'win', ['name', 'desc'])), ['WinHTTP']);
  assert.deepEqual(names(table.filterRows(rows, '打印', ['desc'])), ['Spooler']);
  assert.deepEqual(names(widget.filterRows(rows, '打印', ['desc'])), ['Spooler']);
  // 空白字符串 → 不限字段
  assert.equal(widget.filterRows(rows, 'win', '  ').length, 1);
});

test('computeView：所有列都标了 searchable:false 时不退化成“搜全字段”', () => {
  const columns = [{ key: 'name', searchable: false }, { key: 'desc', searchable: false }];
  const rows = [{ name: 'WinHTTP', desc: '代理' }];
  assert.equal(widget.computeView({ rows, columns, query: 'win', page: 1, pageSize: 10 }).matched, 0);
  // 不传 columns（无列信息）时保持“搜所有字段”的兜底
  assert.equal(widget.computeView({ rows, columns: [], query: 'win', page: 1, pageSize: 10 }).matched, 1);
});

test('computeView：sortKey 指向非排序列 / 不存在的列时不排序', () => {
  const columns = [{ key: 'name', sortable: true }, { key: 'path', sortable: false }];
  const rows = [{ name: 'b', path: 'z' }, { name: 'a', path: 'y' }];
  const view = widget.computeView({ rows, columns, sortKey: 'path', sortDir: 'asc', page: 1, pageSize: 10 });
  assert.deepEqual(view.items.map((r) => r.name), ['b', 'a']);
});

test('mount：非 DOM 入参抛中文 TypeError', () => {
  assert.throws(() => widget.mount(null, {}), /tableEl 必须是 DOM 元素/);
  assert.throws(() => widget.mount({}, {}), /tableEl 必须是 DOM 元素/);
});

test('导出形态：浏览器挂 window.TableWidget，Node 走 module.exports', () => {
  assert.equal(typeof widget.mount, 'function');
  assert.equal(typeof globalThis.TableWidget, 'object');
  assert.equal(globalThis.TableWidget.mount, widget.mount);
});
