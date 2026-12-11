'use strict';

/*
 * 公共长列表组件：排序 / 筛选 / 分页 / 勾选（普通 script，非 module）。
 *
 *   浏览器：<script src="table-widget.js"></script>  →  window.TableWidget
 *   Node  ：require('../app/renderer/table-widget.js')  →  纯函数（供 node --test）
 *
 * 用法：
 *   const ctrl = TableWidget.mount(document.getElementById('procTable'), {
 *     columns: [{ key: 'name', label: '名称', sortable: true, render: (row) => node }],
 *     rows: [...],
 *     pageSize: 20,
 *     headSelector: '.sys-thead',       // 复用页面已有的表头（保留列宽拖拽手柄）
 *     bodySelector: '.sys-rows',        // 复用页面已有的滚动容器
 *     rowClass: 'sys-row proc',
 *     filter: false                     // 顶部筛选框；true 或 { placeholder }
 *   });
 *   ctrl.setRows(newRows);  ctrl.getState();  ctrl.destroy();
 *
 * 设计约束：
 *   - 零第三方依赖；不修改入参（rows 只做浅拷贝，行对象本身不写）。
 *   - 排序规则与 app/table.js 完全一致：空值恒定排最后、相等时保持原始相对顺序
 *     （稳定排序），字符串用 localeCompare('zh')。渲染层不能 require，故内联一份
 *     等价实现，并由 test/table-widget.test.js 与 app/table.js 做对拍。
 *   - 勾选状态按“业务键”（大文件用 path）维护在 Set 中，排序 / 翻页后不会串行。
 *   - 状态记忆：setRows() 不重置排序、筛选与页码（页码越界自动夹取），
 *     视图切换后回到该列表仍是原页码（见实施清单 2.4 A9-03 的选择）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) {
    try { root.TableWidget = api; } catch (e) { /* 只读全局时忽略 */ }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** 未显式指定 pageSize 时使用的默认每页条数。 */
  const DEFAULT_PAGE_SIZE = 10;

  /** 界面上可选的每页条数档位（升序）。 */
  const PAGE_SIZE_CHOICES = Object.freeze([10, 20, 50]);

  /** 允许的排序类型。 */
  const SORT_TYPES = Object.freeze(['auto', 'number', 'string', 'date']);

  /** 纯数字字符串：排除 ''、'1e'、'Infinity'、'0x10' 等。 */
  const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

  /** 日期字符串至少应包含 '-' 或 '/'，避免把 '12'、'2024' 误判成日期。 */
  const DATE_SEPARATOR_RE = /[-/]/;

  /** 筛选输入防抖时长（毫秒）。 */
  const FILTER_DEBOUNCE_MS = 300;

  /* ------------------------------------------------------------------ *
   * 纯函数内核（与 app/table.js 等价）
   * ------------------------------------------------------------------ */

  /** 判断是否为空值：null / undefined / 纯空白字符串。 */
  function isBlank(value) {
    if (value === null || value === undefined) return true;
    if (typeof value === 'string') return value.trim() === '';
    return false;
  }

  /** 转成可比较的数字；无法转换时返回 null。 */
  function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
      const text = value.trim();
      if (!NUMERIC_RE.test(text)) return null;
      const num = Number(text);
      return Number.isFinite(num) ? num : null;
    }
    return null;
  }

  /** 转成可比较的时间戳（毫秒）；无法解析时返回 null。 */
  function toTime(value) {
    if (value instanceof Date) {
      const time = value.getTime();
      return Number.isFinite(time) ? time : null;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (text === '') return null;
      const time = Date.parse(text);
      return Number.isNaN(time) ? null : time;
    }
    return null;
  }

  /** 判断单个值是否“像日期”：可解析，且字符串形式包含 '-' 或 '/'。 */
  function isDateLike(value) {
    if (value instanceof Date) return toTime(value) !== null;
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (text === '' || !DATE_SEPARATOR_RE.test(text)) return false;
    return toTime(text) !== null;
  }

  /** 根据非空值样本推断排序类型：number > date > string。 */
  function inferType(values) {
    if (!values.length) return 'string';
    if (values.every((value) => toNumber(value) !== null)) return 'number';
    if (values.every((value) => isDateLike(value))) return 'date';
    return 'string';
  }

  /** 把排序方向归一化为 'asc' | 'desc'。 */
  function parseSortDir(value) {
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase();
      if (text === 'desc' || text === 'descending' || text === 'descend' || text === '-1') return 'desc';
      return 'asc';
    }
    if (value === -1) return 'desc';
    return 'asc';
  }

  /** 退化为 >= 1 的整数，非法时用兜底值。 */
  function toPositiveInt(value, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    const int = Math.floor(num);
    return int >= 1 ? int : fallback;
  }

  /**
   * 表头点击的状态机：无 → 升序 → 降序 → 无（恢复原始顺序）。
   * 入参兼容两种形状：{ key, dir }（组件对外契约）与 { sortKey, sortDir }（控制器状态）。
   * @param {{key?:string,dir?:string,sortKey?:string,sortDir?:string}|null} current 当前排序状态
   * @param {string} key 被点击的列
   * @returns {{key:string|null, dir:'asc'|'desc'|null}}
   */
  function nextSort(current, key) {
    const state = current && typeof current === 'object' ? current : {};
    const curKey = state.key === undefined || state.key === null ? state.sortKey : state.key;
    const curDir = state.dir === undefined || state.dir === null ? state.sortDir : state.dir;
    const name = typeof key === 'string' ? key : '';
    if (!name) return { key: null, dir: null };
    if (curKey !== name) return { key: name, dir: 'asc' };
    if (curDir === 'asc') return { key: name, dir: 'desc' };
    if (curDir === 'desc') return { key: null, dir: null };
    return { key: name, dir: 'asc' };
  }

  /** 构造取值函数：优先 options.getValue，其次是字段名。 */
  function createGetter(key, options) {
    const opts = options && typeof options === 'object' ? options : {};
    if (typeof opts.getValue === 'function') return opts.getValue;
    if (typeof key === 'function') return key;
    if (typeof key !== 'string' || key.trim() === '') {
      throw new TypeError('sortRows: key 必须是非空字符串或取值函数');
    }
    const name = key.trim();
    return (row) => (row === null || row === undefined ? undefined : row[name]);
  }

  /**
   * 稳定排序（不修改入参）；空值 / 非法值恒定最后。
   * @param {Array} rows 数据行
   * @param {string|Function} key 字段名或取值函数
   * @param {'asc'|'desc'} [dir='asc'] 排序方向
   * @param {{type?:string, getValue?:Function}} [options] 类型与自定义取值
   * @returns {Array} 新数组
   */
  function sortRows(rows, key, dir, options) {
    if (!Array.isArray(rows)) throw new TypeError('sortRows: rows 必须是数组');
    const opts = options && typeof options === 'object' ? options : {};
    const type = opts.type === undefined || opts.type === null ? 'auto' : String(opts.type).trim().toLowerCase();
    if (!SORT_TYPES.includes(type)) {
      throw new TypeError('sortRows: type 必须是 ' + SORT_TYPES.join('/') + ' 之一');
    }
    const get = createGetter(key, opts);
    if (rows.length <= 1) return rows.slice();

    const order = parseSortDir(dir);
    const values = rows.map((row, index) => get(row, index));
    const actualType = type === 'auto'
      ? inferType(values.filter((value) => !isBlank(value)))
      : type;

    const entries = values.map((value, index) => {
      let sortKey;
      let invalid;
      if (actualType === 'number') {
        sortKey = toNumber(value);
        invalid = sortKey === null;
      } else if (actualType === 'date') {
        sortKey = toTime(value);
        invalid = sortKey === null;
      } else {
        invalid = isBlank(value);
        sortKey = invalid ? '' : String(value);
      }
      return { index, sortKey, invalid };
    });

    entries.sort((left, right) => {
      if (left.invalid || right.invalid) {
        if (left.invalid && right.invalid) return left.index - right.index;
        return left.invalid ? 1 : -1;
      }

      let result;
      if (actualType === 'string') {
        result = left.sortKey.localeCompare(right.sortKey, 'zh');
        if (result !== 0) result = result < 0 ? -1 : 1;
      } else {
        result = left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0;
      }

      if (result === 0) return left.index - right.index;
      return order === 'desc' ? -result : result;
    });

    return entries.map((entry) => rows[entry.index]);
  }

  /** 单个值是否包含关键字（needle 已转小写）。 */
  function valueMatches(value, needle) {
    if (value === null || value === undefined) return false;
    if (typeof value === 'object' && !(value instanceof Date)) {
      if (Array.isArray(value)) return value.some((item) => valueMatches(item, needle));
      return Object.keys(value).some((name) => valueMatches(value[name], needle));
    }
    return String(value).toLowerCase().includes(needle);
  }

  /**
   * 筛选（不区分大小写的包含匹配，不修改入参）。
   * @param {Array} rows 数据行
   * @param {*} query 关键字；空白时返回全部副本
   * @param {string|string[]|{keys?:string[], searchText?:Function, allKeysOff?:boolean}} [options]
   *        兼容 app/table.js 的 string|string[]：当作 keys；
   *        keys：参与匹配的字段；searchText：整行取文本（优先于 keys）；
   *        allKeysOff：宿主明确关掉了所有列的搜索（keys 为空但列存在）时不做全字段兜底
   * @returns {Array} 命中行组成的新数组
   */
  function filterRows(rows, query, options) {
    if (!Array.isArray(rows)) throw new TypeError('filterRows: rows 必须是数组');
    const opts = normalizeFilterOptions(options);
    const text = query === null || query === undefined ? '' : String(query).trim();
    if (text === '') return rows.slice();

    const needle = text.toLowerCase();
    const searchText = opts.searchText;
    const keys = opts.keys;

    return rows.filter((row) => {
      if (row === null || row === undefined) return false;
      if (searchText) return valueMatches(searchText(row), needle);
      if (keys.length > 0) return keys.some((name) => valueMatches(row[name], needle));
      if (opts.allKeysOff) return false;
      if (typeof row !== 'object') return valueMatches(row, needle);
      return Object.keys(row).some((name) => valueMatches(row[name], needle));
    });
  }

  /** 归一化 filterRows 的第三个参数（字符串 / 字符串数组 / 选项对象）。 */
  function normalizeFilterOptions(options) {
    if (options === null || options === undefined) return { keys: [], searchText: null, allKeysOff: false };
    if (typeof options === 'string') return { keys: options.trim() ? [options.trim()] : [], searchText: null, allKeysOff: false };
    if (Array.isArray(options)) {
      return {
        keys: options.filter((key) => typeof key === 'string' && key !== ''),
        searchText: null,
        allKeysOff: false,
      };
    }
    if (typeof options !== 'object') {
      throw new TypeError('filterRows: keys 必须是字符串或字符串数组');
    }
    return {
      keys: Array.isArray(options.keys) ? options.keys.filter((key) => typeof key === 'string' && key !== '') : [],
      searchText: typeof options.searchText === 'function' ? options.searchText : null,
      allKeysOff: options.allKeysOff === true,
    };
  }

  /**
   * 分页（不修改入参）；页码越界自动夹取。
   * @returns {{items:Array,page:number,pages:number,total:number,from:number,to:number}}
   */
  function paginate(rows, page, pageSize) {
    if (!Array.isArray(rows)) throw new TypeError('paginate: rows 必须是数组');
    const size = toPositiveInt(pageSize, DEFAULT_PAGE_SIZE);
    const total = rows.length;
    if (total === 0) return { items: [], page: 1, pages: 0, total: 0, from: 0, to: 0 };

    const pages = Math.ceil(total / size);
    const wanted = toPositiveInt(page, 1);
    const current = Math.min(Math.max(wanted, 1), pages);
    const start = (current - 1) * size;
    const items = rows.slice(start, start + size);
    return { items, page: current, pages, total, from: start + 1, to: start + items.length };
  }

  /** 返回可用档位：<= n 的档位；一个都没有时返回 [10]。 */
  function pageSizeOptions(n) {
    const limit = Number(n);
    const max = Number.isFinite(limit) ? Math.floor(limit) : 0;
    const options = PAGE_SIZE_CHOICES.filter((size) => size <= max);
    return options.length > 0 ? options.slice() : [PAGE_SIZE_CHOICES[0]];
  }

  /**
   * 一次算出「筛选 → 排序 → 分页」的可见结果。
   * @param {{rows:Array, columns?:Array, sortKey?:string, sortDir?:string,
   *          query?:string, page?:number, pageSize?:number, searchText?:Function}} input
   * @returns {{items:Array,total:number,matched:number,page:number,pages:number,
   *            from:number,to:number,pageSize:number,itemsAll:Array}}
   */
  function computeView(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const rows = Array.isArray(opts.rows) ? opts.rows : [];
    const columns = Array.isArray(opts.columns) ? opts.columns : [];
    const pageSize = toPositiveInt(opts.pageSize, DEFAULT_PAGE_SIZE);

    const searchableColumns = columns.filter((col) => col && col.searchable !== false && col.key);
    const matched = filterRows(rows, opts.query, {
      keys: searchableColumns.map((col) => col.key),
      searchText: opts.searchText,
      // 宿主明确把所有列标成 searchable:false 时，不要退化成“搜所有字段”
      allKeysOff: columns.length > 0 && searchableColumns.length === 0,
    });

    let ordered = matched;
    const dir = opts.sortDir === 'asc' || opts.sortDir === 'desc' ? opts.sortDir : null;
    if (opts.sortKey && dir) {
      const col = columns.filter((c) => c && c.key === opts.sortKey)[0];
      // 明确标了 sortable:false 的列（如“操作”）不参与排序；列未声明时按调用方意愿排序
      const sortable = col ? col.sortable !== false : true;
      if (sortable) {
        ordered = sortRows(matched, opts.sortKey, dir, {
          type: col && col.type ? col.type : 'auto',
          getValue: col && typeof col.sortValue === 'function' ? col.sortValue : null,
        });
      }
    }

    const page = paginate(ordered, opts.page, pageSize);
    return {
      items: page.items,
      itemsAll: ordered,
      total: rows.length,
      matched: ordered.length,
      page: page.page,
      pages: page.pages,
      from: page.from,
      to: page.to,
      pageSize,
    };
  }

  /* ------------------------------------------------------------------ *
   * DOM 层
   * ------------------------------------------------------------------ */

  function isElement(node) {
    return !!node && typeof node === 'object' && node.nodeType === 1;
  }

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  /** 归一化 mount 选项（缺省值集中在这里，调用方不必兜底）。 */
  function normalizeOptions(opts) {
    const input = opts && typeof opts === 'object' ? opts : {};
    const filter = input.filter;
    const filterEnabled = filter === true || (!!filter && typeof filter === 'object');
    const selectable = input.selectable && typeof input.selectable === 'object' ? input.selectable : null;
    const sortKey = typeof input.sortKey === 'string' && input.sortKey ? input.sortKey : null;
    const sortDirRaw = typeof input.sortDir === 'string' ? input.sortDir.trim().toLowerCase() : '';
    return {
      columns: Array.isArray(input.columns) ? input.columns.slice() : [],
      rows: Array.isArray(input.rows) ? input.rows.slice() : [],
      sortKey,
      sortDir: sortKey && (sortDirRaw === 'asc' || sortDirRaw === 'desc') ? sortDirRaw : null,
      rowClass: typeof input.rowClass === 'string' && input.rowClass ? input.rowClass : 'tw-row',
      headClass: typeof input.headClass === 'string' && input.headClass ? input.headClass : 'tw-head',
      bodyClass: typeof input.bodyClass === 'string' && input.bodyClass ? input.bodyClass : 'tw-body',
      headSelector: typeof input.headSelector === 'string' ? input.headSelector : '',
      bodySelector: typeof input.bodySelector === 'string' ? input.bodySelector : '',
      pageSize: toPositiveInt(input.pageSize, DEFAULT_PAGE_SIZE),
      filterEnabled,
      filterPlaceholder: filter && typeof filter === 'object' && filter.placeholder
        ? String(filter.placeholder)
        : '筛选…',
      emptyText: typeof input.emptyText === 'string' ? input.emptyText : '暂无数据',
      onRowClick: typeof input.onRowClick === 'function' ? input.onRowClick : null,
      selectable,
      toggleOnRowClick: input.toggleOnRowClick !== false,
      onSelectionChange: typeof input.onSelectionChange === 'function' ? input.onSelectionChange : null,
      rowKey: typeof input.rowKey === 'function' ? input.rowKey : null,
      searchText: typeof input.searchText === 'function' ? input.searchText : null
    };
  }

  /** 行对应的勾选业务键。 */
  function makeKeyOf(options) {
    const sel = options.selectable || {};
    if (typeof sel.keyOf === 'function') return sel.keyOf;
    if (typeof options.rowKey === 'function') return options.rowKey;
    return (row) => row;
  }

  /** 该行是否允许勾选（未声明 isSelectable 时一律允许）。 */
  function makeSelectable(options) {
    const sel = options.selectable || {};
    if (typeof sel.isSelectable === 'function') return sel.isSelectable;
    return () => true;
  }

  /**
   * 挂载表格组件。
   * @param {Element} tableEl 容器（内部会安排 表头 / 滚动体 / 分页 三块）
   * @param {object} opts 见 normalizeOptions
   * @returns {object} controller
   */
  function mount(tableEl, opts) {
    if (!isElement(tableEl)) throw new TypeError('TableWidget.mount: tableEl 必须是 DOM 元素');
    // 同一容器重复 mount 会叠加监听和分页条（点击一次排序两次），直接复用已有实例
    const existingController = tableEl.__twController;
    if (existingController && typeof existingController.destroy === 'function') return existingController;
    const options = normalizeOptions(opts);
    const columns = options.columns.filter((col) => col && typeof col === 'object' && col.key);
    const keyOf = makeKeyOf(options);
    const selectableOf = makeSelectable(options);

    const state = {
      rows: options.rows.slice(),
      sortKey: options.sortKey,
      sortDir: options.sortKey ? options.sortDir : null,
      query: '',
      page: 1,
      pageSize: options.pageSize,
      emptyText: options.emptyText
    };
    const selected = new Set();
    let lastView = null;
    let filterTimer = null;
    let destroyed = false;

    /* ---------- 结构：toolbar(可选) + head + body + pager ---------- */
    const head = options.headSelector ? tableEl.querySelector(options.headSelector) : null;
    const body = options.bodySelector ? tableEl.querySelector(options.bodySelector) : null;
    const headEl = head || el('div', options.headClass);
    const bodyEl = body || el('div', options.bodyClass);

    if (!head) tableEl.insertBefore(headEl, tableEl.firstChild);
    if (!body) {
      if (headEl.parentNode !== tableEl) tableEl.appendChild(bodyEl);
      else tableEl.insertBefore(bodyEl, headEl.nextSibling);
    }

    let toolbar = null;
    let filterInput = null;
    if (options.filterEnabled) {
      toolbar = el('div', 'tw-toolbar');
      filterInput = el('input', 'tw-filter');
      filterInput.type = 'search';
      filterInput.placeholder = options.filterPlaceholder;
      filterInput.setAttribute('aria-label', options.filterPlaceholder);
      const label = el('span', 'tw-toolbar-label');
      label.textContent = '筛选';
      toolbar.append(label, filterInput);
      tableEl.insertBefore(toolbar, headEl);
    }

    const pager = el('div', 'tw-pager');

    /* ---------- 表头 ---------- */
    bodyEl.setAttribute('role', 'rowgroup');
    const headCells = buildHead();

    function buildHead() {
      const existing = Array.from(headEl.children);
      const offset = options.selectable ? 1 : 0;
      const expected = columns.length + offset;
      const reuse = existing.length === expected;
      // 列宽拖拽手柄挂在原表头格子里；无论复用还是重建，都按列下标把它们搬过去
      const gripsByIndex = new Map();
      existing.forEach((cell, i) => {
        const grips = Array.from(cell.children).filter((child) => child.classList && child.classList.contains('col-resizer'));
        if (grips.length) gripsByIndex.set(i, grips);
      });
      headEl.setAttribute('role', 'row');

      const cells = columns.map((col, index) => {
        const cell = reuse ? existing[index + offset] : el('span', '');
        const grips = gripsByIndex.get(index + offset) || [];
        const label = el('span', 'tw-label');
        const text = el('span', 'tw-label-text');
        text.textContent = col.label === undefined || col.label === null ? String(col.key) : String(col.label);
        const arrow = el('i', 'tw-sort');
        arrow.setAttribute('aria-hidden', 'true');
        label.append(text, arrow);
        cell.textContent = '';
        cell.append(label);
        grips.forEach((grip) => cell.append(grip));

        const classes = ['tw-cell'];
        if (col.sortable) classes.push('sortable');
        if (col.align === 'right') classes.push('act-col');
        if (typeof col.headClass === 'string' && col.headClass) col.headClass.split(/\s+/).forEach((c) => { if (c) classes.push(c); });
        cell.className = classes.join(' ');
        cell.setAttribute('role', 'columnheader');
        if (col.sortable) {
          cell.dataset.sortKey = col.key;
          cell.setAttribute('tabindex', '0');
          cell.setAttribute('title', '点击 / 回车排序：升序 → 降序 → 取消');
          cell.classList.add('tw-sortable');
        } else {
          delete cell.dataset.sortKey;
          cell.removeAttribute('tabindex');
          cell.removeAttribute('title');
          cell.removeAttribute('aria-sort');
          cell.classList.remove('tw-sortable', 'sorted');
        }
        return cell;
      });

      // 勾选列：表头补一个空列，保证与行内网格列数一致
      if (options.selectable) {
        const pickHead = reuse ? existing[0] : el('span', '');
        pickHead.textContent = '';
        pickHead.className = 'tw-cell tw-pick';
        pickHead.setAttribute('role', 'columnheader');
        delete pickHead.dataset.sortKey;
        pickHead.removeAttribute('tabindex');
        cells.unshift(pickHead);
      }

      headEl.textContent = '';
      cells.forEach((cell) => headEl.appendChild(cell));
      return cells;
    }

    /* ---------- 分页 ---------- */
    function renderPager(view) {
      // 分页每帧重建：记住焦点位置，重建后恢复，避免键盘操作被打断
      const active = document.activeElement;
      let focusNav = null;
      if (active && pager.contains(active)) {
        if (active.dataset && active.dataset.nav) focusNav = active.dataset.nav;
        else if (active.classList && active.classList.contains('tw-size-sel')) focusNav = 'size';
      }
      pager.textContent = '';
      // A9-07：没有匹配数据时整块隐藏
      if (!view || view.matched === 0) {
        pager.hidden = true;
        return;
      }
      pager.hidden = false;

      const totalWrap = el('span', 'tw-total');
      totalWrap.textContent = '共 ' + view.matched + ' 条';
      if (view.matched !== view.total) totalWrap.title = '已筛选，全部 ' + view.total + ' 条';
      pager.appendChild(totalWrap);

      const sep1 = el('span', 'tw-sep');
      sep1.textContent = '·';
      pager.appendChild(sep1);

      const sizeWrap = el('label', 'tw-size');
      sizeWrap.append(document.createTextNode('每页 '));
      const sizeSel = el('select', 'tw-size-sel');
      sizeSel.setAttribute('aria-label', '每页条数');
      const choices = pageSizeOptions(view.total);
      const list = choices.indexOf(state.pageSize) >= 0 ? choices : choices.concat([state.pageSize]).sort((a, b) => a - b);
      list.forEach((size) => {
        const opt = el('option');
        opt.value = String(size);
        opt.textContent = String(size);
        if (size === state.pageSize) opt.selected = true;
        sizeSel.appendChild(opt);
      });
      sizeSel.addEventListener('change', () => {
        state.pageSize = toPositiveInt(sizeSel.value, DEFAULT_PAGE_SIZE);
        state.page = 1;
        render();
      });
      sizeWrap.appendChild(sizeSel);
      pager.appendChild(sizeWrap);

      const sep2 = el('span', 'tw-sep');
      sep2.textContent = '·';
      pager.appendChild(sep2);

      const prev = el('button', 'tw-btn');
      prev.type = 'button';
      prev.dataset.nav = 'prev';
      prev.textContent = '上一页';
      prev.setAttribute('aria-label', '上一页');
      prev.disabled = view.page <= 1;
      prev.addEventListener('click', () => goTo(view.page - 1));
      pager.appendChild(prev);

      const pageText = el('span', 'tw-page');
      pageText.textContent = '第 ' + view.page + '/' + (view.pages || 1) + ' 页';
      pager.appendChild(pageText);

      const next = el('button', 'tw-btn');
      next.type = 'button';
      next.dataset.nav = 'next';
      next.textContent = '下一页';
      next.setAttribute('aria-label', '下一页');
      next.disabled = view.page >= (view.pages || 1);
      next.addEventListener('click', () => goTo(view.page + 1));
      pager.appendChild(next);

      if (focusNav) {
        const target = focusNav === 'size' ? pager.querySelector('.tw-size-sel') : pager.querySelector('[data-nav="' + focusNav + '"]');
        if (target && !target.disabled) { try { target.focus(); } catch (e) {} }
      }
    }

    function goTo(page) {
      state.page = Math.max(1, Math.floor(Number(page) || 1));
      render();
    }

    /* ---------- 行 ---------- */
    function createRow(row, index) {
      const node = el('div', options.rowClass);
      node.setAttribute('role', 'row');
      node.dataset.rowIndex = String(index);

      if (options.selectable) {
        const cell = el('div', 'tw-cell tw-pick');
        cell.setAttribute('role', 'gridcell');
        const chk = el('input', 'tw-chk');
        chk.type = 'checkbox';
        chk.setAttribute('aria-label', '选择该行');
        const canPick = selectableOf(row) !== false;
        chk.checked = canPick && selected.has(keyOf(row));
        chk.disabled = !canPick;
        if (!canPick) {
          chk.title = '该文件不建议删除，已禁止勾选';
          node.classList.add('tw-no-pick');
        }
        chk.addEventListener('change', () => setSelected(row, chk.checked));
        cell.appendChild(chk);
        node.appendChild(cell);
      }

      columns.forEach((col) => {
        let cell = typeof col.render === 'function' ? col.render(row, index) : null;
        if (!isElement(cell)) {
          const fallback = el('div', 'tw-cell');
          const value = row === null || row === undefined ? '' : row[col.key];
          if (typeof col.format === 'function') fallback.textContent = String(col.format(value, row));
          else fallback.textContent = value === null || value === undefined ? '' : String(value);
          cell = fallback;
        }
        // 交互元素（按钮 / 下拉 / 链接）保留自身语义，不被覆盖成 gridcell
        const tag = String(cell.tagName || '').toUpperCase();
        if (tag !== 'BUTTON' && tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'A') {
          cell.setAttribute('role', 'gridcell');
        }
        node.appendChild(cell);
      });

      if (options.selectable) node.classList.toggle('picked', selected.has(keyOf(row)));

      if (typeof options.onRowClick === 'function') {
        node.addEventListener('click', (ev) => {
          if (isInteractive(ev.target)) return;
          options.onRowClick(row, ev);
        });
      } else if (options.selectable && options.toggleOnRowClick) {
        node.addEventListener('click', (ev) => {
          if (isInteractive(ev.target)) return;
          toggleRow(row);
        });
      }

      return node;
    }

    function isInteractive(target) {
      if (!target || !target.closest) return false;
      return !!target.closest('input,button,select,a,textarea,label');
    }

    /* ---------- 勾选 ---------- */
    function setSelected(row, on) {
      if (on && selectableOf(row) === false) return;   // 不可勾选的行（如系统文件）直接忽略
      const key = keyOf(row);
      if (on) selected.add(key);
      else selected.delete(key);
      syncSelectionUi();
      if (options.onSelectionChange) {
        try { options.onSelectionChange(Array.from(selected)); } catch (e) { /* 回调异常不影响组件 */ }
      }
    }

    function toggleRow(row) {
      if (selectableOf(row) === false) return;
      setSelected(row, !selected.has(keyOf(row)));
    }

    /** 只同步已渲染行的勾选外观（不重建 DOM，避免丢失滚动位置）。 */
    function syncSelectionUi() {
      if (!options.selectable) return;
      const rows = Array.from(bodyEl.children);
      rows.forEach((node) => {
        const chk = node.querySelector && node.querySelector('.tw-chk');
        if (!chk) return;
        const index = Number(node.dataset.rowIndex);
        const row = lastView && lastView.items ? lastView.items[index] : null;
        if (!row) return;
        const on = selected.has(keyOf(row));
        chk.checked = on;
        node.classList.toggle('picked', on);
      });
    }

    /* ---------- 渲染 ---------- */
    function render() {
      if (destroyed) return;
      const view = computeView({
        rows: state.rows,
        columns,
        sortKey: state.sortKey,
        sortDir: state.sortDir,
        query: state.query,
        page: state.page,
        pageSize: state.pageSize,
        searchText: options.searchText
      });
      lastView = view;
      state.page = view.page;
      state.pageSize = view.pageSize;

      bodyEl.textContent = '';
      if (view.items.length === 0) {
        const empty = el('div', 'tw-empty empty-tip');
        empty.setAttribute('role', 'status');
        empty.setAttribute('aria-live', 'polite');
        empty.textContent = state.emptyText || '暂无数据';
        bodyEl.appendChild(empty);
      } else {
        const frag = document.createDocumentFragment();
        view.items.forEach((row, index) => frag.appendChild(createRow(row, index)));
        bodyEl.appendChild(frag);
      }

      updateHeadUi();
      renderPager(view);
      return view;
    }

    function updateHeadUi() {
      headCells.forEach((cell) => {
        const key = cell.dataset.sortKey;
        if (!key) return;
        const dir = state.sortKey === key ? state.sortDir : null;
        cell.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none');
        cell.classList.toggle('sorted', !!dir);
        const arrow = cell.querySelector('.tw-sort');
        if (arrow) arrow.textContent = dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : '';
      });
    }

    function activateSort(key) {
      const col = columns.filter((c) => c.key === key)[0];
      if (!col || !col.sortable) return;
      const next = nextSort(state, key);
      state.sortKey = next.key;
      state.sortDir = next.dir;
      state.page = 1;
      render();
    }

    /* ---------- 事件 ---------- */
    function onHeadClick(ev) {
      const cell = ev.target && ev.target.closest ? ev.target.closest('[data-sort-key]') : null;
      if (!cell || !headEl.contains(cell)) return;
      if (ev.target.closest && ev.target.closest('.col-resizer')) return;
      activateSort(cell.dataset.sortKey);
    }

    function onHeadKeydown(ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
      const cell = ev.target && ev.target.closest ? ev.target.closest('[data-sort-key]') : null;
      if (!cell || !headEl.contains(cell)) return;
      ev.preventDefault();
      activateSort(cell.dataset.sortKey);
    }

    function onFilterInput() {
      if (!filterInput) return;
      if (filterTimer) clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        filterTimer = null;
        applyQuery(filterInput.value);
      }, FILTER_DEBOUNCE_MS);
    }

    function applyQuery(value) {
      const text = value === null || value === undefined ? '' : String(value);
      if (text === state.query) return;
      state.query = text;
      state.page = 1;
      render();
    }

    headEl.addEventListener('click', onHeadClick);
    headEl.addEventListener('keydown', onHeadKeydown);
    if (filterInput) filterInput.addEventListener('input', onFilterInput);
    tableEl.appendChild(pager);

    const controller = {
      /** 替换数据（保留排序 / 筛选 / 页码状态）。 */
      setRows(rows) {
        state.rows = Array.isArray(rows) ? rows.slice() : [];
        render();
        return controller.getStats();
      },
      /** 重画当前数据。 */
      refresh() { render(); },
      /** 更新空态文案（例如“加载中…”）。 */
      setEmptyText(text) {
        state.emptyText = typeof text === 'string' ? text : '暂无数据';
        if (lastView && lastView.items.length === 0) render();
      },
      /**
       * 程序化设置筛选词（立即生效，不防抖）。
       * 只有筛选词真的变化时才回到第 1 页：切 Tab 重置空关键字不应丢页码。
       */
      setQuery(text) {
        if (filterTimer) { clearTimeout(filterTimer); filterTimer = null; }
        const value = text === null || text === undefined ? '' : String(text);
        const changed = value !== state.query;
        state.query = value;
        if (filterInput) filterInput.value = value;
        if (changed) state.page = 1;
        render();
      },
      /** 供外部搜索框调用：走与内置筛选框相同的 300ms 防抖（先取消旧计时器，避免旧关键字回填）。 */
      scheduleQuery(text) {
        if (filterTimer) { clearTimeout(filterTimer); filterTimer = null; }
        const value = text === null || text === undefined ? '' : String(text);
        if (value === state.query) return;
        filterTimer = setTimeout(() => {
          filterTimer = null;
          applyQuery(value);
        }, FILTER_DEBOUNCE_MS);
      },
      setPage(page) { goTo(page); },
      setPageSize(size) {
        state.pageSize = toPositiveInt(size, DEFAULT_PAGE_SIZE);
        state.page = 1;
        render();
      },
      /** 当前状态快照（供测试与人读）。 */
      getState() {
        return {
          sortKey: state.sortKey,
          sortDir: state.sortDir,
          query: state.query,
          page: state.page,
          pageSize: state.pageSize,
          total: lastView ? lastView.total : state.rows.length,
          matched: lastView ? lastView.matched : state.rows.length,
          pages: lastView ? lastView.pages : 0,
          selected: selected.size
        };
      },
      getStats() {
        return lastView
          ? { total: lastView.total, matched: lastView.matched, page: lastView.page, pages: lastView.pages, from: lastView.from, to: lastView.to }
          : { total: 0, matched: 0, page: 1, pages: 0, from: 0, to: 0 };
      },
      /** 当前页渲染出的行对象（与大文件勾选联动用）。 */
      getVisibleRows() { return lastView ? lastView.items.slice() : []; },
      /** 当前筛选 / 排序后的全部行（“全选”的作用域，不只是本页）。 */
      getMatchedRows() { return lastView ? lastView.itemsAll.slice() : []; },
      getSelected() { return Array.from(selected); },
      isSelected(row) { return selected.has(keyOf(row)); },
      setSelected(rows, on) {
        const list = Array.isArray(rows) ? rows : [rows];
        list.forEach((row) => { if (on) selected.add(keyOf(row)); else selected.delete(keyOf(row)); });
        syncSelectionUi();
        if (options.onSelectionChange) {
          try { options.onSelectionChange(Array.from(selected)); } catch (e) { /* 忽略 */ }
        }
      },
      /** 全选 / 全不选：作用范围是“当前筛选后的全部行”，不只是本页。 */
      selectAll(on) {
        const all = lastView ? lastView.itemsAll : [];
        all.forEach((row) => {
          if (on && selectableOf(row) === false) return;
          if (on) selected.add(keyOf(row));
          else selected.delete(keyOf(row));
        });
        syncSelectionUi();
        if (options.onSelectionChange) {
          try { options.onSelectionChange(Array.from(selected)); } catch (e) { /* 忽略 */ }
        }
        return selected.size;
      },
      clearSelection() {
        selected.clear();
        syncSelectionUi();
        if (options.onSelectionChange) {
          try { options.onSelectionChange(Array.from(selected)); } catch (e) { /* 忽略 */ }
        }
      },
      /** 卸载：移除监听、还原表头、清掉自己创建的节点。 */
      destroy() {
        destroyed = true;
        if (filterTimer) { clearTimeout(filterTimer); filterTimer = null; }
        headEl.removeEventListener('click', onHeadClick);
        headEl.removeEventListener('keydown', onHeadKeydown);
        if (filterInput) filterInput.removeEventListener('input', onFilterInput);
        bodyEl.textContent = '';
        if (toolbar && toolbar.parentNode) toolbar.parentNode.removeChild(toolbar);
        if (pager.parentNode) pager.parentNode.removeChild(pager);
        if (head) restoreHead();
        else headEl.remove();
        if (tableEl.__twController === controller) delete tableEl.__twController;
        selected.clear();
      },
      /** 组件内部元素，便于调用方对齐样式（如大文件表头）。 */
      elements: { head: headEl, body: bodyEl, pager, toolbar }
    };

    /** 还原复用的表头节点（去掉 tw-* / data-sort-key / aria-sort / 额外属性）。 */
    function restoreHead() {
      Array.from(headEl.children).forEach((cell) => {
        cell.classList.remove('tw-cell', 'tw-sortable', 'sorted');
        delete cell.dataset.sortKey;
        cell.removeAttribute('aria-sort');
        cell.removeAttribute('tabindex');
        cell.removeAttribute('title');
        cell.removeAttribute('role');
        cell.removeAttribute('data-sort-key');
      });
      headEl.removeAttribute('role');
    }

    tableEl.__twController = controller;
    render();
    return controller;
  }

  return {
    DEFAULT_PAGE_SIZE,
    PAGE_SIZE_CHOICES,
    FILTER_DEBOUNCE_MS,
    isBlank,
    nextSort,
    sortRows,
    filterRows,
    paginate,
    pageSizeOptions,
    computeView,
    normalizeOptions,
    mount
  };
});
