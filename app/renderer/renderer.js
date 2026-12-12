'use strict';

const $ = (id) => document.getElementById(id);
const CIRC = 578;

const ICONS = {
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4.5 4.5L19 7"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M12 7v6"/><path d="M12 17h.01"/></svg>',
  err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg>'
};

const state = {
  view: 'network',
  net: null,
  netBusy: false,
  fixing: false,
  clean: null,
  cleanBusy: false,
  cleanRunning: false,
  settings: { autoScan: true, showAdvanced: true, confirmClean: true, closeToTray: true }
};

/* ---------------- 通用 ---------------- */
function toast(msg, type = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show ' + type;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = 'toast ' + type; }, 4200);
}

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? Math.round(v) : v.toFixed(v >= 10 ? 0 : 1)) + ' ' + units[i];
}

/**
 * 通用表单弹层（替代 window.prompt 的多字段输入）。
 *
 *   const values = await openForm({
 *     title: '新建共享',
 *     submitText: '创建',
 *     fields: [{ key: 'name', label: '共享名', type: 'text', required: true, placeholder: '...' }],
 *     validate(values) { return values.a === values.b ? '' : '两次输入不一致'; },
 *     async onSubmit(values) { return { ok: false, error: '后端拒绝' }; }
 *   });
 *
 * 行为：Esc 关闭、Enter 提交、焦点落在第一项；校验失败与 onSubmit 返回 {ok:false,error}
 * 都显示在弹层内；取消时 resolve(null)，成功后 resolve(values)。
 */
function openForm(opts) {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const fields = (Array.isArray(cfg.fields) ? cfg.fields : []).filter(f => f && f.key);
  return new Promise((resolve) => {
    let done = false;
    let busy = false;
    const prevFocus = document.activeElement;
    const controls = new Map();

    const mask = document.createElement('div');
    mask.className = 'modal-mask';

    const box = document.createElement('div');
    box.className = 'modal-box form-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', cfg.title || '输入');

    const head = document.createElement('div');
    head.className = 'modal-head';
    const title = document.createElement('div');
    title.className = 'modal-title';
    title.textContent = cfg.title || '请输入';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.addEventListener('click', () => finish(null));
    head.append(title, closeBtn);

    const form = document.createElement('form');
    form.className = 'modal-form';
    form.setAttribute('novalidate', 'novalidate');

    fields.forEach((f) => {
      const id = 'form-' + String(f.key).replace(/[^\w-]/g, '') + '-' + Math.random().toString(36).slice(2, 7);
      const row = document.createElement('div');
      row.className = 'form-row';

      let control;
      if (f.type === 'checkbox') {
        row.classList.add('form-row-check');
        const wrap = document.createElement('label');
        wrap.className = 'form-check';
        control = document.createElement('input');
        control.type = 'checkbox';
        control.id = id;
        control.checked = !!f.value;
        const text = document.createElement('span');
        text.textContent = f.label || f.key;
        wrap.append(control, text);
        row.appendChild(wrap);
      } else {
        const label = document.createElement('label');
        label.className = 'form-label';
        label.htmlFor = id;
        label.textContent = f.label || f.key;
        if (f.required) {
          const req = document.createElement('span');
          req.className = 'form-req';
          req.textContent = '*';
          req.title = '必填';
          label.appendChild(req);
        }
        row.appendChild(label);

        if (f.type === 'select') {
          control = document.createElement('select');
          control.className = 'form-control';
          (f.options || []).forEach((opt) => {
            const o = document.createElement('option');
            if (opt && typeof opt === 'object') {
              o.value = String(opt.value);
              o.textContent = String(opt.label === undefined ? opt.value : opt.label);
            } else {
              o.value = String(opt);
              o.textContent = String(opt);
            }
            control.appendChild(o);
          });
          if (f.value !== undefined) control.value = String(f.value);
        } else if (f.type === 'textarea') {
          control = document.createElement('textarea');
          control.className = 'form-control';
          control.rows = 3;
          if (f.value !== undefined) control.value = String(f.value);
        } else {
          control = document.createElement('input');
          control.type = f.type === 'password' ? 'password' : (f.type === 'number' ? 'number' : 'text');
          control.className = 'form-control';
          control.autocomplete = f.type === 'password' ? 'new-password' : 'off';
          if (f.placeholder) control.placeholder = String(f.placeholder);
          if (f.value !== undefined) control.value = String(f.value);
        }
        control.id = id;
        if (f.placeholder && control.tagName === 'SELECT') control.title = String(f.placeholder);
        row.appendChild(control);
      }

      if (f.hint) {
        const hint = document.createElement('div');
        hint.className = 'form-hint';
        hint.textContent = String(f.hint);
        row.appendChild(hint);
      }

      controls.set(f.key, control);
      form.appendChild(row);
    });

    const errorEl = document.createElement('div');
    errorEl.className = 'form-error';
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;

    const foot = document.createElement('div');
    foot.className = 'modal-foot';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn ghost small';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => finish(null));
    const okBtn = document.createElement('button');
    okBtn.type = 'submit';
    okBtn.className = 'btn small';
    okBtn.textContent = cfg.submitText || '确定';
    foot.append(cancelBtn, okBtn);

    form.append(errorEl, foot);
    box.append(head, form);
    mask.appendChild(box);
    document.body.appendChild(mask);

    function setError(text) {
      errorEl.textContent = text || '';
      errorEl.hidden = !text;
    }

    function collect() {
      const values = {};
      fields.forEach((f) => {
        const ctrl = controls.get(f.key);
        if (!ctrl) return;
        if (f.type === 'checkbox') values[f.key] = !!ctrl.checked;
        else if (f.type === 'number') values[f.key] = ctrl.value.trim() === '' ? '' : Number(ctrl.value);
        else values[f.key] = ctrl.value;
      });
      return values;
    }

    function validate(values) {
      for (const f of fields) {
        if (!f.required) continue;
        const v = values[f.key];
        if (f.type === 'checkbox' ? !v : String(v === undefined || v === null ? '' : v).trim() === '') {
          return { text: (f.label || f.key) + ' 不能为空', key: f.key };
        }
      }
      if (typeof cfg.validate === 'function') {
        const out = cfg.validate(values);
        if (out && typeof out === 'object') return { text: out.error || '输入有误', key: out.key };
        if (typeof out === 'string' && out.trim()) return { text: out };
      }
      return null;
    }

    async function submit() {
      if (done || busy) return;
      const values = collect();
      const bad = validate(values);
      if (bad) {
        setError(bad.text);
        const ctrl = bad.key ? controls.get(bad.key) : null;
        if (ctrl && ctrl.focus) { try { ctrl.focus(); } catch (e) {} }
        return;
      }
      setError('');
      busy = true;
      okBtn.disabled = true;
      cancelBtn.disabled = true;
      const label = okBtn.textContent;
      okBtn.textContent = '提交中…';
      let res = { ok: true };
      try {
        if (typeof cfg.onSubmit === 'function') res = await cfg.onSubmit(values);
      } catch (e) {
        res = { ok: false, error: (e && e.message) || '提交失败' };
      }
      if (done) return;
      busy = false;
      okBtn.disabled = false;
      cancelBtn.disabled = false;
      okBtn.textContent = label;
      if (res && res.ok === false) {
        setError(res.error || '提交失败');
        return;
      }
      finish(values);
    }

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submit();
    });

    function onKey(e) {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        finish(null);
        return;
      }
      if (e.key !== 'Enter' || e.isComposing) return;
      const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';
      if (tag === 'TEXTAREA' || tag === 'BUTTON') return;
      e.preventDefault();
      submit();
    }
    document.addEventListener('keydown', onKey, true);

    function finish(value) {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      if (mask.parentNode) mask.parentNode.removeChild(mask);
      try { if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus(); } catch (e) {}
      resolve(value);
    }

    mask.addEventListener('mousedown', (e) => { if (e.target === mask) finish(null); });

    const first = fields.length ? controls.get(fields[0].key) : null;
    if (first && typeof first.focus === 'function') {
      setTimeout(() => {
        if (done) return;
        try { first.focus(); if (first.select && first.type !== 'checkbox') first.select(); } catch (e) {}
      }, 0);
    }
  });
}

async function consentGate(name) {
  if (name !== 'cap' && name !== 'crypt') return true;
  try {
    const st = await window.api.consentStatus();
    if (st && st.accepted) return true;
    const ok = window.confirm(st.text + '\n\n点击“确定”表示你已阅读并同意仅用于自有或已获书面授权的系统。');
    if (!ok) return false;
    await window.api.consentAccept();
    return true;
  } catch (e) { return true; }
}

function switchView(name) {
  state.view = name;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  const titles = { network: '网络修复', nm: '网络管理', clean: '垃圾清理', big: '大文件', bsod: '蓝屏修复', audit: '安全检查', sys: '系统', share: '共享', users: '用户', cred: '凭据', snapshot: '快照', startup: '启动项', power: '电源与唤醒', quickaccess: '快速访问', cap: '抓包', crypt: '加解密', settings: '设置' };
  $('pageTitle').textContent = titles[name] || '';

  if (name === 'clean' && !state.clean && !state.cleanBusy) loadClean();
  if (name === 'settings') { renderSettings(); loadCoreVersion(); loadSec(); }
  if (name === 'big') initBigView();
  if (name === 'nm') initNmView();
  if (name === 'bsod') loadBsod();
  if (name === 'audit') loadAudit();
  if (name === 'sys') initSysView();
  if (name === 'share') initShareView();
  if (name === 'power') loadPower();
  if (name === 'quickaccess') loadQa();
  if (name === 'users') initUsersView();
  if (name === 'cred') initCredView();
  if (name === 'snapshot') initSnapshotView();
  if (name === 'startup') initStartupView();
  if (name === 'cap') initCapView();
  if (name === 'crypt') initCryptView();
}

/* ---------------- 网络修复 ---------------- */
function refreshFixButton() {
  const items = (state.net && state.net.items) || [];
  const fixable = items.filter(i => i.fixable);
  $('btnFixAll').disabled = fixable.length === 0 || state.netBusy || state.fixing;
}

function setNetBusy(v, hintText) {
  state.netBusy = v;
  document.body.classList.toggle('busy', v && state.view === 'network');
  $('btnRescan').disabled = v;
  if (v) $('hint').lastChild.textContent = hintText || ' 正在检测，请稍候…';
  refreshFixButton();
}

function animateScore(target) {
  const el = $('score');
  const t0 = performance.now();
  const dur = 900;
  function step(now) {
    const p = Math.min(1, (now - t0) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(target * eased);
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function renderNet(data) {
  state.net = data;

  if (data.error) {
    $('verdict').textContent = '检测失败';
    $('verdict').className = 'verdict err';
    $('verdictSub').textContent = data.detail || '无法调用本地检测程序';
    toast('检测失败：' + (data.detail || data.error), 'err');
    return;
  }

  const score = data.score || 0;
  const ring = $('ring');
  ring.style.strokeDashoffset = String(CIRC - (CIRC * score) / 100);
  ring.style.stroke = score >= 90 ? '#34d399' : score >= 70 ? '#fbbf24' : '#f87171';
  animateScore(score);

  const items = data.items || [];
  const errs = items.filter(i => i.status === 'err').length;
  const warns = items.filter(i => i.status === 'warn').length;
  const problems = errs + warns;

  const v = $('verdict');
  if (problems === 0) {
    v.textContent = '网络状态良好';
    v.className = 'verdict ok';
    $('verdictSub').textContent = '各项检查全部通过，无需修复';
  } else if (errs > 0) {
    v.textContent = `发现 ${problems} 项问题`;
    v.className = 'verdict err';
    $('verdictSub').textContent = `其中 ${errs} 项严重、${warns} 项需关注，建议立即修复`;
  } else {
    v.textContent = `发现 ${problems} 项需关注`;
    v.className = 'verdict warn';
    $('verdictSub').textContent = '可以一键修复，或逐项处理';
  }

  const pill = $('adminPill');
  if (data.elevated) { pill.textContent = '管理员权限'; pill.className = 'pill good'; }
  else { pill.textContent = '普通权限'; pill.className = 'pill bad'; }

  $('listCount').textContent = `${data.okCount || 0} / ${data.total || 0} 通过`;

  const list = $('list');
  list.innerHTML = '';
  items.forEach((it, idx) => {
    const el = document.createElement('div');
    el.className = `item ${it.status}`;
    el.style.animationDelay = `${idx * 45}ms`;

    const dot = document.createElement('div');
    dot.className = 'dot';
    dot.innerHTML = ICONS[it.status] || ICONS.warn;

    const body = document.createElement('div');
    body.className = 'body';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = it.name;
    const detail = document.createElement('div');
    detail.className = 'detail';
    detail.textContent = it.detail || '';
    detail.title = it.detail || '';
    body.append(name, detail);

    el.append(dot, body);

    if (it.fixable) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.textContent = it.fixLabel || '修复';
      chip.addEventListener('click', () => fixOne(it, chip));
      el.append(chip);
    }
    list.append(el);
  });

  const fixable = items.filter(i => i.fixable);
  refreshFixButton();
  $('hint').lastChild.textContent = fixable.length
    ? ` 有 ${fixable.length} 项可自动修复，需管理员权限（弹出一次 UAC）`
    : ' 修复需要管理员权限，会弹出一次 UAC 确认';
}

async function scanNet() {
  setNetBusy(true, ' 正在检测，请稍候…');
  try {
    const data = await window.api.scan();
    renderNet(data);
  } catch (e) {
    toast('检测异常：' + e.message, 'err');
  } finally {
    setNetBusy(false);
  }
}

function explainError(res) {
  // 主进程统一包装会补 userMessage（中文 + 处理建议），优先用它
  if (res && res.userMessage) return String(res.userMessage);
  if (res && res.error === 'UAC_CANCELLED') return '已取消管理员授权，本次未做任何修改';
  if (res && res.error === 'ELEVATED_FAILED') return '提权执行失败：' + (res.detail || '');
  if (res && res.error === 'BACKEND_FAILED') return '调用本地程序失败：' + (res.detail || '');
  if (res && res.error === 'NEED_ADMIN') return '此操作需要管理员权限';
  return '操作失败';
}

async function fixOne(item, chip) {
  if (state.fixing || state.netBusy) return;
  state.fixing = true;
  chip.disabled = true;
  chip.textContent = '修复中…';
  try {
    const res = await window.api.fix(item.id);
    if (res.error) {
      toast(explainError(res), 'err');
      chip.disabled = false;
      chip.textContent = item.fixLabel || '修复';
    } else if (res.fix) {
      if (res.fix.ok) {
        toast('已修复：' + res.fix.message, 'ok');
        chip.textContent = '已修复';
        chip.classList.add('done');
        renderNet(res);
      } else {
        toast('修复未成功：' + res.fix.message, 'err');
        chip.disabled = false;
        chip.textContent = item.fixLabel || '修复';
      }
    }
  } catch (e) {
    toast('修复异常：' + e.message, 'err');
  } finally {
    state.fixing = false;
    refreshFixButton();
  }
}

async function fixAll() {
  if (state.fixing || state.netBusy || !state.net) return;
  const fixable = (state.net.items || []).filter(i => i.fixable);
  if (!fixable.length) return;

  state.fixing = true;
  refreshFixButton();
  $('btnRescan').disabled = true;
  document.body.classList.add('busy');
  $('verdict').textContent = '正在修复…';
  $('verdict').className = 'verdict warn';

  try {
    const res = await window.api.fixAll();
    if (res.error) {
      toast(explainError(res), 'err');
    } else if (res.fix) {
      toast(res.fix.ok ? '修复完成：' + res.fix.message : '部分修复失败：' + res.fix.message,
            res.fix.ok ? 'ok' : 'err');
      renderNet(res);
    }
  } catch (e) {
    toast('修复异常：' + e.message, 'err');
  } finally {
    state.fixing = false;
    document.body.classList.remove('busy');
    $('btnRescan').disabled = false;
    refreshFixButton();
  }
}

/* ---------------- 垃圾清理 ---------------- */
function renderCleanLoading() {
  $('cleanTotalSize').textContent = '扫描中…';
  $('cleanMeta').textContent = '正在统计可清理的项目，请稍候';
  $('cleanList').innerHTML = '<div class="empty-tip">正在扫描，首次扫描约需 5-10 秒…</div>';
  $('btnClean').disabled = true;
  $('chkAll').checked = true;
}

function visibleCleanItems() {
  const items = (state.clean && state.clean.items) || [];
  return state.settings.showAdvanced ? items : items.filter(i => i.safety !== 'careful');
}

/** 顶部汇总里的「其中谨慎 N 项」：优先用后端 hintCounts，缺失时按列表 hints / safety 统计。 */
function cleanCarefulCount(items) {
  const hinted = items.filter(i => i && i.hints && typeof i.hints === 'object');
  const hc = state.clean && state.clean.hintCounts;
  // hintCounts 覆盖全部扫描项；只有列表没被人为隐藏谨慎项时才直接采信
  if (state.settings.showAdvanced && hc && Number.isFinite(Number(hc.careful))) {
    return Number(hc.careful);
  }
  if (hinted.length) return hinted.filter(i => i.hints.level === 'careful').length;
  return items.filter(i => i && i.safety === 'careful').length;
}

function cleanSummaryText(items, unknownTip) {
  const careful = cleanCarefulCount(items);
  return `共 ${items.length} 项可清理${unknownTip ? `（${unknownTip}）` : ''}`
    + (careful ? ` · 其中谨慎 ${careful} 项` : '')
    + ' · 勾选后点击「立即清理」';
}

function renderClean() {
  const items = visibleCleanItems();
  renderCleanTotals();   // 顶部"可释放空间"统一口径：排除事件日志等清空不释放磁盘的项
  const unknownCount = items.filter(i => i.unknown).length;
  void unknownCount;

  const list = $('cleanList');
  list.innerHTML = '';

  if (!items.length) {
    list.innerHTML = '<div class="empty-tip">暂时没有可清理的内容</div>';
    updateCleanFooter();
    return;
  }

  let idx = 0;
  items.forEach(it => {
    const el = document.createElement('label');
    el.className = 'clean-item picked';
    el.style.animationDelay = `${idx++ * 35}ms`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    // 谨慎项默认不勾选
    cb.checked = false;   // 清理是永久删除：默认一个都不勾，必须用户主动选
    cb.addEventListener('change', updateCleanFooter);

    const hints = it.hints && typeof it.hints === 'object' ? it.hints : null;

    const mid = document.createElement('div');
    const nm = document.createElement('div');
    nm.className = 'ci-name';
    nm.textContent = it.name;
    if (hints && hints.levelText) {
      // 档位徽章：可清理 = 绿、谨慎 = 橙
      const badge = document.createElement('span');
      badge.className = 'clean-badge ' + (hints.level === 'careful' ? 'tone-warn' : 'tone-ok');
      badge.textContent = hints.levelText;
      nm.append(badge);
    } else if (it.safety === 'careful') {
      // 老数据没有 hints：保持原来的「谨慎」标签
      const tag = document.createElement('span');
      tag.className = 'tag-careful';
      tag.textContent = '谨慎';
      nm.append(tag);
    }
    const note = document.createElement('div');
    note.className = 'ci-note clean-consequence';
    // 有 hints 时说明行改成「删了会怎样」，原始 note 移到整行 title
    note.textContent = hints && hints.consequence
      ? `删了会怎样：${hints.consequence}`
      : (it.note || '');
    mid.append(nm, note);

    // 原始说明 + 建议动作放 title（hover 可见，不占行高）
    const tips = [];
    if (it.note) tips.push(it.note);
    if (hints && hints.suggestion) tips.push('建议：' + hints.suggestion);
    if (tips.length) el.title = tips.join('\n');

    const size = document.createElement('div');
    size.className = 'ci-size';
    if (it.unknown) {
      const btn = document.createElement('button');
      btn.className = 'chip';
      btn.textContent = it.id === 'winsxs' ? '估算（约2分钟）' : '估算';
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        estimateItem(it, btn, size);
      });
      size.appendChild(btn);
    } else {
      size.textContent = fmtSize(it.bytes);
    }

    el.append(cb, mid, size);
    el.dataset.id = it.id;
    el.dataset.name = it.name == null ? '' : String(it.name);
    el.dataset.bytes = String(it.bytes || 0);
    el.dataset.unknown = it.unknown ? '1' : '0';
    el.dataset.safety = it.safety;
    list.append(el);
  });

  updateCleanFooter();
  maybeAutoEstimate();
}

/* ---------------- 大小估算 ---------------- */
let autoEstimated = false;

async function estimateItem(it, btn, wrap) {
  if (btn.disabled) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '估算中…';
  if (it.id === 'winsxs') {
    toast('正在分析组件存储，约需 1–2 分钟，请保持程序运行');
  }
  try {
    const r = await window.api.estimate(it.id);
    if (r && r.ok) {
      it.bytes = r.bytes;
      it.unknown = false;
      const target = (state.clean.items || []).find(x => x.id === it.id);
      if (target) { target.bytes = r.bytes; target.unknown = false; }
      wrap.textContent = fmtSize(r.bytes);
      toast(r.detail || '估算完成', 'ok');
      renderCleanTotals();
    } else {
      btn.disabled = false;
      btn.textContent = old;
      toast((r && r.detail) || '估算失败', 'err');
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = old;
    toast('估算失败：' + e.message, 'err');
  }
}

async function maybeAutoEstimate() {
  if (autoEstimated) return;
  autoEstimated = true;
  const items = (state.clean && state.clean.items) || [];
  const rp = items.find(i => i.id === 'restorepoints' && i.unknown);
  if (!rp) return;
  try {
    const r = await window.api.estimate('restorepoints');
    if (r && r.ok) {
      rp.bytes = r.bytes;
      rp.unknown = false;
      renderClean();
    }
  } catch (e) { /* 静默 */ }
}

function renderCleanTotals() {
  const items = visibleCleanItems();
  // 事件日志是预分配的 .evtx：清空内容基本不释放磁盘，不能算进"可释放空间"，
  // 否则用户会看到"13 GB 可释放"，清完再扫还是 13 GB。
  const NOT_RECLAIMABLE = ['eventlogs'];
  const reclaim = items.filter(i => NOT_RECLAIMABLE.indexOf(i.id) < 0);
  const held = items.filter(i => NOT_RECLAIMABLE.indexOf(i.id) >= 0);
  const total = reclaim.reduce((s, i) => s + (i.bytes || 0), 0);
  const heldBytes = held.reduce((s, i) => s + (i.bytes || 0), 0);
  const unknownCount = items.filter(i => i.unknown).length;
  $('cleanTotalSize').textContent = fmtSize(total);
  const parts = [];
  if (unknownCount) parts.push(`其中 ${unknownCount} 项待估算`);
  if (heldBytes > 0) parts.push(`另有 ${fmtSize(heldBytes)} 为事件日志（清空不释放磁盘）`);
  $('cleanMeta').textContent = items.length
    ? cleanSummaryText(items, parts.join(' · '))
    : '未发现可清理的项目，磁盘很干净';
  updateCleanFooter();
}

function selectedCleanItems() {
  return Array.from(document.querySelectorAll('#cleanList .clean-item'))
    .filter(el => el.querySelector('input[type="checkbox"]').checked)
    .map(el => ({ id: el.dataset.id, bytes: Number(el.dataset.bytes) }));
}

/** 确认框里的项目名：优先用 dataset.name，避免把名称行里的档位徽章带进文案。 */
function cleanItemLabel(id, fallback) {
  const el = document.querySelector(`#cleanList .clean-item[data-id="${id}"]`);
  if (!el) return fallback;
  return el.dataset.name || el.querySelector('.ci-name').textContent.replace('谨慎', '');
}

/** 按 id 取清理项的安全提示（供确认框补充“删了会怎样”）。 */
function cleanItemHints(id) {
  const items = (state.clean && state.clean.items) || [];
  const it = items.find(x => x && x.id === id);
  return it && it.hints && typeof it.hints === 'object' ? it.hints : null;
}

function updateCleanFooter() {
  const sel = selectedCleanItems();
  const bytes = sel.reduce((s, x) => s + x.bytes, 0);
  $('cleanSelected').textContent = sel.length ? `已选 ${sel.length} 项 · ${fmtSize(bytes)}` : '未选择项目';
  $('btnClean').disabled = sel.length === 0 || state.cleanBusy;

  const boxes = Array.from(document.querySelectorAll('#cleanList input[type="checkbox"]'));
  const all = boxes.length > 0 && boxes.every(b => b.checked);
  const none = boxes.every(b => !b.checked);
  $('chkAll').checked = all;
  $('chkAll').indeterminate = !all && !none;

  document.querySelectorAll('#cleanList .clean-item').forEach(el => {
    el.classList.toggle('picked', el.querySelector('input').checked);
  });
}

function showCleanProgress(text, indeterminate) {
  const box = $('cleanProgress');
  box.hidden = false;
  box.classList.toggle('indeterminate', !!indeterminate);
  $('cleanBar').style.width = indeterminate ? '' : '0%';
  $('cleanProgressText').textContent = text;
}

function updateCleanProgress(p) {
  const box = $('cleanProgress');
  if (box.hidden) return;
  if (box.classList.contains('indeterminate')) box.classList.remove('indeterminate');
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  $('cleanBar').style.width = pct + '%';
  // 同一根进度条既用于扫描也用于清理，文案跟着当前动作走
  const verb = state.cleanBusy && state.cleanRunning ? '正在清理' : '正在扫描';
  $('cleanProgressText').textContent = `${verb} ${pct}% · ${p.label}`;
}

function hideCleanProgress() {
  $('cleanProgress').hidden = true;
  $('cleanProgress').classList.remove('indeterminate');
}

async function loadClean() {
  state.cleanBusy = true;
  showCleanProgress('正在扫描磁盘…', true);
  renderCleanLoading();
  $('btnCleanRescan').disabled = true;
  try {
    const res = await window.api.cleanScan();
    if (res && res.cancelled) {
      $('cleanMeta').textContent = '已取消扫描';
      $('cleanList').innerHTML = '<div class="empty-tip">已取消扫描，可点击「重新扫描」</div>';
      $('cleanTotalSize').textContent = '--';
      return;
    }
    if (res && res.error) {
      $('cleanMeta').textContent = '扫描失败：' + (res.detail || res.error);
      $('cleanList').innerHTML = '<div class="empty-tip">扫描失败，请重试</div>';
      $('cleanTotalSize').textContent = '--';
      return;
    }
    $('cleanBar').style.width = '100%';
    state.clean = res;
    renderClean();
  } catch (e) {
    toast('扫描异常：' + e.message, 'err');
  } finally {
    state.cleanBusy = false;
    $('btnCleanRescan').disabled = false;
    setTimeout(hideCleanProgress, 260);
    updateCleanFooter();
  }
}

async function doClean() {
  const sel = selectedCleanItems();
  if (!sel.length || state.cleanBusy) return;

  // 首次使用确权（合规要求）：只弹一次，之后写 consent.json
  if (!(await consentGate('清理磁盘垃圾'))) return;

  // 会改动系统状态的项，无论总开关如何都要确认一次
  const RISKY = ['winsxs', 'drivers', 'restorepoints', 'windows-old', 'hiberfil', 'user-profiles'];
  const risky = sel.filter(s => RISKY.includes(s.id));
  if (risky.length) {
    // 文案补充「删了会怎样」；确认流程本身不变
    const names = risky.map(s => {
      const label = cleanItemLabel(s.id, s.id);
      const hints = cleanItemHints(s.id);
      return hints && hints.consequence
        ? `${label}\n   删了会怎样：${hints.consequence}`
        : label;
    });
    const okRisk = window.confirm(
      `以下项目会修改或关闭系统功能，执行后无法自动恢复：\n\n· ${names.join('\n· ')}\n\n确定继续？`
    );
    if (!okRisk) return;
  }

  if (state.settings.confirmClean) {
    const names = sel.map(s => cleanItemLabel(s.id, s.id));
    const ok = window.confirm(`即将清理以下项目，此操作不可撤销：\n\n· ${names.join('\n· ')}\n\n确定继续？`);
    if (!ok) return;
  }

  state.cleanBusy = true;
  state.cleanRunning = true;
  $('btnClean').disabled = true;
  $('btnClean').textContent = '清理中…';
  $('cleanMeta').textContent = '正在清理，请稍候…';
  showCleanProgress('正在清理所选项目…', true);

  try {
    const res = await window.api.clean(sel.map(s => s.id));
    if (res && res.cancelled) {
      toast('已取消清理', 'err');
    } else if (res.error) {
      // 超时/部分失败时也要刷新：已完成的项其实已经生效，旧数字会让人以为"没清掉"
      if (res.error === 'BACKEND_TIMEOUT') {
        toast('清理超时（超过 30 分钟）：已完成的项已生效，请重新扫描确认剩余项', 'err');
      } else {
        toast(explainError(res), 'err');
      }
      await loadClean();
    } else {
      const freed = res.freedBytes || 0;
      const diskFreed = Number(res.diskFreedBytes);
      // 文件大小之和 ≠ 磁盘可用空间变化：临时文件常被进程占用（句柄关闭后才回收），
      // 同期别的程序也可能在写盘。两个数字都告诉用户，避免"清理了但 C 盘没变"的误解。
      if (Number.isFinite(diskFreed) && freed > 0 && diskFreed === 0) {
        toast(`文件已清理 ${fmtSize(freed)}，但 C 盘可用空间暂时没有增加：`
          + '这些文件可能仍被运行中的程序占用（退出后才会释放），或同期有其它程序写入 C 盘', 'err');
      } else if (Number.isFinite(diskFreed) && diskFreed > 0 && freed > diskFreed + 300 * 1024 * 1024) {
        toast(`清理完成：文件 ${fmtSize(freed)}，C 盘可用 +${fmtSize(diskFreed)}。`
          + '差额通常是被占用的临时文件（相关程序退出后自动释放），或其它程序同期写入了 C 盘', 'ok');
      } else if (Number.isFinite(diskFreed) && diskFreed > 0) {
        toast(`清理完成：文件 ${fmtSize(freed)} · C 盘可用 +${fmtSize(diskFreed)}`, 'ok');
      } else {
        toast(`清理完成，释放 ${fmtSize(freed)}`, 'ok');
      }
      await loadClean();
    }
  } catch (e) {
    toast('清理异常：' + e.message, 'err');
  } finally {
    state.cleanBusy = false;
    state.cleanRunning = false;
    $('btnClean').textContent = '立即清理';
    hideCleanProgress();
    updateCleanFooter();
  }
}

/* ---------------- 设置 ---------------- */
/**
 * 开机自启自检：把「有没有写进启动项 / 程序还在不在 / 是否被系统禁用 / 托盘是否在跑」
 * 用人话显示出来。以前只有一个开关，用户根本没法判断为什么没生效。
 */
async function loadAutostartState() {
  const el = $('autostartState');
  const fix = $('btnAutostartFix');
  if (!el) return;
  if (!window.api || typeof window.api.autostartStatus !== 'function') {
    el.textContent = '';
    if (fix) fix.style.display = 'none';
    return;
  }
  try {
    const s = await window.api.autostartStatus();
    const parts = [];
    parts.push(s.enabled ? '启动项已写入' : '启动项未写入');
    if (!s.targetExists) parts.push('程序路径不存在');
    if (s.approved === 'disabled') parts.push('被系统「启动应用」开关禁用');
    parts.push(s.trayRunning ? '托盘正在运行' : '托盘未运行（下次登录生效）');
    el.textContent = parts.join(' · ');
    el.style.color = s.hint ? '#b26a00' : 'var(--text-faint)';
    if (fix) fix.style.display = s.hint ? '' : 'none';
    if (fix && s.hint) fix.title = s.hint;
  } catch (e) {
    el.textContent = '';
    if (fix) fix.style.display = 'none';
  }
}

function renderSettings() {
  $('setAutoScan').checked = !!state.settings.autoScan;
  $('setShowAdvanced').checked = !!state.settings.showAdvanced;
  $('setConfirmClean').checked = !!state.settings.confirmClean;
  loadAutostartState();
  $('setCloseToTray').checked = state.settings.closeToTray !== false;
}

async function loadSettings() {
  try {
    // 并行取设置，避免串行等待拖慢启动
    const [s, au, auo] = await Promise.all([window.api.getSettings(), window.api.getAutostart(), window.api.getAutostartOpen()]);
    if (s) state.settings = Object.assign(state.settings, s);
    $('setAutostart').checked = !!au;
  if ($('setUpdateAuto')) $('setUpdateAuto').checked = (s.updateAutoCheck !== false);
  if ($('setAutostartOpen')) $('setAutostartOpen').checked = !!auo;
    try { $('setClassicMenu').checked = !!(await window.api.getClassicMenu()); } catch (e) {}
    loadLdState();
  } catch (e) { /* ignore */ }
  renderSettings();
}

let secLoaded = false;

async function loadSec(force) {
  const box = $('secBody');
  if (!box) return;
  if (secLoaded && !force) return;
  box.innerHTML = '<div class="empty-tip">正在读取防护状态…</div>';
  try {
    const d = await window.api.secScan();
    renderSec(d);
    secLoaded = true;
  } catch (e) {
    box.innerHTML = '<div class="empty-tip">读取失败</div>';
  }
}

function renderSec(d) {
  const box = $('secBody');
  if (!d || d.error) { box.innerHTML = '<div class="empty-tip">读取失败</div>'; return; }

  const dlp = d.dlp || {};
  const def = d.defender || {};
  const dlpOn = !!dlp.driverLoaded;
  const defOn = !!def.realtime;
  const svc = (dlp.services || []).map(s => s.state === 'Running' ? '运行中' : s.state).join(' / ') || '未安装';
  const mb = Math.round((dlp.memoryBytes || 0) / 1048576);

  let html = '<div class="sec-cards">';

  html += '<div class="sec-card">';
  html += '<div class="sec-card-title"><span class="sec-dot ' + (dlpOn ? 'on' : 'off') + '"></span>绿盾 DLP</div>';
  html += '<div class="sec-line"><span>服务</span><b>' + svc + '</b></div>';
  html += '<div class="sec-line"><span>用户进程</span><b>' + (dlp.processes || 0) + ' 个 · ' + mb + ' MB</b></div>';
  html += '<div class="sec-line"><span>加密驱动</span><b>' + (dlpOn ? '已加载 · ' + (dlp.driverVolumes || 0) + ' 个卷' : '未加载') + '</b></div>';
  html += '<div class="sec-note">该驱动负责密文的透明加解密，是所有文件 I/O 的必经之路。开关在下方「系统防护」中；停用后加密文档会立即无法打开，请先保存工作。</div>';
  html += '</div>';

  html += '<div class="sec-card">';
  html += '<div class="sec-card-title"><span class="sec-dot ' + (defOn ? 'on' : 'off') + '"></span>Windows Defender</div>';
  html += '<div class="sec-line"><span>服务</span><b>' + (def.service || '未知') + '</b></div>';
  html += '<div class="sec-line"><span>实时保护</span><b>' + (defOn ? '已开启' : '已关闭') + '</b></div>';
  html += '<div class="sec-line"><span>文件过滤</span><b>' + (def.filterLoaded ? '已加载' : '未加载') + '</b></div>';
  html += '<div class="sec-line"><span>病毒库</span><b>' + (def.signature || '未知') + '</b></div>';
  html += '<div class="sec-note">卸载 360 后由它接管实时防护，替换了原先的 4 层 360 过滤驱动。</div>';
  html += '</div>';

  html += '</div>';

  const fs = d.filters || [];
  if (fs.length) {
    html += '<div class="fs-list"><div class="fs-title">过滤驱动栈</div>';
    fs.forEach(f => {
      const cls = f.running ? 'on' : 'off';
      html += '<div class="fs-row">'
        + '<span class="fs-name"><span class="sec-dot ' + cls + '"></span>' + f.name + '</span>'
        + '<span class="fs-vendor">' + f.vendor + '</span>'
        + '<span class="fs-note">' + (f.note || '') + '</span>'
        + '</div>';
    });
    html += '</div>';
  }

  box.innerHTML = html;
}

let coreVersionCache = null;
async function loadCoreVersion() {
  if (coreVersionCache) { $('aboutCore').textContent = coreVersionCache; return; }
  try {
    const v = await window.api.coreVersion();
    coreVersionCache = v || '未知';
  } catch (e) {
    coreVersionCache = '未知';
  }
  $('aboutCore').textContent = coreVersionCache;

  try {
    const info = await window.api.buildInfo();
    if (info) {
      $('aboutBuild').textContent = info.built || '—';
      $('aboutBuildId').textContent = info.buildId || '—';
      if (info.version) $('aboutVer').textContent = info.version;
    }
  } catch (e) { /* 忽略 */ }
}

async function saveSetting(key, value) {
  state.settings[key] = value;
  try {
    await window.api.setSettings(state.settings);
    return true;
  } catch (e) {
    toast('保存设置失败：' + e.message, 'err');
    return false;
  }
}

/* ---------------- 操作审计查看器（设置页动态入口 + 弹层） ---------------- */
const AUDIT_TARGET_MAX = 60;
const AUDIT_REASON_TEXT = {
  'prev-mismatch': '前后记录对不上（中间可能被删改）',
  'sig-mismatch': '签名不匹配（内容被改动）',
  'bad-json': '这一行不是合法 JSON',
  'bad-line': '这一行缺少必要字段'
};

/** 设置页动态插入「操作审计」按钮（不改 index.html）。 */
function ensureAuditButton() {
  if (document.getElementById('btnAuditLog')) return;
  const anchor = document.getElementById('btnTasks');
  const row = anchor && anchor.parentNode;
  if (!row) return;
  const btn = document.createElement('button');
  btn.id = 'btnAuditLog';
  btn.className = 'btn ghost small';
  btn.textContent = '操作审计';
  btn.title = '查看最近 200 条操作审计，并校验审计日志链完整性';
  btn.addEventListener('click', () => {
    openAuditViewer().catch((e) => toast('打开审计失败：' + ((e && e.message) || e), 'err'));
  });
  row.appendChild(btn);
}

function auditTimeText(ts) {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return ts ? String(ts) : '—';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function auditResultText(result) {
  if (result === 'ok') return '成功';
  if (result === 'fail') return '失败';
  if (result === 'warn') return '警告';
  return result ? String(result) : '—';
}

/** 目标截断到 60 字（完整内容放 title）。 */
function auditTargetText(target) {
  const text = String(target === undefined || target === null ? '' : target);
  return text.length > AUDIT_TARGET_MAX ? text.slice(0, AUDIT_TARGET_MAX - 1) + '…' : text;
}

function auditTimeCell(entry) {
  const d = cellDiv('cell muted audit-time');
  d.textContent = auditTimeText(entry && entry.ts);
  d.title = (entry && entry.ts) ? String(entry.ts) : '';
  return d;
}

function auditActionCell(entry) {
  const d = cellDiv('cell audit-action');
  d.textContent = (entry && entry.action) || '—';
  return d;
}

function auditTargetCell(entry) {
  const full = String((entry && entry.target) || '');
  const d = cellDiv('cell muted audit-target');
  d.textContent = auditTargetText(full) || '—';
  d.title = full;
  return d;
}

function auditResultCell(entry) {
  const r = (entry && entry.result) || '';
  const d = cellDiv('cell audit-result');
  const s = document.createElement('span');
  s.className = 'audit-res ' + (r === 'ok' ? 'ok' : r === 'fail' ? 'fail' : r === 'warn' ? 'warn' : 'other');
  s.textContent = auditResultText(r);
  d.appendChild(s);
  return d;
}

/** 打开「操作审计」弹层：完整性 + 最近 200 条 + 关键字筛选 + 导出。 */
async function openAuditViewer() {
  if (document.getElementById('auditMask')) { return; }
  const prevFocus = document.activeElement;

  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.id = 'auditMask';

  const box = document.createElement('div');
  box.className = 'modal-box audit-box';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', '操作审计');

  const head = document.createElement('div');
  head.className = 'modal-head';
  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = '操作审计';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'modal-close';
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', '关闭');
  head.append(title, closeBtn);

  const integrity = document.createElement('div');
  integrity.className = 'audit-integrity unknown';
  integrity.textContent = '完整性：正在校验…';

  const tools = document.createElement('div');
  tools.className = 'audit-tools';
  const filterInput = document.createElement('input');
  filterInput.type = 'search';
  filterInput.className = 'audit-search';
  filterInput.placeholder = '筛选时间 / 动作 / 目标 / 结果';
  filterInput.setAttribute('aria-label', '筛选审计记录');
  const countEl = document.createElement('span');
  countEl.className = 'audit-count';
  countEl.textContent = '共 0 条';
  tools.append(filterInput, countEl);

  const headRow = document.createElement('div');
  headRow.className = 'audit-head';
  ['时间', '动作', '目标', '结果'].forEach((label) => {
    const cell = document.createElement('div');
    cell.textContent = label;
    headRow.appendChild(cell);
  });

  const listEl = document.createElement('div');
  listEl.className = 'audit-rows';

  const tableEl = document.createElement('div');
  tableEl.className = 'audit-table';
  tableEl.append(tools, headRow, listEl);

  const foot = document.createElement('div');
  foot.className = 'modal-foot';
  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'btn ghost small';
  exportBtn.textContent = '导出';
  const footClose = document.createElement('button');
  footClose.type = 'button';
  footClose.className = 'btn ghost small';
  footClose.textContent = '关闭';
  foot.append(exportBtn, footClose);

  box.append(head, integrity, tableEl, foot);
  mask.appendChild(box);
  document.body.appendChild(mask);

  function close() {
    document.removeEventListener('keydown', onKey, true);
    if (mask.parentNode) mask.parentNode.removeChild(mask);
    try { if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus(); } catch (e) {}
  }
  function onKey(e) {
    if (e.key === 'Escape' || e.key === 'Esc') { e.preventDefault(); close(); }
  }
  document.addEventListener('keydown', onKey, true);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });
  closeBtn.addEventListener('click', close);
  footClose.addEventListener('click', close);

  // 1) 完整性校验（特性检测 + 失败兜底）
  let verify = null;
  if (typeof window.api.auditVerify === 'function') {
    try { verify = await window.api.auditVerify(); } catch (e) { verify = null; }
  }
  if (!verify || verify.reason === 'unavailable') {
    integrity.className = 'audit-integrity unknown';
    integrity.textContent = '完整性：当前版本不支持';
  } else if (verify.ok && verify.reason === 'unsigned') {
    // 旧格式日志没有任何签名，不能当成"通过"
    integrity.className = 'audit-integrity unknown';
    integrity.textContent = '完整性：尚无签名记录（旧格式日志），无法校验';
  } else if (verify.ok) {
    integrity.className = 'audit-integrity ok';
    integrity.textContent = '完整性：通过（' + (verify.lines || 0) + ' 行）';
  } else if (verify.brokenAt) {
    const b = verify.brokenAt || {};
    const reason = AUDIT_REASON_TEXT[b.reason] || b.reason || '未知原因';
    integrity.className = 'audit-integrity warn';
    integrity.textContent = '完整性：第 ' + (b.line || 0) + ' 行断链（' + reason + '）';
    integrity.title = String(b.file || '');
  } else if (verify.reason === 'no-key') {
    integrity.className = 'audit-integrity unknown';
    integrity.textContent = '完整性：无法校验（审计密钥缺失）';
  } else {
    integrity.className = 'audit-integrity unknown';
    const why = verify.error || verify.reason;
    integrity.textContent = '完整性：无法校验' + (why ? '（' + why + '）' : '');
  }

  // 2) 最近 200 条（纯 textContent 渲染，关键字过滤在本地做）
  let rows = [];
  if (typeof window.api.auditQuery === 'function') {
    try { rows = (await window.api.auditQuery({ limit: 200 })) || []; } catch (e) { rows = []; }
  }
  const entries = Array.isArray(rows) ? rows.slice(0, 200) : [];

  function auditHaystack(entry) {
    return [
      auditTimeText(entry && entry.ts),
      (entry && entry.action) || '',
      (entry && entry.target) || '',
      auditResultText(entry && entry.result)
    ].join(' ').toLowerCase();
  }

  function renderAuditRows() {
    const q = String(filterInput.value || '').trim().toLowerCase();
    const shown = q ? entries.filter((entry) => auditHaystack(entry).indexOf(q) >= 0) : entries;
    listEl.textContent = '';
    countEl.textContent = q
      ? '共 ' + shown.length + ' / ' + entries.length + ' 条'
      : '共 ' + entries.length + ' 条';
    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'audit-empty empty-tip';
      empty.textContent = entries.length ? '没有匹配的审计记录' : '暂无审计记录';
      listEl.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    shown.forEach((entry) => {
      const rowEl = document.createElement('div');
      rowEl.className = 'audit-row';
      rowEl.append(auditTimeCell(entry), auditActionCell(entry), auditTargetCell(entry), auditResultCell(entry));
      frag.appendChild(rowEl);
    });
    listEl.appendChild(frag);
  }

  filterInput.addEventListener('input', renderAuditRows);
  renderAuditRows();

  // 3) 导出
  exportBtn.addEventListener('click', async () => {
    if (typeof window.api.auditExport !== 'function') { toast('当前版本不支持导出审计', 'err'); return; }
    exportBtn.disabled = true;
    try {
      const r = await window.api.auditExport();
      if (r && r.cancelled) return;
      if (r && r.ok) toast('审计日志已导出：' + r.file, 'ok');
      else toast('导出失败：' + ((r && (r.error || r.msg)) || '未知错误'), 'err');
    } catch (e) {
      toast('导出失败：' + e.message, 'err');
    } finally {
      exportBtn.disabled = false;
    }
  });
}


/* ---------------- 启动 ---------------- */
function bindEvents() {
  // 软件更新：独立注册，避免其它绑定缺失导致整体中断
  const updEl = (id) => document.getElementById(id);
  const updBind = (id, ev, fn) => { const el = updEl(id); if (el) el.addEventListener(ev, fn); };
  updBind('btnUpdCheck', 'click', () => checkUpdate(true));
  updBind('btnDiagExport', 'click', async () => {
    const res = await window.api.diagExport();
    toast(res && res.ok ? '诊断包已导出：' + res.file : ('导出失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
  });
  updBind('btnAuditExport', 'click', async () => {
    const res = await window.api.auditExport();
    if (res && res.cancelled) return;
    toast(res && res.ok ? '审计日志已导出（' + res.count + ' 条）' : ('导出失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
  });
  updBind('setDarkTheme', 'change', async (e) => {
    applyTheme(e.target.checked);
    await window.api.setSettings({ darkTheme: !!e.target.checked });
  });
  updBind('btnTasks', 'click', openTaskPanel);
  updBind('btnDockerReclaim', 'click', async () => {
    if (!window.confirm('Docker 磁盘回收会先统计，确认后执行 prune 并压缩 vhdx。\n\n执行前需关闭 Docker Desktop，过程约 3-10 分钟，继续？')) return;
    toast('正在回收 Docker 磁盘，请稍候…', 'ok');
    const r = await window.api.dockerReclaim({ apply: true });
    if (r && r.ok) toast('Docker 回收完成：释放 ' + (r.freedGB || 0) + ' GB', 'ok');
    else toast('回收失败：' + ((r && (r.userMessage || (r.notes && r.notes[0]) || r.error)) || '未知原因'), 'err');
  });
  updBind('btnDeepClean', 'click', async () => {
    const s = await window.api.deepCleanScan();
    if (!s || !s.ok) { toast('扫描失败：' + ((s && (s.userMessage || s.error)) || ''), 'err'); return; }
    const all = (s.items || []).filter(i => i.bytes > 0);
    if (!all.length) { toast('没有可清理的缓存', 'ok'); return; }
    const rec = all.filter(i => i.recommended);
    const opt = all.filter(i => !i.recommended);
    const mb = (b) => (b / 1048576).toFixed(0) + ' MB';
    const total = rec.reduce((a, b) => a + b.bytes, 0);
    let msg = '推荐清理 ' + mb(total) + '：\n' + rec.map(i => '· ' + i.label + '  ' + mb(i.bytes)).join('\n');
    if (opt.length) msg += '\n\n可选（默认不清理）：\n' + opt.map(i => '· ' + i.label + '  ' + mb(i.bytes)).join('\n');
    if (!window.confirm(msg + '\n\n确定清理推荐项？')) return;
    const r = await window.api.deepCleanRun(rec.map(i => i.key));
    toast(r && r.ok ? ('已释放 ' + (r.freed / 1073741824).toFixed(2) + ' GB') : ('清理失败：' + ((r && (r.userMessage || r.error)) || '')), r && r.ok ? 'ok' : 'err');
  });
  updBind('btnQuarantine', 'click', openQuarantine);
  updBind('btnSettingsExport', 'click', async () => {
    const res = await window.api.settingsExport();
    if (res && res.cancelled) return;
    toast(res && res.ok ? '设置已导出：' + res.file : ('导出失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
  });
  updBind('btnSettingsImport', 'click', async () => {
    if (!window.confirm('导入设置将覆盖本机同名配置项，继续？')) return;
    const res = await window.api.settingsImport();
    if (res && res.cancelled) return;
    toast(res && res.ok ? '已导入 ' + res.count + ' 项设置，部分项需重启后生效' : ('导入失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
    if (res && res.ok) loadSettings();
  });
  updBind('btnOfflineUpdate', 'click', async () => {
    if (!window.confirm('从本地安装包升级？\n\n请确认来源可信；安装完成后程序会自动退出。')) return;
    const res = await window.api.updateFromFile();
    if (res && res.cancelled) return;
    toast(res && res.ok ? (res.verified ? '校验通过，正在安装…' : '未找到校验文件，已开始安装…') : ('升级失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
  });
  updBind('btnUpdInstall', 'click', installUpdate);
  updBind('setUpdateAuto', 'change', async (e) => {
    await window.api.setSettings({ updateAutoCheck: e.target.checked });
    toast(e.target.checked ? '已开启启动时自动检查' : '已关闭启动时自动检查', 'ok');
  });
  if (window.api.onUpdateAvailable) {
    window.api.onUpdateAvailable((d) => {
      if (!d || !d.latest) return;
      toast('发现新版本 v' + d.latest + '（当前 v' + d.current + '），可在设置中更新', 'ok');
      if (updEl('updLatest')) updEl('updLatest').textContent = 'v' + d.latest;
      if (updEl('updCur') && d.current) updEl('updCur').textContent = 'v' + d.current;
      if (updEl('btnUpdInstall')) updEl('btnUpdInstall').disabled = false;
      if (updEl('updState')) updEl('updState').textContent = '发现新版本';
    });
  }
  if (window.api.onUpdateProgress) {
    window.api.onUpdateProgress((d) => {
      const st = updEl('updState');
      if (st) st.textContent = '下载中 ' + ((d && d.pct) || 0) + '%';
    });
  }

  const qaBind = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
  qaBind('btnQaRefresh', 'click', () => loadQa());
  qaBind('btnQaBackup', 'click', async () => {
    const res = await window.api.qaBackup();
    toast(res && res.ok ? '已备份固定项' : ('备份失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
    loadQa();
  });
  qaBind('chkQaAuto', 'change', async () => {
    const on = $('chkQaAuto').checked;
    const res = await window.api.qaAutoTask({ enable: on });
    if (res && res.ok) toast(on ? '已开启每天 10:00 自动备份' : '已关闭自动备份', 'ok');
    else { toast('设置失败：' + ((res && res.error) || ''), 'err'); $('chkQaAuto').checked = !on; }
  });
  qaBind('btnQaMirrorSave', 'click', async () => {
    const path = ($('qaMirrorInput').value || '').trim();
    if (!path) { toast('请输入镜像目录', 'err'); return; }
    const res = await window.api.qaSetMirror({ path });
    toast(res && res.ok ? '已保存镜像目录：' + path : ('保存失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
    if (res && res.ok) loadQa();
  });
  qaBind('btnQaImport', 'click', async () => {
    if (!window.confirm('从文件导入并恢复快速访问固定项？\n\n会先备份当前状态，然后重启资源管理器。')) return;
    const res = await window.api.qaImportRestore();
    if (res && res.cancelled) return;
    toast(res && res.ok ? '已导入并恢复：' + (res.imported || '') : ('导入失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
    if (res && res.ok) setTimeout(loadQa, 1500);
  });
  qaBind('btnQaFolder', 'click', async () => {
    const res = await window.api.qaOpenDir();
    if (res && res.ok) toast('已打开：' + res.dir, 'ok');
    else toast('打开失败：' + ((res && res.error) || '未知错误'), 'err');
  });

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // 网络
  $('btnRescan').addEventListener('click', scanNet);
  $('btnFixAll').addEventListener('click', fixAll);
  $('btnHosts').addEventListener('click', () => window.api.openHosts());
  $('btnProxy').addEventListener('click', () => window.api.openProxySettings());

  // 清理
  $('btnCleanRescan').addEventListener('click', loadClean);
  $('btnClean').addEventListener('click', doClean);
  window.api.onCleanProgress(updateCleanProgress);
  $('chkAll').addEventListener('change', (e) => {
    document.querySelectorAll('#cleanList input[type="checkbox"]').forEach(cb => { cb.checked = e.target.checked; });
    updateCleanFooter();
  });

  // 设置
  if ($('setAutostartOpen')) $('setAutostartOpen').addEventListener('change', async (e) => {
    const res = await window.api.setAutostartOpen(e.target.checked);
    if (res && res.ok) toast(e.target.checked ? '开机后将自动打开主界面' : '开机后仅驻留托盘', 'ok');
    else toast('设置失败', 'err');
  });
  $('setAutostart').addEventListener('change', async (e) => {
    try {
      await window.api.setAutostart(e.target.checked);
      toast(e.target.checked ? '已开启开机自动启动' : '已关闭开机自动启动', 'ok');
      loadAutostartState();
    } catch (err) {
      toast('设置失败：' + err.message, 'err');
      e.target.checked = !e.target.checked;
    }
  });
  // 启动项自检显示"被系统禁用/路径不存在"时，一键修复（重写 Run 值 + 清 StartupApproved 标记 + 拉起托盘）
  if ($('btnAutostartFix')) {
    $('btnAutostartFix').addEventListener('click', async () => {
      try {
        const r = await window.api.autostartRepair();
        toast(r && r.hint ? ('修复后仍有问题：' + r.hint) : '启动项已修复，下次登录生效（托盘已尝试启动）', r && r.hint ? 'err' : 'ok');
        loadAutostartState();
      } catch (err) {
        toast('修复失败：' + err.message, 'err');
      }
    });
  }
  $('setAutoScan').addEventListener('change', (e) => saveSetting('autoScan', e.target.checked));
  $('setShowAdvanced').addEventListener('change', (e) => {
    saveSetting('showAdvanced', e.target.checked).then(() => renderClean());
  });
  $('setConfirmClean').addEventListener('change', (e) => saveSetting('confirmClean', e.target.checked));

  // 蓝屏
  $('btnBsodScan').addEventListener('click', loadBsod);
  $('btnAuditScan').addEventListener('click', loadAudit);

  // 系统（进程 / 服务）
  document.querySelectorAll('.sys-tab').forEach(t => t.addEventListener('click', () => switchSysTab(t.dataset.tab)));
  $('sysSearch').addEventListener('input', () => {
    sysState.query = $('sysSearch').value.trim();
    if (!useWidgets()) { renderSys(); return; }
    // 组件负责 300ms 防抖；两个 Tab 的组件共用同一个搜索框
    ['proc', 'svc'].forEach((kind) => {
      const ctrl = tableState[kind];
      if (ctrl) ctrl.scheduleQuery(sysState.query);
    });
  });
  $('sysFilter').addEventListener('change', () => { sysState.filter = $('sysFilter').value; renderSys(); });
  $('btnSysRefresh').addEventListener('click', () => loadSys(true));
  // 表头点击：组件模式下由 table-widget.js 统一接管（含键盘与 aria-sort）
  if (!useWidgets()) {
    document.querySelectorAll('.sys-thead span.sortable').forEach(sp => sp.addEventListener('click', () => sortSys(sp.dataset.sort)));
  }
  initColResize();

  // 共享
  document.querySelectorAll('#view-share .share-tab').forEach(t => t.addEventListener('click', () => switchShareTab(t.dataset.tab)));
  $('btnSmbRefresh').addEventListener('click', loadShare);
  $('btnShareNew').addEventListener('click', newShare);
  $('btnSmbTest').addEventListener('click', runSmbTest);
  $('btnPrnRefresh').addEventListener('click', () => { printerState.data = null; loadPrinters(); });

  // 电源与唤醒（这两个按钮此前没有任何绑定，点了没反应）
  $('btnPowerRefresh').addEventListener('click', () => loadPower());
  $('btnPowerApply').addEventListener('click', async () => {
    if (!window.confirm('把熄屏/睡眠超时恢复为系统默认，并关闭屏保锁屏？\n\n会调用 powercfg 改写当前用户的电源方案，随时可在系统设置里改回。')) return;
    const r = await window.api.powerApply();
    if (r && r.ok) toast('电源超时已修复', 'ok');
    else toast('修复失败：' + ((r && (r.userMessage || r.detail || r.error)) || '未知错误'), 'err');
    loadPower();
  });
  // 抓包
  $('btnCapOpen').addEventListener('click', openCapture);
  $('btnCapOpenBrowser').addEventListener('click', async () => {
    const r = await window.api.capOpen({ url: '', probe: $('capProbeOn').checked });
    if (r && r.ok) toast('浏览器已打开，输入网址回车即可抓包；页面内点链接会自动同步地址', 'ok');
    else toast('打开失败：' + ((r && r.msg) || ''), 'err');
  });
  $('btnCapHome').addEventListener('click', async () => {
    const res = await window.api.capNavigate({ url: '' });
    if (res && res.ok) { capState.entries = []; capState.probes = []; renderCap(); }
  });
  $('btnCapBack').addEventListener('click', () => window.api.capBack());
  $('btnCapForward').addEventListener('click', () => window.api.capForward());
  $('btnCapReload').addEventListener('click', () => window.api.capReload());
  $('capUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); navigateCapture(); } });
  $('btnCapClose').addEventListener('click', () => window.api.capClose());
  $('btnCapHar').addEventListener('click', exportHar);
  $('btnCapDetailClose').addEventListener('click', () => { $('capDetail').hidden = true; });
  document.querySelectorAll('#view-cap .share-tab').forEach(b => b.addEventListener('click', () => switchCapTab(b.dataset.ctab)));
  $('capFilter').addEventListener('input', () => { capState.filter = $('capFilter').value.trim().toLowerCase(); renderCap(); });
  $('btnCapClear').addEventListener('click', () => {
    capState.entries = []; capState.probes = []; capState.selected = null;
    document.getElementById('capDetail').hidden = true;
    renderCap();
    toast('已清空抓包记录', 'ok');
  });
  $('probeFilterQ').addEventListener('input', () => { capState.probeFilter.q = $('probeFilterQ').value.trim().toLowerCase(); if (capState.tab === 'probe') renderCapProbes(); });
  $('probeFilterType').addEventListener('change', () => { capState.probeFilter.type = $('probeFilterType').value; if (capState.tab === 'probe') renderCapProbes(); });
  $('btnProbeApplyLatest').addEventListener('click', () => {
    const p = capState.probes.slice().reverse().find(isUsableProbe);
    if (!p) { toast('还没有可自动还原的事件：需要含 key 与密文的 WebCrypto/CryptoJS/SM2/SM4 调用', 'err'); return; }
    applyProbeToCrypt(p).catch((e) => toast('带入失败：' + e.message, 'err'));
  });
  window.api.onCapEvent(onCapEvent);
  // 加解密
  $('btnCryptRun').addEventListener('click', runCrypt);
  $('btnCryptVerify').addEventListener('click', verifyCrypt);
  $('btnCryptAuto').addEventListener('click', autoTryCrypt);
  $('btnCryptClear').addEventListener('click', () => { cryptState.steps = []; renderCrypt(); });
  $('btnCryptCopy').addEventListener('click', async () => { const ok = await window.api.copyText($('cryptOutput').textContent); toast(ok ? '已复制结果' : '复制失败', ok ? 'ok' : 'err'); });
  $('btnCryptFile').addEventListener('click', () => $('cryptFile').click());
  $('cryptFile').addEventListener('change', readCryptFile);
  $('btnCryptSave').addEventListener('click', saveCryptScheme);
  $('btnCryptExportFile').addEventListener('click', exportSchemeFile);
  $('btnCryptImportFile').addEventListener('click', importSchemeFile);
  $('btnCryptLoad').addEventListener('click', loadCryptScheme);
  $('btnCryptFromCap').addEventListener('click', cryptFromCapture);
  $('btnCryptFromProbe').addEventListener('click', cryptFromProbe);
  document.querySelectorAll('.crypt-add [data-add]').forEach(b => b.addEventListener('click', () => addCryptStep(b.dataset.add)));
  $('btnPrnClearAll').addEventListener('click', clearAllPrinters);
  $('btnPrnSpooler').addEventListener('click', restartSpooler);
  $('btnSmbExport').addEventListener('click', exportSharePerms);
  $('btnSmbImport').addEventListener('click', importSharePerms);
  // 用户
  document.querySelectorAll('#view-users .share-tab').forEach(t => t.addEventListener('click', () => switchUserTab(t.dataset.utab)));
  $('btnUsersRefresh').addEventListener('click', loadUsers);
  $('btnUserNew').addEventListener('click', newUser);
  $('btnUsersExport').addEventListener('click', exportUsers);
  $('btnUsersImport').addEventListener('click', importUsers);
  $('btnUsersCsv').addEventListener('click', importUsersCsv);
  // 凭据
  $('btnCredRefresh').addEventListener('click', loadCreds);
  $('btnCredNew').addEventListener('click', newCred);
  $('btnCredExport').addEventListener('click', exportCreds);
  $('btnCredImport').addEventListener('click', importCreds);
  // 快照
  $('btnSnapExport').addEventListener('click', exportSnapshot);
  $('btnSnapPreview').addEventListener('click', () => importSnapshot(true));
  $('btnSnapImport').addEventListener('click', () => importSnapshot(false));
  // 启动项
  $('btnStartupRefresh').addEventListener('click', () => { startupState.data = null; loadStartup(); });
  $('btnHarden').addEventListener('click', runHarden);
  $('btnBsodQuick').addEventListener('click', () => runBsodFix('quick'));
  $('btnBsodSfc').addEventListener('click', () => runBsodFix('sfc'));
  $('btnBsodChk').addEventListener('click', () => runBsodFix('chkdsk'));
  $('btnBsodFast').addEventListener('click', () => runBsodFix('faststartup'));

  // 绿盾
  $('setLd').addEventListener('change', (e) => toggleLd(e.target.checked));
  $('btnResetWindow').addEventListener('click', async () => {
    const r = await window.api.resetWindowBounds();
    toast(r && r.ok ? '窗口已重置为 960 × 640' : '重置失败', r && r.ok ? 'ok' : 'err');
  });

  // 网络管理
  $('btnPublicIp').addEventListener('click', queryPublicIp);
  $('btnLanFast').addEventListener('click', () => scanLan(false));
  $('btnLanDeep').addEventListener('click', () => scanLan(true));
  $('btnSpeedDown').addEventListener('click', () => runSpeed(false));
  $('btnSpeedBoth').addEventListener('click', () => runSpeed(true));
  $('btnPorts').addEventListener('click', loadPorts);
  $('btnWifi').addEventListener('click', loadWifi);
  window.api.onDevicesUpdated(() => { if (state.view === 'nm') loadNetInfo(); });
  $('btnPortScan').addEventListener('click', doPortScan);
  $('btnConns').addEventListener('click', loadConns);
  $('btnLanExport').addEventListener('click', exportDevices);
  $('btnLanUpload').addEventListener('click', uploadDevices);
  $('lanInterval').addEventListener('change', async (e) => {
    await window.api.setSettings({ netScanInterval: Number(e.target.value) });
    toast(Number(e.target.value) ? '已开启定时巡检' : '已关闭定时巡检', 'ok');
  });

  // 大文件
  $('btnBigScan').addEventListener('click', scanBig);
  $('btnBigClean').addEventListener('click', cleanBig);
  $('bigChkAll').addEventListener('change', (e) => {
    const on = e.target.checked;
    const ctrl = useWidgets() ? tableState.big : null;
    if (ctrl) {
      // 勾选：只选当前筛选结果里的「可清理」项（谨慎/保留不自动勾）；
      // 取消：清空全部选择（含被筛选隐藏的项），避免残留不可见选中
      if (on) {
        const safeRows = ctrl.getMatchedRows().filter((it) => {
          const lv = bigLevelOf(it);
          return !lv || lv === 'safe';
        });
        ctrl.setSelected(safeRows, true);
      } else {
        ctrl.clearSelection();
      }
      return;
    }
    bigPicked.clear();
    bigItems.forEach(it => { if (on) bigPicked.add(it.path); });
    document.querySelectorAll('#bigList .big-row').forEach((row) => {
      const chk = row.querySelector('input[type=checkbox]');
      if (chk) chk.checked = on;
      row.classList.toggle('picked', on);
    });
    updateBigFooter();
  });
  window.api.onBigProgress((p) => {
    if (p && p.label) $('bigText').textContent = p.label;
  });

  // 系统防护
  $('btnSecRescan').addEventListener('click', () => loadSec(true));

  // 托盘 / 关于
  $('setCloseToTray').addEventListener('change', (e) => saveSetting('closeToTray', e.target.checked));
  $('btnOpenLogs').addEventListener('click', () => window.api.openLogs());
  $('btnResetSettings').addEventListener('click', async () => {
    if (!window.confirm('恢复默认设置？开机自启状态不受影响。')) return;
    const defaults = { autoScan: true, showAdvanced: true, confirmClean: false, closeToTray: true };
    await window.api.setSettings(defaults);
    state.settings = Object.assign(state.settings, defaults);
    renderSettings();
    renderClean();
    toast('已恢复默认设置', 'ok');
  });

  // 资源管理器集成
  $('setClassicMenu').addEventListener('change', async (e) => {
    const want = e.target.checked;
    const now = await window.api.setClassicMenu(want);
    e.target.checked = !!now;
    toast(now !== want
      ? '设置未生效，可能被系统策略拦截'
      : (want ? '已切换到经典右键菜单，重启资源管理器后生效' : '已恢复 Windows 11 默认菜单，重启资源管理器后生效'),
      now === want ? 'ok' : 'err');
  });

  $('btnRestartExplorer').addEventListener('click', async () => {
    if (!window.confirm('将关闭所有资源管理器窗口并重新启动，继续？')) return;
    toast('正在重启资源管理器…');
    await window.api.restartExplorer();
    setTimeout(() => toast('资源管理器已重启', 'ok'), 1500);
  });

  // 托盘菜单切换视图
  window.api.onSwitchView((v) => { if (v) switchView(v); });

  // 快捷键：Ctrl+1/2/3 切换模块，F5 重新检测
  document.addEventListener('keydown', (e) => {
    const map = { '1': 'network', '2': 'clean', '3': 'settings' };
    if (e.ctrlKey && map[e.key]) { e.preventDefault(); switchView(map[e.key]); return; }
    if (e.key === 'F5') {
      e.preventDefault();
      if (state.view === 'network') scanNet();
      else if (state.view === 'clean') loadClean();
    }
  });
}

async function prefetchPeripheral() {
  const jobs = [];
  try { if (!userState.data) jobs.push(loadUsers()); } catch (e) {}
  try { if (!startupState.data) jobs.push(loadStartup()); } catch (e) {}
  try { if (!credState.data) jobs.push(loadCreds()); } catch (e) {}
  await Promise.allSettled(jobs);
}

function dropBootSplash() {
  const run = () => {
    const sp = document.getElementById('bootSplash');
    if (!sp) return;
    sp.style.transition = 'opacity .18s';
    sp.style.opacity = '0';
    setTimeout(() => { try { sp.remove(); } catch (e) {} }, 200);
  };
  setTimeout(run, 120);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') run(); }, { once: true });
  setTimeout(run, 2500);
}

async function boot() {
  // 任何启动异常都不能把用户挡在骨架屏后面
  window.addEventListener('error', () => { try { const sp = document.getElementById('bootSplash'); if (sp) sp.remove(); } catch (e) {} });
  window.addEventListener('unhandledrejection', () => { try { const sp = document.getElementById('bootSplash'); if (sp) sp.remove(); } catch (e) {} });
  try { bindEvents(); } catch (e) { console.error('bindEvents failed', e); }
  initWindowDrag();
  applyTheme(!!state.settings.darkTheme);
  await loadSettings();
  applySavedSysCols();
  try { ensureAuditButton(); } catch (e) { console.error('ensureAuditButton failed', e); }
  try { startTaskPush(); } catch (e) { console.error('startTaskPush failed', e); }

  const hash = (location.hash || '').replace('#', '');
  const startView = ['network', 'nm', 'clean', 'big', 'bsod', 'audit', 'sys', 'share', 'users', 'cred', 'snapshot', 'startup', 'cap', 'crypt', 'settings'].includes(hash) ? hash : 'network';
  switchView(startView);

  setTimeout(() => { try { prefetchPeripheral(); } catch (e) {} }, 1500);

  // 首屏已渲染，移除启动骨架（定时器兜底，不依赖 rAF，避免窗口被遮挡时永不移除）
  dropBootSplash();

  if (state.settings.autoScan) {
    setTimeout(() => { try { scanNet(); } catch (e) {} }, 900);
  } else {
    $('verdict').textContent = '就绪';
    $('verdict').className = 'verdict';
    $('verdictSub').textContent = '点击「重新检测」开始诊断';
    $('btnFixAll').disabled = true;
  }
}

document.addEventListener('DOMContentLoaded', boot);


/* ---------------- 窗口拖动：按住内容区任意位置都能移动窗口 ---------------- */
// 为什么不用 -webkit-app-region: drag 铺满内容区：实测嵌套 drag 会让卡片里的
// 按钮命中 HTCAPTION，点击被当成"拖动窗口"而失效。这里改成主进程跟随光标移窗，
// 交互（点击 / 输入 / 下拉 / 滚动 / hover）完全不受影响。
function isOnScrollbar(e) {
  const el = e.target;
  if (!el || !el.getBoundingClientRect) return false;
  const st = window.getComputedStyle(el);
  const vAuto = /(auto|scroll|overlay)/.test(st.overflowY);
  const hAuto = /(auto|scroll|overlay)/.test(st.overflowX);
  if (!vAuto && !hAuto) return false;
  const rect = el.getBoundingClientRect();
  const x = e.clientX - rect.left - (el.clientLeft || 0);
  const y = e.clientY - rect.top - (el.clientTop || 0);
  const vBar = el.offsetWidth - el.clientWidth - (el.clientLeft || 0) * 2;
  const hBar = el.offsetHeight - el.clientHeight - (el.clientTop || 0) * 2;
  if (vAuto && vBar > 0 && x >= el.clientWidth) return true;
  if (hAuto && hBar > 0 && y >= el.clientHeight) return true;
  return false;
}

function initWindowDrag() {
  const NO_DRAG = [
    'canvas', '.scrollbar',
    'button', 'input', 'select', 'textarea', 'option', 'a', 'label',
    '.switch', '.check-all', '.chip', '.sys-tab', '.sys-thead span.sortable', '.col-resizer'
  ].join(',');
  let dragging = false;

  const start = (e) => {
    if (e.button !== 0 || dragging) return;
    if (isOnScrollbar(e)) return;
    const t = e.target;
    if (t && t.closest && t.closest(NO_DRAG)) return;
    dragging = true;
    window.api.startDrag();
  };
  const end = () => {
    if (!dragging) return;
    dragging = false;
    window.api.endDrag();
  };

  document.addEventListener('mousedown', start, true);
  document.addEventListener('mousemove', (e) => { if (dragging && e.buttons === 0) end(); }, true);
  window.addEventListener('mouseup', end, true);
  window.addEventListener('pointerup', end, true);
  document.addEventListener('mouseup', end, true);
  window.addEventListener('blur', end);
  document.addEventListener('visibilitychange', () => { if (document.hidden) end(); });
}
/* ---------------- 公共表格组件（table-widget.js 接线） ---------------- */
// A9：系统服务 / 进程 / 大文件三个长列表共用排序、筛选、分页、勾选。
// 回滚开关：页面 URL 带 ?legacy-table=1 时完全退回旧的逐行渲染（组件不参与）。
const tableState = { proc: null, svc: null, big: null, share: null, sess: null, file: null, prn: null };

function legacyTableEnabled() {
  try {
    const search = String((window.location && window.location.search) || '');
    return /(?:^|[?&])legacy-table=1(?:&|$)/.test(search);
  } catch (e) { return false; }
}

function widgetApi() {
  return (typeof window !== 'undefined' && window.TableWidget) || null;
}

/** 是否走新表格组件（组件脚本缺失或带回滚参数时退回旧渲染）。 */
function useWidgets() {
  return !legacyTableEnabled() && !!widgetApi();
}

/** 造一个带类名的 div（表格单元格统一走 DOM API，不拼 HTML）。 */
function cellDiv(className) {
  const node = document.createElement('div');
  node.className = className;
  return node;
}

/**
 * 组件模式下把列表切到「读取中 / 读取失败」空态：只改空态文案，不写 innerHTML，
 * 避免旧渲染与组件状态互相污染。返回 true 表示已由组件接管。
 */
function widgetLoadingText(kind, text) {
  if (!useWidgets()) return false;
  const ensure = { share: ensureShareTable, sess: ensureSessTable, file: ensureFileTable, prn: ensurePrnTable }[kind];
  const ctrl = typeof ensure === 'function' ? ensure() : null;
  if (!ctrl) return false;
  ctrl.setEmptyText(text);
  ctrl.setRows([]);
  return true;
}

/* ---------------- 大文件 ---------------- */
let bigInited = false;
let bigBusy = false;
let bigItems = [];
let bigPicked = new Set();

const BIG_HINT_DEFAULT = '扫描磁盘上体积最大的文件；勾选后「移到回收站」，可随时还原';

/* ---- 档位标签 / 筛选（后端 info 缺失时整体降级为旧显示） ---- */
const BIG_TONES = { safe: 'tone-ok', careful: 'tone-warn', keep: 'tone-bad' };
const BIG_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'safe', label: '可清理' },
  { key: 'careful', label: '谨慎' },
  { key: 'keep', label: '保留' }
];
let bigCounts = { safe: 0, careful: 0, keep: 0, total: 0 };
let bigFilterLevel = 'all';
let bigKeepWarned = false;
let bigChipsEl = null;

/** 一条大文件的档位；老数据没有 info 时返回空串（调用方按“无档位”处理）。 */
function bigLevelOf(it) {
  const info = it && it.info;
  return info && typeof info.level === 'string' ? info.level : '';
}

/** 从 info.reason 里挑最像“删了会怎样”的分句；过长就截断，完整内容在 title 里。 */
function bigWhyText(info) {
  const reason = info && typeof info.reason === 'string' ? info.reason.trim() : '';
  if (!reason) {
    return info && typeof info.suggestion === 'string' ? info.suggestion.trim() : '';
  }
  const marks = ['删', '丢', '无法', '失效', '不再', '重建', '重新', '损坏', '不可', '只在'];
  const sentences = reason.split(/[。！!；;]/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const clauses = sentence.split(/[，,]/).map((s) => s.trim()).filter(Boolean);
    const hit = clauses.find((c) => marks.some((k) => c.includes(k)));
    if (hit) return hit.length > 80 ? hit.slice(0, 79) + '…' : hit;
  }
  const first = sentences[0] || reason;
  return first.length > 80 ? first.slice(0, 79) + '…' : first;
}

/** 完整说明（title）：标题 + 原因 + 建议。 */
function bigInfoTitle(info) {
  if (!info || typeof info !== 'object') return '';
  const lines = [];
  if (info.title) lines.push(String(info.title));
  if (info.reason) lines.push(String(info.reason));
  if (info.suggestion) lines.push('建议：' + info.suggestion);
  return lines.join('\n');
}

/** 路径单元格第二行：色点 + 档位 + 分类 + 一句话后果；没有 info 返回 null。 */
function bigMetaNode(it) {
  const info = it && it.info;
  if (!info || typeof info !== 'object') return null;
  const level = bigLevelOf(it);
  const levelText = typeof info.levelText === 'string' && info.levelText ? info.levelText : '';
  if (!level && !levelText) return null;
  const tone = BIG_TONES[level]
    || (info.tone === 'warn' ? 'tone-warn' : info.tone === 'bad' ? 'tone-bad' : 'tone-ok');

  const meta = document.createElement('div');
  meta.className = 'big-meta';

  const badge = document.createElement('span');
  badge.className = 'big-badge ' + tone;
  badge.textContent = levelText || level;
  meta.appendChild(badge);

  if (typeof info.category === 'string' && info.category) {
    meta.appendChild(document.createTextNode(' · ' + info.category));
  }
  const why = bigWhyText(info);
  if (why) meta.appendChild(document.createTextNode(' —— ' + why));

  meta.title = bigInfoTitle(info);
  return meta;
}

/** 扫描结果里是否存在档位信息（决定是否显示筛选 chips）。 */
function bigHasLevels() {
  if (bigItems.some((it) => !!bigLevelOf(it))) return true;
  return bigCounts.total > 0
    && (bigCounts.safe + bigCounts.careful + bigCounts.keep) > 0;
}

function bigLocalCounts() {
  const c = { safe: 0, careful: 0, keep: 0, total: bigItems.length };
  bigItems.forEach((it) => {
    const lv = bigLevelOf(it);
    if (c[lv] !== undefined) c[lv] += 1;
  });
  return c;
}

/** 计数优先用后端 counts，非法/缺失时按本地 info 统计。 */
function setBigCounts(counts) {
  const src = counts && typeof counts === 'object' ? counts : null;
  const local = bigLocalCounts();
  if (src && ['safe', 'careful', 'keep'].every((k) => Number.isFinite(Number(src[k])))) {
    bigCounts = {
      safe: Number(src.safe),
      careful: Number(src.careful),
      keep: Number(src.keep),
      total: Number.isFinite(Number(src.total)) ? Number(src.total) : local.total
    };
  } else {
    bigCounts = local;
  }
}

/** 筛选 chips 容器（插在组件筛选框下方；index.html 不新增节点）。 */
function ensureBigChips() {
  if (bigChipsEl && bigChipsEl.isConnected) return bigChipsEl;
  const box = document.createElement('div');
  box.className = 'big-chips';
  BIG_FILTERS.forEach((lv) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'big-chip';
    btn.dataset.level = lv.key;
    btn.addEventListener('click', () => {
      if (bigFilterLevel === lv.key) return;
      bigFilterLevel = lv.key;
      applyBigFilter();
    });
    box.appendChild(btn);
  });
  bigChipsEl = box;

  const ctrl = tableState.big;
  const anchor = ctrl && ctrl.elements ? (ctrl.elements.toolbar || ctrl.elements.head) : null;
  const table = $('bigTable');
  if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(box, anchor.nextSibling);
  else if (table) table.insertBefore(box, table.firstChild);
  box.hidden = true;
  return box;
}

function updateBigChips() {
  const box = ensureBigChips();
  BIG_FILTERS.forEach((lv) => {
    const btn = box.querySelector('.big-chip[data-level="' + lv.key + '"]');
    if (!btn) return;
    const n = lv.key === 'all' ? bigCounts.total : (bigCounts[lv.key] || 0);
    btn.textContent = lv.key === 'all' ? '全部' : lv.label + ' ' + n;
    const on = bigFilterLevel === lv.key;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = lv.key === 'all'
      ? '显示全部文件'
      : '只看「' + lv.label + '」的文件（' + n + ' 个）';
  });
}

function setBigChipsVisible(on) {
  const box = ensureBigChips();
  box.hidden = !on;
}

/** 按当前档位把过滤后的数组交给组件；bigItems 始终保留完整列表。 */
function applyBigFilter() {
  const ctrl = useWidgets() ? tableState.big : null;
  if (!ctrl) return;
  updateBigChips();
  const rows = bigFilterLevel === 'all'
    ? bigItems
    : bigItems.filter((it) => bigLevelOf(it) === bigFilterLevel);
  if (!rows.length) {
    ctrl.setEmptyText(bigFilterLevel === 'all'
      ? (bigItems.length ? '暂无数据' : '没有找到符合条件的文件')
      : '当前档位没有文件，切到「全部」查看');
  }
  ctrl.setRows(rows);
  updateBigFooter();
}

async function initBigView() {
  if (bigInited) return;
  bigInited = true;
  try {
    const drives = await window.api.listDrives();
    const sel = $('bigDrive');
    sel.innerHTML = '';
    (drives.length ? drives : ['C:']).forEach(d => {
      const o = document.createElement('option');
      o.value = d;
      o.textContent = d;
      sel.appendChild(o);
    });
  } catch (e) { /* ignore */ }
}

/** 大文件列表列定义（勾选列由组件按 selectable 选项自动插在最前）。 */
const BIG_COLUMNS = [
  {
    key: 'bytes', label: '大小', type: 'number', sortable: true, align: 'right',
    render: (it) => {
      const d = cellDiv('big-size');
      d.textContent = fmtSize(it.bytes);
      return d;
    }
  },
  {
    key: 'path', label: '路径', type: 'string', sortable: true,
    render: (it) => {
      const cell = cellDiv('big-path-cell');
      const p = cellDiv('big-path');
      p.textContent = it.path;
      p.title = it.path;
      cell.appendChild(p);
      // 档位 + 一句话后果（后端没给 info 时只保留原来的路径行）
      const meta = bigMetaNode(it);
      if (meta) {
        cell.title = bigInfoTitle(it.info);
        cell.appendChild(meta);
      }
      return cell;
    }
  },
  {
    key: 'date', label: '修改时间', type: 'date', sortable: true,
    render: (it) => {
      const d = cellDiv('big-date');
      d.textContent = it.date || '';
      return d;
    }
  },
  {
    key: 'open', label: '', sortable: false,
    render: (it) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ghost big-open';
      b.textContent = '打开位置';
      b.style.justifySelf = 'start';
      b.addEventListener('click', (e) => { e.stopPropagation(); window.api.showInFolder(it.path); });
      return b;
    }
  }
];

function ensureBigTable() {
  if (tableState.big) return tableState.big;
  const api = widgetApi();
  if (!useWidgets() || !api) return null;
  tableState.big = api.mount($('bigTable'), {
    columns: BIG_COLUMNS,
    rows: [],
    pageSize: 20,
    bodySelector: '#bigList',
    rowClass: 'big-row',
    headClass: 'big-thead',
    emptyText: '选择条件后点击「开始扫描」',
    filter: { placeholder: '筛选路径 / 大小 / 时间' },
    selectable: {
      keyOf: (it) => it.path,
      // 保留（keep）级别禁止勾选：组件会自动禁用复选框并拒绝 toggle
      isSelectable: (it) => !(it && it.info && it.info.level === 'keep')
    },
    onSelectionChange: (keys) => { bigPicked = new Set(keys); updateBigFooter(); },
    searchText: (it) => [
      it.path, fmtSize(it.bytes), it.bytes, it.date,
      it.info && it.info.levelText, it.info && it.info.category, it.info && it.info.reason
    ].join(' ')
  });
  return tableState.big;
}

/** 大文件列表的空态 / 提示（组件模式下不直接写 innerHTML，避免打断组件状态）。 */
function bigShowMessage(text) {
  const ctrl = ensureBigTable();
  bigItems = [];
  bigPicked = new Set();
  bigFilterLevel = 'all';
  bigCounts = { safe: 0, careful: 0, keep: 0, total: 0 };
  if (ctrl) {
    ctrl.clearSelection();
    ctrl.setRows([]);
    ctrl.setEmptyText(text);
    // 加载 / 空态保持原样：没有档位数据时不显示筛选 chips
    setBigChipsVisible(false);
  } else {
    $('bigList').innerHTML = '<div class="empty-tip">' + text + '</div>';
  }
  updateBigFooter();
}

function renderBigRows(items, aborted, scanned, counts) {
  bigItems = Array.isArray(items) ? items : [];
  bigPicked = new Set();
  bigFilterLevel = 'all';
  setBigCounts(counts);

  if (useWidgets()) {
    const ctrl = ensureBigTable();
    if (ctrl) {
      ctrl.clearSelection();
      ctrl.setEmptyText(bigItems.length ? '暂无数据' : '没有找到符合条件的文件');
      updateBigChips();
      setBigChipsVisible(bigHasLevels());
      applyBigFilter();
      $('bigHint').textContent = aborted
        ? `扫描达到时间上限（已扫描 ${scanned} 个文件），结果可能不完整；可缩小范围重试`
        : BIG_HINT_DEFAULT;
      return;
    }
  }

  // —— 旧渲染（?legacy-table=1 回滚用），保持原样 ——
  const box = $('bigList');
  box.innerHTML = '';
  updateBigFooter();
  if (!bigItems.length) {
    box.innerHTML = '<div class="empty-tip">没有找到符合条件的文件</div>';
    $('bigHint').textContent = aborted
      ? `扫描达到时间上限（已扫描 ${scanned} 个文件），结果可能不完整；可缩小范围重试`
      : BIG_HINT_DEFAULT;
    return;
  }
  const frag = document.createDocumentFragment();
  bigItems.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'big-row';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'big-chk';
    chk.addEventListener('change', () => {
      if (chk.checked) bigPicked.add(it.path); else bigPicked.delete(it.path);
      row.classList.toggle('picked', chk.checked);
      updateBigFooter();
    });

    const size = document.createElement('div');
    size.className = 'big-size';
    size.textContent = fmtSize(it.bytes);

    const path = document.createElement('div');
    path.className = 'big-path';
    path.textContent = it.path;
    path.title = it.path;

    const date = document.createElement('div');
    date.className = 'big-date';
    date.textContent = it.date || '';

    const btn = document.createElement('button');
    btn.className = 'btn ghost big-open';
    btn.textContent = '打开位置';
    btn.addEventListener('click', (e) => { e.stopPropagation(); window.api.showInFolder(it.path); });

    // 点整行也能勾选（勾选框本身走原生行为）
    row.addEventListener('click', (e) => {
      if (e.target === chk) return;
      chk.checked = !chk.checked;
      chk.dispatchEvent(new Event('change'));
    });

    row.append(chk, size, path, date, btn);
    frag.appendChild(row);
  });
  box.appendChild(frag);
  if (aborted) {
    const tip = document.createElement('div');
    tip.className = 'empty-tip';
    tip.textContent = `扫描达到时间上限（已扫描 ${scanned} 个文件），结果可能不完整`;
    box.appendChild(tip);
  }
}

function updateBigFooter() {
  const picked = bigItems.filter(it => bigPicked.has(it.path));
  const bytes = picked.reduce((s, it) => s + (it.bytes || 0), 0);
  const safePick = picked.filter(it => bigLevelOf(it) === 'safe').length;
  const carefulPick = picked.filter(it => bigLevelOf(it) === 'careful').length;
  const keepPick = picked.filter(it => bigLevelOf(it) === 'keep').length;
  const hasLevels = picked.some(it => !!bigLevelOf(it));

  $('bigSelected').textContent = `已选 ${picked.length} 项 · ${fmtSize(bytes)}`
    + (hasLevels ? `（可清理 ${safePick} / 谨慎 ${carefulPick}）` : '');
  // keep 理论上勾不上（selectable 已禁用）；万一脏数据里出现，置灰并提示
  $('btnBigClean').disabled = picked.length === 0 || keepPick > 0;
  if (keepPick > 0) {
    if (!bigKeepWarned) {
      bigKeepWarned = true;
      toast('所选包含「保留」级别文件，不建议删除，已取消操作', 'err');
    }
  } else {
    bigKeepWarned = false;
  }

  // 全选三态以“当前筛选结果”为准（组件模式下），否则选中项与界面所见不一致
  const ctrl = useWidgets() ? tableState.big : null;
  const all = $('bigChkAll');
  if (ctrl) {
    const matched = ctrl.getMatchedRows();
    // 保留项不可勾选、谨慎项不自动勾选：全选只作用于「可清理」项
    const safeMatched = matched.filter((it) => {
      const lv = bigLevelOf(it);
      return !(it && it.info && it.info.level === 'keep') && (!lv || lv === 'safe');
    });
    const safePicked = safeMatched.filter(it => bigPicked.has(it.path));
    all.disabled = safeMatched.length === 0;
    all.checked = safeMatched.length > 0 && safePicked.length === safeMatched.length;
    all.indeterminate = !all.checked && bigPicked.size > 0;
    all.title = safeMatched.length === 0
      ? '当前列表没有可勾选的文件（保留项不可勾选）'
      : (all.indeterminate && safePicked.length === 0
        ? '筛选结果之外还有已选项；取消勾选会清空全部选择'
        : '勾选当前筛选结果里的「可清理」项');
    return;
  }
  all.disabled = bigItems.length === 0;
  all.checked = picked.length > 0 && picked.length === bigItems.length;
  all.indeterminate = picked.length > 0 && picked.length < bigItems.length;
}

/** 确认框里按档位分组的路径清单。 */
function bigConfirmGroup(list, head, withCategory) {
  if (!list.length) return '';
  const lines = list.slice(0, 5).map((it) => {
    const cat = withCategory && it.info && it.info.category ? ` —— ${it.info.category}` : '';
    return '  · ' + it.path + cat;
  });
  if (list.length > 5) lines.push(`  … 另有 ${list.length - 5} 个`);
  return `\n\n· ${head}：\n` + lines.join('\n');
}

async function cleanBig() {
  const picked = bigItems.filter(it => bigPicked.has(it.path));
  if (!picked.length) return;
  const bytes = picked.reduce((s, it) => s + (it.bytes || 0), 0);
  const safe = picked.filter(it => bigLevelOf(it) !== 'careful' && bigLevelOf(it) !== 'keep');
  const careful = picked.filter(it => bigLevelOf(it) === 'careful');
  const keep = picked.filter(it => bigLevelOf(it) === 'keep');

  // 一次最多提交 300 个（后端限制），超出要明说，不能静默截断
  const truncated = picked.length > 300 ? '\n\n注意：单次最多提交 300 个，本次只会处理前 300 个。' : '';
  let msg = `将把 ${picked.length} 个文件（${fmtSize(bytes)}）移到回收站：`;
  msg += bigConfirmGroup(safe, `可清理 ${safe.length} 个`, false);
  msg += bigConfirmGroup(careful, `谨慎 ${careful.length} 个（删了会丢历史/回滚能力）`, true);
  msg += bigConfirmGroup(keep, `保留 ${keep.length} 个（不建议删除）`, true);
  msg += truncated + '\n\n删除后仍可从回收站还原。';

  if (!window.confirm(msg)) return;

  // 谨慎级别再确认一次：这些删了会丢历史 / 回滚能力
  if (careful.length) {
    const lines = careful.slice(0, 5).map((it) => {
      const cat = it.info && it.info.category ? ` —— ${it.info.category}` : '';
      return '· ' + it.path + cat;
    });
    if (careful.length > 5) lines.push(`… 另有 ${careful.length - 5} 个`);
    if (!window.confirm(`其中 ${careful.length} 个属于「谨慎」级别：\n\n${lines.join('\n')}\n\n这些文件删了会丢历史/回滚能力，仍要移到回收站？`)) return;
  }

  if (!(await consentGate('删除大文件'))) return;
  $('btnBigClean').disabled = true;
  toast('正在移到回收站…');
  try {
    const r = await window.api.trashFiles(picked.map(it => it.path));
    if (!r) { toast('操作失败', 'err'); return; }
    if (r.failed && r.failed.length) {
      toast(`已移入回收站 ${r.deleted} 个，${r.failed.length} 个失败：${r.failed[0].error}`, 'err');
    } else {
      toast(`已移入回收站 ${r.deleted} 个文件，释放 ${fmtSize(r.bytes)}`, 'ok');
    }
  } catch (e) {
    toast('删除失败：' + e.message, 'err');
  } finally {
    await scanBig();
  }
}

async function scanBig() {
  if (bigBusy) return;
  bigBusy = true;
  $('btnBigScan').disabled = true;
  $('bigProgress').hidden = false;
  $('bigProgress').classList.add('indeterminate');
  $('bigText').textContent = '准备中…';
  bigShowMessage('正在扫描，C 盘约需 20–60 秒…');

  const minMB = Number($('bigThreshold').value);
  const drive = $('bigDrive').value || 'C:';

  try {
    const res = await window.api.bigFiles({ minMB, drive });
    if (res && res.cancelled) {
      bigShowMessage('已取消扫描');
      return;
    }
    if (!res || res.error) {
      toast('扫描失败：' + ((res && res.detail) || '未知错误'), 'err');
      bigShowMessage('扫描失败');
      return;
    }
    $('bigText').textContent = `已扫描 ${res.scanned} 个文件，命中 ${res.items.length} 个`;
    renderBigRows(res.items, res.aborted, res.scanned, res.counts);
  } catch (e) {
    toast('扫描异常：' + e.message, 'err');
  } finally {
    bigBusy = false;
    $('btnBigScan').disabled = false;
    $('bigProgress').hidden = true;
    $('bigProgress').classList.remove('indeterminate');
  }
}

/* ---------------- 网络管理 ---------------- */
let nmInited = false;

async function initNmView() {
  if (nmInited) return;
  nmInited = true;
  await loadNetInfo();
  loadPorts();
  initLanInterval();
}

async function loadNetInfo() {
  try {
    const d = await window.api.netInfo();
    const list = (d && d.adapters) || [];
    const main = list.find(a => a.gateway) || list[0] || {};
    $('nmLocal').textContent = main.ip ? main.ip + ' / ' + main.mask : '—';
    $('nmGateway').textContent = main.gateway || '—';
    $('nmSpeed').textContent = main.speedMbps ? (main.speedMbps >= 1000 ? (main.speedMbps / 1000) + ' Gbps' : main.speedMbps + ' Mbps') : '—';
    $('nmSub').textContent = main.ip
      ? `本机 ${main.ip}，${main.name || ''}${main.dns ? '，DNS ' + main.dns : ''}`
      : '未获取到网卡信息';
  } catch (e) {
    $('nmLocal').textContent = '读取失败';
  }
}

async function queryPublicIp() {
  const el = $('nmPublic');
  el.textContent = '查询中…';
  try {
    const r = await window.api.publicIp();
    el.textContent = r && r.ok ? r.ip : '查询失败';
    if (!r || !r.ok) toast('公网 IP 查询失败，可能是代理或断网', 'err');
  } catch (e) {
    el.textContent = '查询失败';
  }
}

async function scanLan(deep) {
  const box = $('nmList');
  box.innerHTML = `<div class="empty-tip">${deep ? '正在探测 254 个地址并解析名称，约需 5–10 秒…' : '正在读取 ARP 表并解析设备名（约 2–4 秒）…'}</div>`;
  try {
    const r = await window.api.lanScan({ deep });
    if (!r || r.error) { box.innerHTML = '<div class="empty-tip">扫描失败</div>'; return; }
    const items = (r.items || []).slice().sort((a, b) => {
      const na = parseInt(a.ip.split('.').pop(), 10);
      const nb = parseInt(b.ip.split('.').pop(), 10);
      return na - nb;
    });
    $('nmSub').textContent = `${r.subnet} · 探测 ${r.probed} 个地址 · 发现 ${r.count} 台`;
    if (!items.length) { box.innerHTML = '<div class="empty-tip">没有发现设备</div>'; return; }
    box.innerHTML = '';
    items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '108px 128px 1fr 42px 46px 46px';
      const alive = it.alive !== false;
      row.innerHTML = `<span class="ip">${it.ip}</span>`
        + `<span class="mac">${it.mac || '—'}</span>`
        + `<span class="nm-name${it.name ? '' : ' unknown'}" title="${it.name || '该设备未响应名称查询（可能是手机 / 打印机，或关闭了名称解析的电脑）'}">${it.name || '未知设备'}</span>`
        + `<span class="st ${alive ? 'on' : 'off'}">${alive ? '在线' : '离线'}</span>`;
      if (it.alive !== false) {
        const v = document.createElement('button');
        v.className = 'chip tiny';
        v.textContent = '体检';
        v.addEventListener('click', () => runVulnScan(it.ip));
        row.appendChild(v);
      } else {
        row.appendChild(document.createElement('span'));
      }
      if (it.mac) {
        const btn = document.createElement('button');
        btn.className = 'chip tiny';
        btn.textContent = '唤醒';
        btn.addEventListener('click', async () => {
          const w = await window.api.wakeOnLan(it.mac);
          toast(w && w.ok ? `已向 ${it.ip} 发送唤醒包` : '唤醒失败', w && w.ok ? 'ok' : 'err');
        });
        row.appendChild(btn);
      } else {
        row.appendChild(document.createElement('span'));
      }
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = '<div class="empty-tip">扫描异常</div>';
  }
}

async function runSpeed(withUpload) {
  const el = $('nmSpeedResult');
  el.textContent = withUpload ? '正在测下载与上传…' : '正在测下载（10 MB）…';
  $('btnSpeedDown').disabled = true;
  $('btnSpeedBoth').disabled = true;
  try {
    const r = await window.api.speedTest({ down: 10, up: withUpload ? 10 : 0 });
    const parts = [];
    if (r.latencyMs >= 0) parts.push(`延迟 ${r.latencyMs} ms`);
    if (r.download) parts.push(`下载 ${r.download.ok ? r.download.mbps + ' Mbps' : '失败'}`);
    if (r.upload) parts.push(`上传 ${r.upload.ok ? r.upload.mbps + ' Mbps' : '失败'}`);
    el.textContent = parts.join(' · ') + '（经 Cloudflare 端点，受代理与出口带宽影响）';
  } catch (e) {
    el.textContent = '测速失败';
  } finally {
    $('btnSpeedDown').disabled = false;
    $('btnSpeedBoth').disabled = false;
  }
}

async function loadPorts() {
  const box = $('nmPorts');
  try {
    const r = await window.api.netPorts();
    const tcp = (r && r.tcp) || [];
    if (!tcp.length) { box.innerHTML = '<div class="empty-tip">没有监听端口</div>'; return; }
    const uniq = [];
    const seen = new Set();
    tcp.sort((a, b) => a.port - b.port).forEach(x => {
      const k = x.port + '|' + x.pid;
      if (!seen.has(k)) { seen.add(k); uniq.push(x); }
    });
    box.innerHTML = uniq.slice(0, 30).map(x => `<div class="nm-dev" style="grid-template-columns:70px 1fr"><span class="ip">${x.port}</span><span class="st off">PID ${x.pid}</span></div>`).join('');
  } catch (e) {
    box.innerHTML = '<div class="empty-tip">读取失败</div>';
  }
}

async function loadWifi() {
  const el = $('nmWifi');
  el.textContent = '读取中…';
  try {
    const r = await window.api.netWifi();
    if (!r || !r.ok) { el.textContent = '未检测到无线网卡'; return; }
    const list = r.interfaces || [];
    if (!list.length) { el.textContent = '当前没有已连接的 Wi-Fi'; return; }
    el.textContent = list.map(i => `${i.ssid} · 信号 ${i.signal}% · ${i.rxMbps}/${i.txMbps} Mbps`).join('；');
  } catch (e) {
    el.textContent = '读取失败';
  }
}
/* ---------------- 绿盾驱动开关 ---------------- */
async function loadLdState() {
  try {
    const s = await window.api.ldStatus();
    const on = !!(s && s.enabled);
    $('setLd').checked = on;
    $('setLd').dataset.busy = '0';
  } catch (e) { /* ignore */ }
}

async function toggleLd(on) {
  const msg = on
    ? '将重新加载 LdMFilter 加密驱动并启动 5 个服务，继续？'
    : '关闭后加密文件将无法打开，正在编辑的文件可能丢失。\n确认要停止绿盾驱动吗？';
  if (!window.confirm(msg)) { $('setLd').checked = !on; return; }
  if (!on && !window.confirm('这是一个高风险操作，再确认一次：立即停止绿盾？')) {
    $('setLd').checked = true; return;
  }
  toast(on ? '正在启动绿盾…' : '正在停止绿盾…');
  try {
    const r = await window.api.ldCtl(on ? 'start' : 'stop');
    if (r && r.error === 'UAC_CANCELLED') { $('setLd').checked = !on; toast('已取消（需要管理员权限）', 'err'); return; }
    await loadLdState();
    toast(on ? '绿盾已启动' : '绿盾已停止', 'ok');
  } catch (e) {
    $('setLd').checked = !on;
    toast('操作失败：' + e.message, 'err');
  }
}
/* ---------------- 蓝屏修复 ---------------- */
async function loadBsod() {
  try {
    const d = await window.api.bsodScan();
    $('bsCount').textContent = (d.dumpCount || 0) + ' 次';
    $('bsDump').textContent = d.crashDumpEnabled === 0 ? '已关闭'
      : d.crashDumpEnabled === 1 ? '完整转储' : d.crashDumpEnabled === 2 ? '内核转储' : '小内存转储';
    $('bsReboot').textContent = d.autoReboot ? '已开启' : '已关闭';
    $('bsPagefile').textContent = d.pagefileGB ? d.pagefileGB + ' GB' : '未检测到';

    const box = $('bsChecks');
    box.innerHTML = '';
    (d.checks || []).forEach(c => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '120px 140px 1fr 52px 52px';
      row.style.gridTemplateColumns = '1fr 84px';
      const left = document.createElement('div');
      left.innerHTML = `<div style="font-size:12px;color:#1b2c42;font-weight:600">${c.name}</div>`
        + `<div style="font-size:10.5px;color:#93a3b8;margin-top:2px">${c.detail}</div>`;
      const right = document.createElement('div');
      right.style.textAlign = 'right';
      if (c.fixable) {
        const b = document.createElement('button');
        b.className = 'chip tiny';
        b.textContent = c.fixLabel || '修复';
        b.addEventListener('click', () => runBsodFix(c.id));
        right.appendChild(b);
      } else {
        const tag = document.createElement('span');
        tag.className = 'st ' + (c.status === 'ok' ? 'on' : 'off');
        tag.textContent = c.status === 'ok' ? '正常' : (c.status === 'err' ? '异常' : '提示');
        right.appendChild(tag);
      }
      row.append(left, right);
      box.appendChild(row);
    });

    const dl = $('bsDumps');
    dl.innerHTML = '';
    if (!d.dumps || !d.dumps.length) {
      dl.innerHTML = '<div class="empty-tip">没有蓝屏记录</div>';
    } else {
      d.dumps.forEach(x => {
        const row = document.createElement('div');
        row.className = 'nm-dev';
      row.style.gridTemplateColumns = '120px 140px 1fr 52px 52px';
        row.style.gridTemplateColumns = '140px 170px 1fr';
        row.innerHTML = `<span class="ip">${x.time}</span>`
          + `<span class="mac">${x.codeStr || '未解析'}</span>`
          + `<span class="st off" style="font-size:10.5px">${x.hint || ''}</span>`;
        dl.appendChild(row);
      });
    }
  } catch (e) {
    $('bsChecks').innerHTML = '<div class="empty-tip">检测失败</div>';
  }
}

const BSOD_TIPS = {
  'enable-dump': '将启用小内存转储并开启蓝屏后自动重启，继续？',
  'clear-dumps': '将删除所有蓝屏转储文件（无法恢复），继续？',
  'quick': '将启用崩溃转储 + 自动重启，并关闭快速启动（下次关机为完全关机）。继续？',
  'faststartup': '关闭快速启动后，下次关机将是完全关机（首次关机会稍慢）。继续？',
  'sfc': '将扫描并修复系统文件，可能需要 5–15 分钟，期间请勿关闭窗口。继续？',
  'chkdsk': '将以只读方式扫描文件系统，可能需要数分钟。继续？'
};

async function runBsodFix(id) {
  const action = (id === 'dump-off') ? 'enable-dump' : (id === 'dumps-left') ? 'clear-dumps' : id;
  if (!BSOD_TIPS[action]) return;
  if (!window.confirm(BSOD_TIPS[action])) return;
  const box = $('bsResult');
  box.style.display = 'block';
  box.textContent = action === 'sfc' || action === 'chkdsk'
    ? '正在执行，可能需要 5–15 分钟，请不要关闭窗口…'
    : '正在执行…';
  toast('正在执行…');
  try {
    const r = await window.api.bsodFix(action);
    if (r && r.error === 'UAC_CANCELLED') { toast('已取消（需要管理员权限）', 'err'); return; }
    box.textContent = (r && r.message) || '已执行';
    toast((r && r.message) || '已执行', r && r.ok ? 'ok' : 'err');
    if (r && r.status) {
      const d = r.status;
      $('bsCount').textContent = (d.dumpCount || 0) + ' 次';
    }
    loadBsod();
  } catch (e) { toast('执行失败：' + e.message, 'err'); }
}
async function doPortScan() {
  const target = ($('scanTarget').value || '').trim();
  if (!target) { toast('请先填写目标地址', 'err'); return; }
  const box = $('scanResult');
  box.innerHTML = '<div class="empty-tip">扫描中…</div>';
  $('btnPortScan').disabled = true;
  try {
    const r = await window.api.portScan({ target, full: $('scanMode').value === 'full' });
    if (!r || r.error) { box.innerHTML = '<div class="empty-tip">' + ((r && r.error) || '扫描失败') + '</div>'; return; }
    const rows = (r.results || []).filter(x => x.open && x.open.length);
    if (!rows.length) { box.innerHTML = '<div class="empty-tip">没有发现开放端口</div>'; return; }
    box.innerHTML = '';
    rows.forEach(h => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '120px 140px 1fr 52px 52px';
      row.style.gridTemplateColumns = '120px 1fr';
      row.innerHTML = `<span class="ip">${h.ip}</span><span class="st on" style="font-size:10.5px;word-break:break-all">${h.open.join(', ')}</span>`;
      box.appendChild(row);
    });
  } catch (e) { box.innerHTML = '<div class="empty-tip">扫描异常</div>'; }
  finally { $('btnPortScan').disabled = false; }
}

async function loadConns() {
  const box = $('connResult');
  box.innerHTML = '<div class="empty-tip">读取中…</div>';
  try {
    const r = await window.api.conns();
    const items = (r && r.items) || [];
    if (!items.length) { box.innerHTML = '<div class="empty-tip">没有活动连接</div>'; return; }
    box.innerHTML = '';
    items.slice(0, 40).forEach(x => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '120px 140px 1fr 52px 52px';
      row.style.gridTemplateColumns = '1fr 110px';
      row.innerHTML = `<span class="mac" style="font-size:10.5px">${x.local} → ${x.remote}</span>`
        + `<span class="st off" style="font-size:10.5px">${x.proc || x.pid}</span>`;
      box.appendChild(row);
    });
  } catch (e) { box.innerHTML = '<div class="empty-tip">读取失败</div>'; }
}
/* ---------------- 暴露面体检 ---------------- */
async function runVulnScan(ip) {
  const box = $('scanResult');
  box.innerHTML = `<div class="empty-tip">正在体检 ${ip}…</div>`;
  try {
    const r = await window.api.vulnScan(ip);
    if (!r || r.error) { box.innerHTML = '<div class="empty-tip">体检失败</div>'; return; }
    box.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'nm-dev';
    head.style.gridTemplateColumns = '1fr auto';
    head.innerHTML = `<span class="ip">${ip}</span><span class="st ${r.high ? 'off' : 'on'}" style="font-size:10.5px">高危 ${r.high} · 中危 ${r.medium} · 提示 ${r.info}</span>`;
    box.appendChild(head);

    if (!r.findings || !r.findings.length) {
      const ok = document.createElement('div');
      ok.className = 'empty-tip';
      ok.textContent = '未发现明显的暴露面问题';
      box.appendChild(ok);
      return;
    }
    r.findings.forEach(f => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '1fr';
      const color = f.severity === 'high' ? '#ef4444' : (f.severity === 'medium' ? '#f59e0b' : '#93a3b8');
      row.innerHTML = `<div style="font-size:11.5px;font-weight:600;color:${color}">${f.title}</div>`
        + `<div style="font-size:10.5px;color:#5b6b80;margin-top:2px">${f.detail}</div>`
        + `<div style="font-size:10.5px;color:#93a3b8;margin-top:2px">建议：${f.advice}</div>`;
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = '<div class="empty-tip">体检异常</div>';
  }
}

/* ---------------- 设备清单：导出 / 同步 / 定时 ---------------- */
async function exportDevices() {
  try {
    const r = await window.api.deviceExport('csv');
    if (r && r.ok) toast(`已导出 ${r.count} 台设备`, 'ok');
    else if (r && !r.cancelled) toast('导出失败', 'err');
  } catch (e) { toast('导出失败：' + e.message, 'err'); }
}

async function uploadDevices() {
  const url = window.prompt('WebDAV / HTTP PUT 地址（例如 https://dav.jianguoyun.com/dav/devices.json）');
  if (!url) return;
  const user = window.prompt('用户名（没有就留空）') || '';
  const pass = user ? (window.prompt('密码/应用密码') || '') : '';
  toast('正在上传…');
  try {
    const r = await window.api.deviceUpload({ url, user, pass });
    toast(r && r.ok ? '已同步到云端' : ('同步失败：' + ((r && r.error) || '未知错误')), r && r.ok ? 'ok' : 'err');
  } catch (e) { toast('同步失败：' + e.message, 'err'); }
}

async function initLanInterval() {
  try {
    const s = await window.api.getSettings();
    const v = String((s && s.netScanInterval) || 0);
    const sel = $('lanInterval');
    if ([...sel.options].some(o => o.value === v)) sel.value = v;
  } catch (e) {}
}
/* ---------------- 安全检查清单 ---------------- */
async function loadAudit() {
  try {
    const [d, s] = await Promise.all([window.api.secAudit(), window.api.getSettings()]);
    const manual = (s && s.secauditManual) || {};
    const items = (d && d.items) || [];
    const autos = items.filter(x => !x.manual);
    const manuels = items.filter(x => x.manual);
    const doneManual = manuels.filter(x => manual[x.id]).length;
    const todo = autos.filter(x => x.status !== 'ok').length;

    $('auScore').textContent = (d.score || 0) + ' 分';
    $('auAuto').textContent = (d.autoOk || 0) + ' / ' + (d.autoTotal || 0) + ' 通过';
    $('auTodo').textContent = todo + ' 项';
    $('auManual').textContent = doneManual + ' / ' + manuels.length;

    const box = $('auList');
    box.innerHTML = '';
    autos.forEach(x => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '1fr 64px';
      const color = x.status === 'ok' ? '#0d8a5f' : (x.status === 'err' ? '#ef4444' : (x.status === 'warn' ? '#f59e0b' : '#93a3b8'));
      row.innerHTML = `<div><div style="font-size:12px;font-weight:600;color:#1b2c42">${x.name}</div>`
        + `<div style="font-size:10.5px;color:#5b6b80;margin-top:2px">${x.detail}</div>`
        + `<div style="font-size:10.5px;color:#93a3b8;margin-top:2px">建议：${x.advice}</div></div>`
        + `<div style="text-align:right;font-size:10.5px;color:${color};font-weight:600">${x.status === 'ok' ? '正常' : (x.status === 'err' ? '风险' : (x.status === 'warn' ? '注意' : '提示'))}</div>`;
      box.appendChild(row);
    });

    const mb = $('auManualList');
    mb.innerHTML = '';
    manuels.forEach(x => {
      const row = document.createElement('div');
      row.className = 'nm-dev';
      row.style.gridTemplateColumns = '24px 1fr';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = !!manual[x.id];
      chk.addEventListener('change', async () => {
        const cur = Object.assign({}, manual, { [x.id]: chk.checked });
        manual[x.id] = chk.checked;
        await window.api.setSettings({ secauditManual: cur });
        loadAudit();
      });
      const info = document.createElement('div');
      info.innerHTML = `<div style="font-size:12px;font-weight:600;color:#1b2c42">${x.name}</div>`
        + `<div style="font-size:10.5px;color:#93a3b8;margin-top:2px">${x.advice}</div>`;
      row.append(chk, info);
      mb.appendChild(row);
    });
  } catch (e) {
    $('auList').innerHTML = '<div class="empty-tip">检查失败</div>';
  }
}
/* ---------------- 一键加固 ---------------- */
async function runHarden() {
  if (!window.confirm('将执行以下加固：\n\n1) 禁用 SMBv1（需重启）\n2) 停用 UPnP/SSDP 服务\n3) 仅在「公用网络」下阻断 TCP 445 入站（专用网络/局域网共享不受影响）\n4) 密码最小长度设为 8 位\n\n继续？')) return;
  toast('正在加固，请在 UAC 提示中允许…');
  try {
    const r = await window.api.harden('all');
    if (r && r.error === 'UAC_CANCELLED') { toast('已取消（需要管理员权限）', 'err'); return; }
    const lines = ((r && r.results) || []).map(x => (x.ok ? '✓ ' : '✗ ') + x.message);
    const text = lines.join('\n') || ((r && r.message) || '加固已执行');
    if (r && r.needsReboot) text.concat('\n\n部分项需重启后生效');
    toast(r && r.ok ? '加固完成' : '部分失败', r && r.ok ? 'ok' : 'err');
    window.alert(text + (r && r.needsReboot ? '\n\n注意：SMBv1 需重启后生效' : ''));
    loadAudit();
  } catch (e) { toast('加固失败：' + e.message, 'err'); }
}
/* ---------------- 系统（进程 / 服务） ---------------- */
const sysState = {
  tab: 'proc',
  procs: [], svcs: [],
  procLoaded: false, svcLoaded: false,
  loading: false,
  query: '',
  filter: 'all',
  sort: { key: 'memKB', dir: -1 },
  svcSort: { key: 'state', dir: -1 }
};

const SVC_STATE_TEXT = {
  running: '运行中', stopped: '已停止', 'start-pending': '启动中', 'stop-pending': '停止中',
  paused: '已暂停', 'pause-pending': '暂停中', 'continue-pending': '恢复中', unknown: '未知'
};
const SVC_STATE_RANK = { running: 0, 'start-pending': 1, 'stop-pending': 2, paused: 3, stopped: 4, unknown: 5 };
const SVC_START_TEXT = { auto: '自动', 'auto-delayed': '自动(延迟)', demand: '手动', disabled: '禁用', boot: '引导', system: '系统', unknown: '未知' };
const SVC_STOP_WARN = {
  Dnscache: '停止后域名解析会失败，网页可能打不开。',
  Dhcp: '停止后本机可能拿不到 IP 地址。',
  LanmanWorkstation: '停止后无法访问共享文件夹。',
  LanmanServer: '停止后别人无法访问本机共享。',
  WinHttpAutoProxySvc: '停止后依赖系统代理的程序会断网。',
  Spooler: '停止后无法打印。',
  Audiosrv: '停止后没有声音。'
};

function initSysView() {
  document.querySelectorAll('.sys-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === sysState.tab));
  renderSys();
  if (sysState.tab === 'proc' ? !sysState.procLoaded : !sysState.svcLoaded) loadSys(false);
}

function switchSysTab(tab) {
  if (sysState.tab === tab) return;
  sysState.tab = tab;
  sysState.filter = 'all';
  // 切 Tab 时清空搜索词（页码 / 排序保留在各自组件实例里，见实施清单 A9-03）
  resetSysSearch();
  const f = $('sysFilter');
  f.innerHTML = tab === 'proc'
    ? '<option value="all">全部</option><option value="user">用户进程</option><option value="system">系统进程</option>'
    : '<option value="all">全部</option><option value="running">运行中</option><option value="stopped">已停止</option><option value="driver">驱动</option>';
  f.value = 'all';
  $('sysSearch').placeholder = tab === 'proc' ? '搜索名称 / PID / 路径' : '搜索显示名 / 服务名';
  document.querySelectorAll('.sys-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  applySavedSysCols();
  renderSys();
  if (tab === 'proc' ? !sysState.procLoaded : !sysState.svcLoaded) loadSys(false);
}

async function loadSys(force) {
  if (sysState.loading) { sysState.pendingTab = sysState.tab; return; }
  const loadingTab = sysState.tab;
  sysState.loading = true;
  $('sysBusy').hidden = false;
  $('btnSysRefresh').disabled = true;
  try {
    if (sysState.tab === 'proc') {
      const r = await window.api.procList();
      if (!r || r.error) {
        toast('读取进程失败：' + ((r && (r.detail || r.error)) || '未知错误'), 'err');
        if (!sysState.procs.length) sysLoadFailed('proc', '读取失败，请重试');
        return;
      }
      sysState.procs = r.items || [];
      sysState.procLoaded = true;
    } else {
      const r = await window.api.svcList();
      if (!r || r.error) {
        toast('读取服务失败：' + ((r && (r.detail || r.error)) || '未知错误'), 'err');
        if (!sysState.svcs.length) sysLoadFailed('svc', '读取失败，请重试');
        return;
      }
      sysState.svcs = r.items || [];
      sysState.svcLoaded = true;
    }
    // 两个 Tab 的数量都同步（快速切页时另一个 Tab 的计数不应停在 0）
    $('procCount').textContent = sysState.procLoaded ? sysState.procs.length : '—';
    $('svcCount').textContent = sysState.svcLoaded ? sysState.svcs.length : '—';
    renderSys();
  } catch (e) {
    toast('读取失败：' + e.message, 'err');
  } finally {
    sysState.loading = false;
    $('sysBusy').hidden = true;
    $('btnSysRefresh').disabled = false;
    // 加载过程中用户切了 Tab：补加载一次，否则新 Tab 会一直停在"加载中…"
    if (sysState.tab !== loadingTab) loadSys(true);
  }
}

function renderSys() {
  const isProc = sysState.tab === 'proc';
  $('procTable').hidden = !isProc;
  $('svcTable').hidden = isProc;
  if (isProc) renderProcs(); else renderSvcs();
}

function sortSys(key) {
  const st = sysState.tab === 'proc' ? sysState.sort : sysState.svcSort;
  if (st.key === key) st.dir = -st.dir;
  else {
    st.key = key;
    st.dir = (key === 'memKB' || key === 'cpu' || key === 'pid') ? -1 : 1;
  }
  document.querySelectorAll('.sys-thead span.sortable').forEach(sp => sp.classList.toggle('sorted', sp.dataset.sort === st.key));
  renderSys();
}

/* —— 进程 / 服务：表格组件接线（A9-01..A9-07）—— */

/** 进程表列定义；操作列不参与排序（A9-04：按钮始终绑定当前行对象）。 */
const PROC_COLUMNS = [
  { key: 'name', label: '名称', type: 'string', sortable: true, render: procNameCell },
  { key: 'pid', label: 'PID', type: 'number', sortable: true, render: procPidCell },
  { key: 'user', label: '用户', type: 'string', sortable: true, render: procUserCell },
  { key: 'memKB', label: '内存', type: 'number', sortable: true, render: procMemCell },
  { key: 'cpu', label: 'CPU', type: 'number', sortable: true, render: procCpuCell },
  { key: 'path', label: '路径', type: 'string', sortable: false, render: procPathCell },
  { key: 'act', label: '操作', sortable: false, align: 'right', render: procActCell }
];

/** 服务表列定义。 */
const SVC_COLUMNS = [
  { key: 'display', label: '显示名', type: 'string', sortable: true, render: svcDisplayCell },
  { key: 'name', label: '服务名', type: 'string', sortable: true, render: svcNameCell },
  {
    key: 'state', label: '状态', type: 'number', sortable: true, render: svcStateCell,
    sortValue: (s) => (SVC_STATE_RANK[s.state] === undefined ? 9 : SVC_STATE_RANK[s.state])
  },
  { key: 'startType', label: '启动类型', type: 'string', sortable: false, render: svcStartCell },
  { key: 'pid', label: 'PID', type: 'number', sortable: true, render: svcPidCell },
  { key: 'act', label: '操作', sortable: false, align: 'right', render: svcActCell }
];

/** 懒挂载进程 / 服务表格；组件缺失或回滚模式下返回 null。 */
function ensureSysTable(kind) {
  const cached = tableState[kind];
  if (cached) return cached;
  const api = widgetApi();
  if (!useWidgets() || !api) return null;
  const isProc = kind === 'proc';
  const ctrl = api.mount($(isProc ? 'procTable' : 'svcTable'), {
    columns: isProc ? PROC_COLUMNS : SVC_COLUMNS,
    rows: [],
    pageSize: 20,
    headSelector: '.sys-thead',
    bodySelector: '.sys-rows',
    rowClass: isProc ? 'sys-row proc' : 'sys-row svc',
    emptyText: isProc ? '加载中…' : '切换到「服务」后加载',
    // 默认排序：进程按内存倒序（沿用旧默认），服务按状态（运行中在前）
    sortKey: isProc ? 'memKB' : 'state',
    sortDir: isProc ? 'desc' : 'asc',
    searchText: isProc
      ? (p) => [p.name, p.pid, p.path || '', p.user || ''].join(' ')
      : (s) => [s.display, s.name, s.desc || ''].join(' ')
  });
  tableState[kind] = ctrl;
  ctrl.setQuery(sysState.query);
  return ctrl;
}

/** 加载失败：组件模式下只改空态文案，不要直接写 innerHTML（会绕过组件状态） */
function sysLoadFailed(kind, text) {
  const ctrl = useWidgets() ? ensureSysTable(kind) : null;
  if (ctrl) {
    ctrl.setEmptyText(text);
    ctrl.setRows([]);
    return;
  }
  const box = kind === 'proc' ? $('procRows') : $('svcRows');
  if (box) box.innerHTML = '<div class="empty-tip">' + text + '</div>';
}

/** 清空搜索词（切换 Tab 时调用）：外部输入框与两个组件保持一致。 */
function resetSysSearch() {
  sysState.query = '';
  const box = $('sysSearch');
  if (box) box.value = '';
  ['proc', 'svc'].forEach((kind) => {
    const ctrl = tableState[kind];
    if (ctrl) ctrl.setQuery('');
  });
}

/** 下拉框（用户/系统、运行中/已停止/驱动）分流；文本搜索在组件内做（带 300ms 防抖）。 */
function procsForDisplay(applyQuery) {
  const q = applyQuery ? String(sysState.query || '').toLowerCase() : '';
  const f = sysState.filter;
  return sysState.procs.filter((p) => {
    if (f === 'user' && p.session === 0) return false;
    if (f === 'system' && p.session !== 0) return false;
    if (!q) return true;
    const hay = (p.name + ' ' + p.pid + ' ' + (p.path || '') + ' ' + (p.user || '')).toLowerCase();
    return hay.indexOf(q) >= 0;
  });
}

function renderProcs() {
  $('procCount').textContent = sysState.procs.length;
  const hint = $('sysHint');
  if (hint.lastChild && hint.lastChild.nodeType === 3) {
    hint.lastChild.textContent = ` 共 ${sysState.procs.length} 个进程；结束进程属于高危操作，请先确认没有未保存的数据`;
  }

  const ctrl = useWidgets() ? ensureSysTable('proc') : null;
  if (ctrl) {
    ctrl.setEmptyText(sysState.procLoaded ? '暂无数据' : '加载中…');
    ctrl.setRows(procsForDisplay(false));
    return;
  }

  // —— 旧渲染（?legacy-table=1 回滚 / 组件缺失）——
  const rows = procsForDisplay(true);
  const { key, dir } = sysState.sort;
  rows.sort((a, b) => {
    const va = a[key], vb = b[key];
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va || '').localeCompare(String(vb || '')) * dir;
  });

  const box = $('procRows');
  box.innerHTML = '';
  if (!rows.length) {
    box.innerHTML = '<div class="empty-tip">' + (sysState.procLoaded ? '没有匹配的进程' : '加载中…') + '</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  const limit = Math.min(rows.length, 800);
  for (let i = 0; i < limit; i++) frag.appendChild(procRowEl(rows[i]));
  box.appendChild(frag);
  if (rows.length > limit) {
    const more = document.createElement('div');
    more.className = 'empty-tip';
    more.style.height = '44px';
    more.textContent = `仅显示前 ${limit} 项，请用搜索缩小范围`;
    box.appendChild(more);
  }
}

/** 旧渲染路径：按列定义拼出一整行（与组件模式共用同一批单元格构造器）。 */
function procRowEl(p) {
  const row = document.createElement('div');
  row.className = 'sys-row proc';
  PROC_COLUMNS.forEach((col) => row.appendChild(col.render(p)));
  return row;
}

function procNameCell(p) {
  const name = cellDiv('cell name');
  name.textContent = p.name || ('PID ' + p.pid);
  name.title = (p.path || p.name || '') + (p.start ? '\n启动于 ' + p.start : '');
  return name;
}

function procPidCell(p) {
  const pid = cellDiv('cell muted');
  pid.textContent = p.pid;
  return pid;
}

function procUserCell(p) {
  const user = cellDiv('cell muted');
  user.textContent = (p.user || '—').replace(/^[^\\]+\\/, '');
  user.title = p.user || '';
  return user;
}

function procMemCell(p) {
  const mem = cellDiv('cell muted');
  mem.textContent = fmtSize((p.memKB || 0) * 1024);
  return mem;
}

function procCpuCell(p) {
  const cpu = cellDiv('cell muted');
  cpu.textContent = (p.cpu ? p.cpu.toFixed(1) : '0') + '%';
  return cpu;
}

function procPathCell(p) {
  const path = cellDiv('cell path');
  path.textContent = p.path || '—';
  path.title = p.path || (p.denied ? '需要管理员权限才能读取路径' : '');
  return path;
}

function procActCell(p) {
  const act = cellDiv('cell act');
  const btn = document.createElement('button');
  btn.className = 'btn ghost tiny danger';
  btn.textContent = '结束';
  btn.disabled = !!(p.protected || p.pid <= 4);
  if (p.protected) btn.title = '系统关键进程，已禁止结束';
  else if (p.denied) btn.title = '普通权限下读不到该进程的路径，结束时会自动请求管理员权限';
  btn.addEventListener('click', () => killProc(p));
  act.appendChild(btn);
  return act;
}

async function killProc(p) {
  if (p.protected || p.pid <= 4) { toast('该进程受系统保护，已拒绝', 'err'); return; }
  if (!window.confirm(`结束进程「${p.name}」（PID ${p.pid}）？\n\n未保存的数据会丢失；系统关键进程会被后端拒绝。`)) return;
  try {
    const r = await window.api.procKill(p.pid);
    if (r && r.ok) toast(`已结束 ${r.name || p.name}`, 'ok');
    else if (r && r.error === 'UAC_CANCELLED') toast('已取消（需要管理员权限）', 'err');
    else toast('结束失败：' + ((r && (r.detail || r.error)) || '未知错误'), 'err');
  } catch (e) {
    toast('结束失败：' + e.message, 'err');
  }
  loadSys(true);
}

/** 服务下拉框分流；文本搜索在组件内做（带 300ms 防抖）。 */
function svcsForDisplay(applyQuery) {
  const q = applyQuery ? String(sysState.query || '').toLowerCase() : '';
  const f = sysState.filter;
  return sysState.svcs.filter((s) => {
    if (f === 'running' && s.state !== 'running') return false;
    if (f === 'stopped' && s.state !== 'stopped') return false;
    if (f === 'driver' && s.type !== 'kernel-driver' && s.type !== 'fs-driver') return false;
    if (!q) return true;
    return (s.display + ' ' + s.name + ' ' + (s.desc || '')).toLowerCase().indexOf(q) >= 0;
  });
}

function renderSvcs() {
  $('svcCount').textContent = sysState.svcs.length;
  const hint = $('sysHint');
  if (hint.lastChild && hint.lastChild.nodeType === 3) {
    hint.lastChild.textContent = ` 共 ${sysState.svcs.length} 个服务（含驱动）；改动启动类型会影响开机行为`;
  }

  const ctrl = useWidgets() ? ensureSysTable('svc') : null;
  if (ctrl) {
    ctrl.setEmptyText(sysState.svcLoaded ? '暂无数据' : '加载中…');
    ctrl.setRows(svcsForDisplay(false));
    return;
  }

  // —— 旧渲染（?legacy-table=1 回滚 / 组件缺失）——
  const rows = svcsForDisplay(true);
  const { key, dir } = sysState.svcSort;
  rows.sort((a, b) => {
    if (key === 'state') return ((SVC_STATE_RANK[a.state] || 9) - (SVC_STATE_RANK[b.state] || 9)) * dir;
    if (key === 'pid') return ((a.pid || 0) - (b.pid || 0)) * dir;
    return String(a[key] || '').localeCompare(String(b[key] || '')) * dir;
  });

  const box = $('svcRows');
  box.innerHTML = '';
  if (!rows.length) {
    box.innerHTML = '<div class="empty-tip">' + (sysState.svcLoaded ? '没有匹配的服务' : '加载中…') + '</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  const limit = Math.min(rows.length, 800);
  for (let i = 0; i < limit; i++) frag.appendChild(svcRowEl(rows[i]));
  box.appendChild(frag);
  if (rows.length > limit) {
    const more = document.createElement('div');
    more.className = 'empty-tip';
    more.style.height = '44px';
    more.textContent = `仅显示前 ${limit} 项，请用搜索缩小范围`;
    box.appendChild(more);
  }
}

/** 旧渲染路径：按列定义拼出一整行（与组件模式共用同一批单元格构造器）。 */
function svcRowEl(s) {
  const row = document.createElement('div');
  row.className = 'sys-row svc';
  SVC_COLUMNS.forEach((col) => row.appendChild(col.render(s)));
  return row;
}

function svcDisplayCell(s) {
  const disp = cellDiv('cell');
  const t = document.createElement('div');
  t.className = 'name';
  t.textContent = s.display || s.name;
  disp.appendChild(t);
  if (s.desc) {
    const d = document.createElement('div');
    d.className = 'sub';
    d.textContent = s.desc;
    d.title = s.desc;
    disp.appendChild(d);
  }
  return disp;
}

function svcNameCell(s) {
  const nm = cellDiv('cell muted');
  nm.style.fontFamily = 'Consolas, monospace';
  nm.textContent = s.name;
  nm.title = s.name;
  return nm;
}

function svcStateCell(s) {
  const st = cellDiv('cell st');
  const dot = document.createElement('span');
  dot.className = 'sec-dot ' + (s.state === 'running' ? 'on' : (s.state === 'stopped' ? 'off' : 'warn'));
  const stTxt = document.createElement('span');
  stTxt.textContent = SVC_STATE_TEXT[s.state] || s.state;
  st.append(dot, stTxt);
  return st;
}

function svcStartCell(s) {
  const startCell = cellDiv('cell');
  const sel = document.createElement('select');
  sel.className = 'sel';
  sel.style.cssText = 'font-size:11px;padding:3px 6px;border-radius:7px';
  ['auto', 'auto-delayed', 'demand', 'disabled'].forEach(v => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = SVC_START_TEXT[v];
    if (s.startType === v) o.selected = true;
    sel.appendChild(o);
  });
  if (s.startType === 'boot' || s.startType === 'system' || s.startType === 'unknown') {
    const o = document.createElement('option');
    o.value = s.startType;
    o.textContent = SVC_START_TEXT[s.startType] || s.startType;
    o.selected = true;
    sel.appendChild(o);
  }
  sel.disabled = !!s.protected;
  sel.addEventListener('change', () => changeSvcStartType(s, sel));
  startCell.appendChild(sel);
  return startCell;
}

function svcPidCell(s) {
  const pid = cellDiv('cell muted');
  pid.textContent = s.pid ? s.pid : '—';
  return pid;
}

function svcActCell(s) {
  const act = cellDiv('cell act');
  const running = s.state === 'running';
  if (running) {
    act.appendChild(svcBtn('重启', s, 'restart', s.protected));
    act.appendChild(svcBtn('停止', s, 'stop', s.protected || !s.canStop));
  } else {
    act.appendChild(svcBtn('启动', s, 'start', s.protected));
  }
  return act;
}

function svcBtn(label, s, action, disabled) {
  const b = document.createElement('button');
  b.className = 'btn ghost tiny' + (action === 'stop' ? ' danger' : '');
  b.textContent = label;
  b.disabled = !!disabled;
  if (disabled && s.protected) b.title = '该服务受保护，已禁止操作';
  b.addEventListener('click', () => svcAction(s, action));
  return b;
}

async function svcAction(s, action) {
  const verb = action === 'start' ? '启动' : (action === 'stop' ? '停止' : '重启');
  const warn = action === 'stop' ? (SVC_STOP_WARN[s.name] || '') : '';
  if (!window.confirm(`确定${verb}服务「${s.display || s.name}」？${warn ? '\n\n' + warn : ''}`)) return;
  if (await runSvcCtl(`${action}:${s.name}`, verb)) loadSys(true);
}

async function changeSvcStartType(s, sel) {
  const want = sel.value;
  if (want === s.startType) return;
  const label = SVC_START_TEXT[want] || want;
  const extra = want === 'disabled' ? '\n\n设为「禁用」后，重启电脑该服务不会自动运行，依赖它的功能可能失效。' : '';
  if (!window.confirm(`把服务「${s.display || s.name}」的启动类型改为「${label}」？${extra}`)) {
    sel.value = s.startType;
    return;
  }
  if (!await runSvcCtl(`starttype:${s.name}=${want}`, '修改启动类型')) {
    sel.value = s.startType;
    return;
  }
  loadSys(true);
}

async function runSvcCtl(spec, label) {
  toast('正在' + label + '，如弹出 UAC 请允许…');
  try {
    const r = await window.api.svcCtl(spec);
    if (!r) { toast(label + '失败', 'err'); return false; }
    if (r.error === 'UAC_CANCELLED') { toast('已取消（需要管理员权限）', 'err'); return false; }
    if (r.error) { toast(label + '失败：' + (r.detail || r.error), 'err'); return false; }
    const steps = r.steps || [];
    const bad = steps.filter(x => !x.ok);
    if (bad.length) toast(bad.map(x => `${x.target}：${x.msg}`).join('；'), 'err');
    else toast(`${label}完成：${steps.map(x => x.target).join('、')}`, 'ok');
    return bad.length === 0;
  } catch (e) {
    toast(label + '失败：' + e.message, 'err');
    return false;
  }
}

/* ---------------- 系统表：列宽自适应 + 可拖拽调整 ---------------- */
const SYS_COLS = {
  proc: { table: 'procTable', head: '.sys-thead.proc', count: 7 },
  svc: { table: 'svcTable', head: '.sys-thead.svc', count: 6 }
};

function applySavedSysCols() {
  const saved = (state.settings && state.settings.sysCols) || {};
  Object.keys(SYS_COLS).forEach((key) => {
    const def = SYS_COLS[key];
    const el = $(def.table);
    if (!el) return;
    const arr = saved[key];
    if (!Array.isArray(arr) || arr.length !== def.count) {
      el.style.removeProperty('--sys-cols-' + key);
      return;
    }
    // 存的是"比例"：除最后一列（操作）保持固定像素外，其余按 fr 分配。
    // 这样用户拖过列宽后，窗口再放大/缩小仍然铺满，而不是留下一条空白。
    const parts = arr.map((w, i) => {
      if (i === def.count - 1) return Math.max(72, Math.round(w)) + 'px';
      return 'minmax(40px, ' + Math.max(1, Math.round(w)) + 'fr)';
    });
    el.style.setProperty('--sys-cols-' + key, parts.join(' '));
  });
}

function initColResize() {
  Object.keys(SYS_COLS).forEach((key) => {
    const def = SYS_COLS[key];
    const table = $(def.table);
    if (!table || table.dataset.colsReady) return;
    const head = table.querySelector(def.head);
    if (!head) return;
    table.dataset.colsReady = '1';
    Array.from(head.children).forEach((cell, index) => {
      if (index === def.count - 1) return;          // 最后一列（操作）不参与拉伸
      const grip = document.createElement('span');
      grip.className = 'col-resizer';
      grip.title = '拖动调整列宽 · 双击恢复自适应';
      cell.appendChild(grip);
      grip.addEventListener('mousedown', (e) => beginColDrag(e, key, def, table, head, index, grip));
      grip.addEventListener('click', (e) => e.stopPropagation());
      grip.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        resetSysCols(key, table);
      });
    });
  });
}

function beginColDrag(ev, key, def, table, head, index, grip) {
  ev.preventDefault();
  ev.stopPropagation();
  const cells = Array.from(head.children);
  const widths = cells.map(c => Math.round(c.getBoundingClientRect().width));
  const startX = ev.clientX;
  const startW = widths[index];
  grip.classList.add('dragging');
  document.body.classList.add('col-resizing');

  const apply = (list) => {
    table.style.setProperty('--sys-cols-' + key, list.map(w => Math.max(36, Math.round(w)) + 'px').join(' '));
  };

  // 拖动时分两种：中间列从右侧相邻列借宽度（总宽不变）；最后一列只能在剩余空间里长
  const n = widths.length;
  const onMove = (e) => {
    let d = e.clientX - startX;
    if (index < n - 2) {
      const maxGrow = widths[index + 1] - 40;
      d = Math.max(-(widths[index] - 40), Math.min(maxGrow, d));
      const next = widths.slice();
      next[index] = widths[index] + d;
      next[index + 1] = widths[index + 1] - d;
      apply(next);
    } else {
      const available = (table.clientWidth || 1) - 28 - 10 * (n - 1);
      const others = widths.slice(0, index).reduce((a, b) => a + b, 0) + widths[n - 1];
      const maxW = Math.max(40, available - others);
      d = Math.max(-(widths[index] - 40), Math.min(maxW - widths[index], d));
      const next = widths.slice();
      next[index] = widths[index] + d;
      apply(next);
    }
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    grip.classList.remove('dragging');
    document.body.classList.remove('col-resizing');
    saveSysCols(key, Array.from(head.children).map(c => Math.round(c.getBoundingClientRect().width)));
    applySavedSysCols();   // 把像素宽度换算成比例，窗口变化时继续自适应
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function saveSysCols(key, widths) {
  const cur = Object.assign({}, (state.settings && state.settings.sysCols) || {});
  cur[key] = widths;
  state.settings.sysCols = cur;
  try { window.api.setSettings({ sysCols: cur }); } catch (e) {}
}

function resetSysCols(key, table) {
  table.style.removeProperty('--sys-cols-' + key);
  const cur = Object.assign({}, (state.settings && state.settings.sysCols) || {});
  delete cur[key];
  state.settings.sysCols = cur;
  try { window.api.setSettings({ sysCols: cur }); } catch (e) {}
  toast('已恢复自适应列宽', 'ok');
}

/* ---------------- 共享（SMB） ---------------- */
const shareState = { status: null, tab: 'shares', busy: false };

function initShareView() {
  if (!shareState.status && !shareState.busy) loadShare();
  else renderShareAll();
}

async function loadShare() {
  if (shareState.busy) return;
  shareState.busy = true;
  if (!widgetLoadingText('share', '读取中…')) $('shareRows').innerHTML = '<div class="empty-tip">读取中…</div>';
  try {
    const s = await window.api.smbStatus();
    if (!s || s.error) {
      toast('读取共享状态失败：' + ((s && s.error) || '未知'), 'err');
      if (!widgetLoadingText('share', '读取失败')) $('shareRows').innerHTML = '<div class="empty-tip">读取失败</div>';
      return;
    }
    shareState.status = s;
    renderShareAll();
  } catch (e) {
    toast('读取失败：' + e.message, 'err');
  } finally { shareState.busy = false; }
}

function renderShareAll() {
  const s = shareState.status;
  if (!s) return;
  const svc = (s.services || []).find(x => x.name === 'LanmanServer') || {};
  $('smbSvc').textContent = svc.status === 'Running' ? '运行中' : (svc.status || '—');
  $('smbSvc').style.color = svc.status === 'Running' ? '#0d8a5f' : '#c0392f';
  $('smbSvcSub').textContent = 'LanmanServer · ' + ((s.services || []).map(x => x.name + '=' + x.status).join(' / ') || '—');

  // 三态：null = 查询失败/未知（不能显示成"关"或"未监听"）
  const tri = (v, t, f, u) => (v === null || v === undefined ? (u || '未知') : (v ? t : f));
  const fw = (s.blockRules || []);
  $('smbFw').textContent = (s.port445 === null || s.port445 === undefined) ? '445 未知' : (s.port445 > 0 ? '445 监听' : '445 未监听');
  $('smbFw').style.color = (s.port445 === null || s.port445 === undefined) ? '#b26a00' : (s.port445 > 0 ? '#0d8a5f' : '#c0392f');
  $('smbFwSub').textContent = (s.blockRules === null || s.blockRules === undefined)
    ? '防火墙规则查询失败（未知）'
    : (fw.length
      ? '存在阻断规则：' + fw.map(r => r.profile).join(',')
      : '无自定义阻断 · SMB-In 放行 ' + ((s.allowRules || []).filter(r => r.enabled).length) + ' 条');

  $('smbProto').textContent = 'SMB1 ' + tri(s.server && s.server.smb1, '开', '关') + ' · SMB2+ ' + tri(s.server && s.server.smb2, '开', '关');
  $('smbProtoSub').textContent = '签名 ' + tri(s.server && s.server.signing, '必需', '可选') + ' · 加密 ' + tri(s.server && s.server.encrypt, '开', '关');

  const nets = (s.networks || []).map(n => n.name + '=' + (n.category === 'Private' ? '专用' : n.category === 'Public' ? '公用' : n.category));
  $('smbNet').textContent = (s.networks && s.networks[0] ? (s.networks[0].category === 'Private' ? '专用网络' : s.networks[0].category) : '—');
  $('smbNetSub').textContent = s.computer + ' · ' + (s.ipv4 || []).join(' / ');

  $('shareCount').textContent = (s.shares || []).length;
  $('sessCount').textContent = (s.sessions || []).length;
  renderShareTab();
}

function switchShareTab(tab) {
  shareState.tab = tab;
  document.querySelectorAll('#view-share .share-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  renderShareTab();
}

function renderShareTab() {
  const s = shareState.status || {};
  const tab = shareState.tab;
  $('shareTable').hidden = tab !== 'shares';
  $('sessTable').hidden = tab !== 'sessions';
  $('fileTable').hidden = tab !== 'sessions';
  $('diagTable').hidden = tab !== 'diag';
  $('testTable').hidden = tab !== 'test';
  $('prnTable').hidden = tab !== 'printers';
  if (tab === 'shares') renderShares(s);
  else if (tab === 'sessions') { renderSessions(s); renderOpenFiles(s); }
  else if (tab === 'test') renderSmbTest();
  else if (tab === 'printers') { if (!printerState.data) loadPrinters(); else renderPrinters(); }
  else renderDiag(s);
}

function sharePath(name) {
  const ip = ((shareState.status && shareState.status.ipv4) || []).find(x => x.startsWith('192.') || x.startsWith('10.')) || ((shareState.status && shareState.status.ipv4) || [])[0] || '127.0.0.1';
  return '\\\\' + ip + '\\' + name;
}

/* ---- 共享列表：新表格组件（?legacy-table=1 或组件缺失时走下面的旧渲染） ---- */
const SHARE_COLUMNS = [
  { key: 'name', label: '共享名', sortable: true, render: shareNameCell },
  { key: 'path', label: '本地路径', sortable: false, render: sharePathCell },
  { key: 'type', label: '类型', sortable: false, render: shareTypeCell },
  { key: 'acl', label: '共享权限', sortable: false, render: shareAclCell },
  { key: 'users', label: '会话', type: 'number', sortable: true, render: shareUsersCell },
  { key: 'act', label: '操作', sortable: false, align: 'right', render: shareActCell }
];

function shareNameCell(sh) {
  const nm = cellDiv('cell name');
  nm.textContent = sh.name || '';
  nm.title = sharePath(sh.name);
  return nm;
}

function sharePathCell(sh) {
  const path = cellDiv('cell path');
  path.textContent = sh.path || '—';
  path.title = sh.path || '';
  return path;
}

function shareTypeCell(sh) {
  const type = cellDiv('cell');
  const badge = document.createElement('span');
  badge.className = 'share-badge' + (sh.hidden ? ' hid' : '');
  badge.textContent = sh.hidden ? '隐藏 $' : '普通';
  type.appendChild(badge);
  return type;
}

/** 共享权限：逐行 textNode 拼，账号名不进 innerHTML。 */
function shareAclCell(sh) {
  const acl = cellDiv('cell acl');
  const list = Array.isArray(sh.access) ? sh.access : [];
  if (!list.length) { acl.textContent = '—'; return acl; }
  list.forEach((a, i) => {
    if (i) acl.appendChild(document.createElement('br'));
    const account = document.createElement('i');
    account.textContent = (a && a.account) || '—';
    acl.append(account, document.createTextNode('=' + ((a && a.right) || '')));
  });
  return acl;
}

function shareUsersCell(sh) {
  const sess = cellDiv('cell muted');
  sess.textContent = String(sh.users || 0);
  return sess;
}

function shareActCell(sh) {
  const act = cellDiv('cell act');
  act.appendChild(tinyBtn('复制路径', () => copySharePath(sh.name)));
  act.appendChild(tinyBtn('打开', () => window.api.openPath(sh.path)));
  if (!sh.hidden) act.appendChild(tinyBtn('删除', () => deleteShare(sh.name), true));
  return act;
}

/** 懒挂载共享表格；组件缺失或回滚模式下返回 null。 */
function ensureShareTable() {
  if (tableState.share) return tableState.share;
  const api = widgetApi();
  if (!useWidgets() || !api) return null;
  tableState.share = api.mount($('shareTable'), {
    columns: SHARE_COLUMNS,
    rows: [],
    pageSize: 20,
    headSelector: '.sys-thead',
    bodySelector: '#shareRows',
    rowClass: 'sys-row share',
    emptyText: '暂无数据',
    filter: { placeholder: '筛选共享名 / 路径 / 权限' },
    searchText: (sh) => [
      sh.name, sh.path || '', sh.hidden ? '隐藏' : '普通',
      (Array.isArray(sh.access) ? sh.access : []).map(x => (x.account || '') + '=' + (x.right || '')).join(' ')
    ].join(' ')
  });
  return tableState.share;
}

function renderShares(s) {
  const shares = (s && s.shares) || [];
  if (useWidgets()) {
    const ctrl = ensureShareTable();
    if (ctrl) {
      ctrl.setEmptyText('暂无数据');
      ctrl.setRows(shares);
      return;
    }
  }

  // —— 旧渲染（?legacy-table=1 回滚 / 组件缺失），保持原样 ——
  const box = $('shareRows');
  box.innerHTML = '';
  if (!shares.length) { box.innerHTML = '<div class="empty-tip">没有共享</div>'; return; }
  const frag = document.createDocumentFragment();
  shares.forEach(sh => {
    const row = document.createElement('div');
    row.className = 'sys-row share';

    const nm = document.createElement('div');
    nm.className = 'cell name';
    nm.textContent = sh.name;
    nm.title = sharePath(sh.name);
    row.appendChild(nm);

    const path = document.createElement('div');
    path.className = 'cell path';
    path.textContent = sh.path || '—';
    path.title = sh.path || '';
    row.appendChild(path);

    const type = document.createElement('div');
    type.className = 'cell';
    const badge = document.createElement('span');
    badge.className = 'share-badge' + (sh.hidden ? ' hid' : '');
    badge.textContent = sh.hidden ? '隐藏 $' : '普通';
    type.appendChild(badge);
    row.appendChild(type);

    const acl = document.createElement('div');
    acl.className = 'cell acl';
    acl.innerHTML = (sh.access || []).map(a => '<i>' + escapeHtml(a.account) + '</i>=' + a.right).join('<br>') || '—';
    row.appendChild(acl);

    const sess = document.createElement('div');
    sess.className = 'cell muted';
    sess.textContent = sh.users || 0;
    row.appendChild(sess);

    const act = document.createElement('div');
    act.className = 'cell act';
    act.appendChild(tinyBtn('复制路径', () => copySharePath(sh.name)));
    act.appendChild(tinyBtn('打开', () => window.api.openPath(sh.path)));
    if (!sh.hidden) act.appendChild(tinyBtn('删除', () => deleteShare(sh.name), true));
    row.appendChild(act);

    frag.appendChild(row);
  });
  box.appendChild(frag);
}

/* ---- 会话列表：新表格组件 ---- */
const SESS_COLUMNS = [
  { key: 'client', label: '客户端', sortable: true, render: sessClientCell },
  { key: 'user', label: '用户', sortable: true, render: sessUserCell },
  { key: 'ip', label: 'IP', sortable: true, render: sessIpCell },
  { key: 'opens', label: '打开数', type: 'number', sortable: true, render: sessOpensCell },
  { key: 'secs', label: '时长', type: 'number', sortable: true, render: sessSecsCell },
  { key: 'act', label: '操作', sortable: false, align: 'right', render: sessActCell }
];

function sessClientCell(x) {
  const d = cellDiv('cell');
  d.textContent = x.client || '—';
  return d;
}

function sessUserCell(x) {
  const d = cellDiv('cell');
  d.textContent = x.user || '—';
  return d;
}

function sessIpCell(x) {
  const d = cellDiv('cell muted');
  d.textContent = x.ip || '—';
  return d;
}

function sessOpensCell(x) {
  const d = cellDiv('cell muted');
  d.textContent = String(x.opens || 0);
  return d;
}

function sessSecsCell(x) {
  const d = cellDiv('cell muted');
  d.textContent = (x.secs || 0) + 's';
  return d;
}

function sessActCell(x) {
  const act = cellDiv('cell act');
  act.appendChild(tinyBtn('断开', () => closeSession(x.client), true));
  return act;
}

/** 懒挂载会话表格；组件缺失或回滚模式下返回 null。 */
function ensureSessTable() {
  if (tableState.sess) return tableState.sess;
  const api = widgetApi();
  if (!useWidgets() || !api) return null;
  tableState.sess = api.mount($('sessTable'), {
    columns: SESS_COLUMNS,
    rows: [],
    pageSize: 20,
    headSelector: '.sys-thead',
    bodySelector: '#sessRows',
    rowClass: 'sys-row sess',
    emptyText: '暂无数据',
    filter: { placeholder: '筛选客户端 / 用户 / IP' },
    searchText: (x) => [x.client || '', x.user || '', x.ip || '', x.opens || 0, (x.secs || 0) + 's'].join(' ')
  });
  return tableState.sess;
}

function renderSessions(s) {
  const list = (s && s.sessions) || [];
  if (useWidgets()) {
    const ctrl = ensureSessTable();
    if (ctrl) {
      ctrl.setEmptyText('暂无数据');
      ctrl.setRows(list);
      return;
    }
  }

  // —— 旧渲染（?legacy-table=1 回滚 / 组件缺失），保持原样 ——
  const box = $('sessRows');
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="empty-tip">当前没有客户端连接（需要管理员权限才能看到）</div>'; return; }
  const frag = document.createDocumentFragment();
  list.forEach(x => {
    const row = document.createElement('div');
    row.className = 'sys-row sess';
    [x.client || '—', x.user || '—', x.ip || '—', String(x.opens || 0), (x.secs || 0) + 's'].forEach((v, i) => {
      const d = document.createElement('div');
      d.className = 'cell' + (i > 1 ? ' muted' : '');
      d.textContent = v;
      row.appendChild(d);
    });
    const act = document.createElement('div');
    act.className = 'cell act';
    act.appendChild(tinyBtn('断开', () => closeSession(x.client), true));
    row.appendChild(act);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

/* ---- 打开的文件：新表格组件 ---- */
const FILE_COLUMNS = [
  { key: 'path', label: '文件路径', sortable: true, render: filePathCell },
  { key: 'user', label: '用户', sortable: true, render: fileUserCell },
  { key: 'client', label: '客户端', sortable: true, render: fileClientCell },
  { key: 'act', label: '操作', sortable: false, align: 'right', render: fileActCell }
];

function filePathCell(f) {
  const p = cellDiv('cell path');
  p.textContent = f.path || '—';
  p.title = f.path || '';
  return p;
}

function fileUserCell(f) {
  const d = cellDiv('cell muted');
  d.textContent = f.user || '—';
  return d;
}

function fileClientCell(f) {
  const d = cellDiv('cell muted');
  d.textContent = f.client || '—';
  return d;
}

function fileActCell(f) {
  const act = cellDiv('cell act');
  act.appendChild(tinyBtn('关闭', () => closeOpenFile(f.id), true));
  return act;
}

/** 懒挂载「打开的文件」表格；组件缺失或回滚模式下返回 null。 */
function ensureFileTable() {
  if (tableState.file) return tableState.file;
  const api = widgetApi();
  if (!useWidgets() || !api) return null;
  tableState.file = api.mount($('fileTable'), {
    columns: FILE_COLUMNS,
    rows: [],
    pageSize: 20,
    headSelector: '.sys-thead',
    bodySelector: '#fileRows',
    rowClass: 'sys-row file',
    emptyText: '暂无数据',
    filter: { placeholder: '筛选路径 / 用户 / 客户端' },
    searchText: (f) => [f.path || '', f.user || '', f.client || ''].join(' ')
  });
  return tableState.file;
}

function renderOpenFiles(s) {
  const list = (s && s.openFiles) || [];
  if (useWidgets()) {
    const ctrl = ensureFileTable();
    if (ctrl) {
      ctrl.setEmptyText('暂无数据');
      ctrl.setRows(list);
      return;
    }
  }

  // —— 旧渲染（?legacy-table=1 回滚 / 组件缺失），保持原样 ——
  const box = $('fileRows');
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="empty-tip">没有打开的文件</div>'; return; }
  const frag = document.createDocumentFragment();
  list.forEach(f => {
    const row = document.createElement('div');
    row.className = 'sys-row file';
    const p = document.createElement('div');
    p.className = 'cell path';
    p.textContent = f.path;
    p.title = f.path;
    row.appendChild(p);
    [f.user || '—', f.client || '—'].forEach(v => {
      const d = document.createElement('div'); d.className = 'cell muted'; d.textContent = v; row.appendChild(d);
    });
    const act = document.createElement('div');
    act.className = 'cell act';
    act.appendChild(tinyBtn('关闭', () => closeOpenFile(f.id), true));
    row.appendChild(act);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

function renderDiag(s) {
  const box = $('diagRows');
  box.innerHTML = '';
  const checks = [];
  const svc = (s.services || []).find(x => x.name === 'LanmanServer') || {};
  checks.push({ name: '文件共享服务', ok: svc.status === 'Running', note: svc.status === 'Running' ? 'LanmanServer 运行中' : 'LanmanServer 未运行', fix: svc.status !== 'Running' ? 'service-start' : '' });
  // 未知（null）的检查项单独标注，不再当成"通过"或"失败"
  const unknownNote = '查询失败，无法判断（不影响使用；可点「重新检测」）';
  checks.push({ name: '445 端口监听', ok: s.port445 === null || s.port445 === undefined ? null : s.port445 > 0, note: s.port445 === null || s.port445 === undefined ? unknownNote : (s.port445 > 0 ? '监听正常' : '没有监听，客户端会连不上'), fix: '' });
  const block = (s.blockRules || []);
  checks.push({ name: '自定义 445 阻断', ok: s.blockRules === null || s.blockRules === undefined ? null : block.length === 0, note: s.blockRules === null || s.blockRules === undefined ? unknownNote : (block.length ? '存在阻断规则（' + block.map(b => b.profile).join(',') + '），会影响共享' : '无自定义阻断'), fix: block.length ? 'fix-common' : '' });
  const allow = (s.allowRules || []).filter(r => r.enabled && /Private|Any/.test(r.profile));
  checks.push({ name: '防火墙放行 SMB', ok: s.allowRules === null || s.allowRules === undefined ? null : allow.length > 0, note: s.allowRules === null || s.allowRules === undefined ? unknownNote : (allow.length ? '专用/所有网络已放行' : 'SMB-In 规则未启用'), fix: allow.length ? '' : 'fix-common' });
  checks.push({ name: 'Guest 账户', ok: s.guestEnabled === null || s.guestEnabled === undefined ? null : !s.guestEnabled, note: s.guestEnabled === null || s.guestEnabled === undefined ? unknownNote : (s.guestEnabled ? '已启用（不安全，且共享访问通常仍被拒）' : '已禁用（正确）'), fix: '' });
  const smb1 = s.server ? s.server.smb1 : null;
  checks.push({ name: 'SMBv1 协议', ok: smb1 === null || smb1 === undefined ? null : !smb1, note: smb1 === null || smb1 === undefined ? '注册表里没有 SMB1 配置项（未知，通常表示系统默认）' : (smb1 ? '已启用：兼容老系统，但勒索风险高' : '已禁用'), fix: '' });
  const hidden = (s.shares || []).filter(x => x.hidden && !/\$$/.test('') );
  checks.push({ name: '隐藏共享访问路径', ok: true, note: (s.shares || []).filter(x => x.hidden).map(x => sharePath(x.name)).join('  ') || '无', fix: '' });
  const nets = (s.networks || []);
  const isPublic = nets.some(n => n.category === 'Public');
  checks.push({ name: '网络位置', ok: !isPublic, note: isPublic ? '存在“公用网络”，默认会限制共享' : '专用网络', fix: '' });

  const frag = document.createDocumentFragment();
  checks.forEach(c => {
    const row = document.createElement('div');
    row.className = 'sys-row diag';
    const n = document.createElement('div'); n.className = 'cell'; n.textContent = c.name;
    const st = document.createElement('div'); st.className = 'cell';
    const unknown = (c.ok === null || c.ok === undefined);
    const dot = document.createElement('span');
    dot.className = 'sec-dot ' + (unknown ? 'unknown' : (c.ok ? 'on' : 'warn'));
    const txt = document.createElement('span');
    txt.textContent = unknown ? '未知' : (c.ok ? '正常' : '需处理');
    txt.style.marginLeft = '6px';
    if (unknown) txt.style.color = '#b26a00';
    st.append(dot, txt);
    const note = document.createElement('div'); note.className = 'cell';
    note.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11.5px;color:#5b6b80';
    const span = document.createElement('span'); span.textContent = c.note; span.style.flex = '1';
    note.appendChild(span);
    if (c.fix) note.appendChild(tinyBtn('修复', () => fixShare(c.fix)));
    row.append(n, st, note);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

function tinyBtn(label, fn, danger) {
  const b = document.createElement('button');
  b.className = 'btn ghost tiny' + (danger ? ' danger' : '');
  b.textContent = label;
  b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
  return b;
}

function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function copySharePath(name) {
  const p = sharePath(name);
  const ok = await window.api.copyText(p);
  toast(ok ? '已复制 ' + p : '复制失败', ok ? 'ok' : 'err');
}

async function newShare() {
  const values = await openForm({
    title: '新建共享',
    submitText: '创建共享',
    fields: [
      { key: 'name', label: '共享名', required: true, placeholder: '如 项目资料', hint: '不能包含 \\ / : * ? " < > |；隐藏共享请在末尾加 $' },
      { key: 'path', label: '本地路径', required: true, placeholder: 'H:\\项目资料', hint: '必须是本机已存在的绝对路径' },
      { key: 'desc', label: '说明', placeholder: '可选，写进共享属性' },
      { key: 'group', label: '授权账号', required: true, value: 'Everyone', placeholder: 'Everyone 或 域\\账号', hint: '默认 Everyone，可改成具体账号或组' },
      {
        key: 'level', label: '权限', type: 'select', value: 'change',
        options: [{ value: 'read', label: '读取' }, { value: 'change', label: '更改' }, { value: 'full', label: '完全控制' }],
        hint: '读取=只能查看；更改=可读写；完全控制=含修改权限（创建后追加授权）'
      }
    ],
    validate(v) {
      if (/[\\/:*?"<>|]/.test(String(v.name))) return { key: 'name', error: '共享名不能包含 \\ / : * ? " < > |' };
      const p = String(v.path);
      if (!/^[A-Za-z]:\\/.test(p) && !/^\\\\/.test(p)) return { key: 'path', error: '请填写绝对路径，例如 H:\\资料' };
      return '';
    },
    onSubmit: async (v) => {
      const r = await window.api.smbAction({
        action: 'share-create', name: v.name, path: v.path, desc: v.desc, group: v.group, level: v.level
      });
      if (!r || !r.ok) return { ok: false, error: (r && (r.msg || r.error)) || '创建共享失败' };
      if (v.level === 'full') {
        const g = await window.api.smbAction({ action: 'share-grant', name: v.name, group: v.group, level: 'full' });
        if (!g || !g.ok) {
          toast((r && r.msg) || '共享已创建', 'ok');
          return { ok: false, error: '共享已创建，但授予「完全控制」失败：' + ((g && (g.msg || g.error)) || '未知错误') };
        }
      }
      toast((r && r.msg) || '操作完成', 'ok');
      return { ok: true };
    }
  });
  if (!values) return;
  loadShare();
}

async function deleteShare(name) {
  if (!window.confirm(`删除共享 ${name}？\n\n只删除共享映射，不会删本地文件。`)) return;
  const r = await window.api.smbAction({ action: 'share-delete', name });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadShare();
}

async function closeSession(client) {
  if (!client) return;
  if (!window.confirm(`断开 ${client} 的会话？对方未保存的写入可能丢失。`)) return;
  const r = await window.api.smbAction({ action: 'session-close', client });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadShare();
}

async function closeOpenFile(id) {
  if (!window.confirm('关闭这个打开的文件？')) return;
  const r = await window.api.smbAction({ action: 'file-close', id });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadShare();
}

async function fixShare(action) {
  const r = await window.api.smbAction({ action });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadShare();
}

async function exportSharePerms() {
  const ntfs = window.confirm('是否同时导出 NTFS 显式权限？\n\n确定=包含（较慢，默认递归 3 层）；取消=只导出共享与共享权限');
  const r = await window.api.smbExport({ ntfs, depth: 3 });
  if (!r || r.cancelled) return;
  if (r.ok) toast(`已导出：${r.summary.shares} 个共享 / ${r.summary.groups} 个组 / ${r.summary.ntfs} 个目录 ACL`, 'ok');
  else toast('导出失败：' + (r.msg || ''), 'err');
}

async function importSharePerms() {
  // 三选一太容易点错：默认只做预演，真正执行要再确认一次
  const dry = !window.confirm('先做一次“预演”看看会改什么？\n\n确定 = 预演（不改系统）\n取消 = 不预演，直接进入执行确认');
  if (!dry) {
    const go = window.confirm('直接导入共享权限？会立刻修改本机共享、共享权限与 NTFS ACL。\n\n确定 = 立即执行；取消 = 回到列表');
    if (!go) return;
  }
  const r = await window.api.smbImport({ dryRun: dry, mode: 'merge' });
  if (!r || r.cancelled) return;
  if (r.error) { toast('导入失败：' + r.error, 'err'); return; }
  const s = `组新建 ${(r.groups.created || []).length} / 用户入组 ${(r.groups.membersAdded || []).length} / 共享新建 ${(r.shares.created || []).length} / 授权 ${(r.shares.granted || []).length} / NTFS ${(r.ntfs.applied || []).length}`;
  toast((dry ? '预演：' : '已导入：') + s, r.ok ? 'ok' : 'err');
  if (!dry) loadShare();
}

/* ---------------- 用户管理 ---------------- */
const userState = { data: null, tab: 'users' };

function initUsersView() { if (!userState.data) loadUsers(); else renderUsersAll(); }

async function loadUsers() {
  $('userRows').innerHTML = '<div class="empty-tip">读取中…</div>';
  try {
    const d = await window.api.usersStatus();
    if (!d || d.error) { toast('读取用户失败：' + ((d && d.error) || ''), 'err'); return; }
    userState.data = d;
    renderUsersAll();
  } catch (e) { toast('读取失败：' + e.message, 'err'); }
}

function switchUserTab(tab) {
  userState.tab = tab;
  document.querySelectorAll('#view-users .share-tab').forEach(b => b.classList.toggle('active', b.dataset.utab === tab));
  renderUsersAll();
}

function renderUsersAll() {
  const d = userState.data; if (!d) return;
  $('uCount').textContent = (d.users || []).length;
  $('gCount').textContent = (d.groups || []).length;
  const isUsers = userState.tab === 'users';
  $('userTable').hidden = !isUsers;
  $('groupTable').hidden = isUsers;
  if (isUsers) renderUsers(d); else renderGroups(d);
}

function renderUsers(d) {
  const box = $('userRows'); box.innerHTML = '';
  const frag = document.createDocumentFragment();
  (d.users || []).forEach(u => {
    const row = document.createElement('div'); row.className = 'sys-row user';
    [u.name, u.full || '—'].forEach((v, i) => {
      const c = document.createElement('div'); c.className = 'cell' + (i === 0 ? ' name' : ''); c.textContent = v; row.appendChild(c);
    });
    const desc = document.createElement('div'); desc.className = 'cell muted';
    desc.textContent = u.desc || '—'; desc.title = u.desc || ''; row.appendChild(desc);
    const st = document.createElement('div'); st.className = 'cell';
    const dot = document.createElement('span'); dot.className = 'sec-dot ' + (u.enabled ? 'on' : 'off');
    const txt = document.createElement('span'); txt.textContent = u.enabled ? '已启用' : '已禁用'; txt.style.marginLeft = '6px';
    st.append(dot, txt); row.appendChild(st);
    const g = document.createElement('div'); g.className = 'cell muted'; g.textContent = (u.groups || []).join(', ') || '—'; row.appendChild(g);
    const l = document.createElement('div'); l.className = 'cell muted'; l.textContent = u.lastLogon || '—'; row.appendChild(l);
    const act = document.createElement('div'); act.className = 'cell act';
    act.appendChild(tinyBtn(u.enabled ? '禁用' : '启用', () => toggleUser(u)));
    act.appendChild(tinyBtn('重置密码', () => resetUserPassword(u)));
    if (u.name !== 'Administrator') act.appendChild(tinyBtn('删除', () => deleteUser(u), true));
    row.appendChild(act);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

function renderGroups(d) {
  const box = $('groupRows'); box.innerHTML = '';
  const frag = document.createDocumentFragment();
  (d.groups || []).forEach(g => {
    const row = document.createElement('div'); row.className = 'sys-row grp';
    const n = document.createElement('div'); n.className = 'cell name'; n.textContent = g.name; row.appendChild(n);
    const m = document.createElement('div'); m.className = 'cell muted'; m.textContent = (g.members || []).join(', ') || '—'; m.title = (g.members || []).join(', '); row.appendChild(m);
    const desc = document.createElement('div'); desc.className = 'cell muted'; desc.textContent = g.desc || '—'; row.appendChild(desc);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

async function toggleUser(u) {
  const action = u.enabled ? 'disable' : 'enable';
  if (!window.confirm(`${action === 'disable' ? '禁用' : '启用'}用户 ${u.name}？`)) return;
  const r = await window.api.usersAction({ action, name: u.name });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadUsers();
}

async function resetUserPassword(u) {
  await openForm({
    title: `重置 ${u.name} 的密码`,
    submitText: '设置密码',
    fields: [
      { key: 'password', label: '新密码', type: 'password', required: true, placeholder: '新密码', hint: '需满足本机密码策略（通常 8 位以上）' },
      { key: 'confirm', label: '确认密码', type: 'password', required: true, placeholder: '再输一次', hint: '两次输入必须一致' }
    ],
    validate(v) {
      if (String(v.password).length < 6) return { key: 'password', error: '密码太短（至少 6 位，建议 8 位以上）' };
      if (v.password !== v.confirm) return { key: 'confirm', error: '两次输入的密码不一致' };
      return '';
    },
    onSubmit: async (v) => {
      const r = await window.api.usersAction({ action: 'set-password', name: u.name, password: v.password });
      if (!r || !r.ok) return { ok: false, error: (r && (r.msg || r.error)) || '重置密码失败' };
      toast((r && r.msg) || '操作完成', 'ok');
      return { ok: true };
    }
  });
}

async function deleteUser(u) {
  if (!window.confirm(`删除用户 ${u.name}？\n\n该用户配置文件（C:\\Users\\${u.name}）不会自动删除。`)) return;
  const r = await window.api.usersAction({ action: 'delete', name: u.name });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadUsers();
}

async function newUser() {
  const values = await openForm({
    title: '新建用户',
    submitText: '创建用户',
    fields: [
      { key: 'name', label: '用户名', required: true, placeholder: '如 user10', hint: '不超过 20 个字符，不能与已有账号重名' },
      { key: 'password', label: '密码', type: 'password', required: true, placeholder: '初始密码', hint: '需满足本机密码策略（通常 8 位以上，含大小写/数字）' },
      { key: 'changePw', label: '下次登录改密', type: 'checkbox', value: true, hint: '勾选后随创建请求下发（changePw），由后端决定是否生效' }
    ],
    validate(v) {
      const name = String(v.name);
      if (/[\\/:*?"<>|]/.test(name)) return { key: 'name', error: '用户名不能包含 \\ / : * ? " < > | 等字符' };
      if (name.length > 20) return { key: 'name', error: '用户名不能超过 20 个字符' };
      if (String(v.password).length < 6) return { key: 'password', error: '密码太短（至少 6 位，建议 8 位以上）' };
      return '';
    },
    onSubmit: async (v) => {
      const r = await window.api.usersAction({
        action: 'create', name: v.name, full: '', password: v.password, desc: '', changePw: !!v.changePw
      });
      if (!r || !r.ok) return { ok: false, error: (r && (r.msg || r.error)) || '创建用户失败' };
      toast((r && r.msg) || '操作完成', 'ok');
      return { ok: true };
    }
  });
  if (!values) return;
  loadUsers();
}

async function exportUsers() {
  const r = await window.api.usersExport();
  if (!r || r.cancelled) return;
  if (r.ok) toast(`已导出 ${r.summary.users} 个用户 / ${r.summary.groups} 个组（不含密码）`, 'ok');
  else toast('导出失败：' + (r.msg || ''), 'err');
}

async function importUsers() {
  const pw = window.prompt('输入用于新建用户的初始密码\n\n（Windows 不允许导出密码，导入时必须给一个初始密码）', '');
  if (!pw) return;
  if (!window.confirm('开始导入？已存在的账号会跳过，只补组关系和缺失账号。')) return;
  const r = await window.api.usersImport({ password: pw });
  if (!r || r.cancelled) return;
  if (r.error) { toast('导入失败：' + r.error, 'err'); return; }
  toast(`导入完成：新建用户 ${(r.usersCreated || []).length}，新建组 ${(r.groupsCreated || []).length}，入组 ${(r.membersAdded || []).length}`, 'ok');
  loadUsers();
}

/* ---------------- 凭据管理 ---------------- */
const credState = { data: null };

function initCredView() { if (!credState.data) loadCreds(); else renderCreds(); }

async function loadCreds() {
  $('credRows').innerHTML = '<div class="empty-tip">读取中…</div>';
  try {
    const d = await window.api.credStatus();
    if (!d || d.error) { toast('读取凭据失败：' + ((d && d.error) || ''), 'err'); return; }
    credState.data = d;
    renderCreds();
  } catch (e) { toast('读取失败：' + e.message, 'err'); }
}

function renderCreds() {
  const d = credState.data; if (!d) return;
  $('cCount').textContent = (d.items || []).length;
  const box = $('credRows'); box.innerHTML = '';
  if (!(d.items || []).length) { box.innerHTML = '<div class="empty-tip">没有凭据</div>'; return; }
  const frag = document.createDocumentFragment();
  (d.items || []).forEach(c => {
    const row = document.createElement('div'); row.className = 'sys-row cred';
    const t = document.createElement('div'); t.className = 'cell'; t.textContent = c.target; t.title = c.target; row.appendChild(t);
    const u = document.createElement('div'); u.className = 'cell muted'; u.textContent = c.user || '—'; row.appendChild(u);
    const ty = document.createElement('div'); ty.className = 'cell muted'; ty.textContent = c.type === 2 ? '域' : '普通'; row.appendChild(ty);
    const pe = document.createElement('div'); pe.className = 'cell muted'; pe.textContent = c.persist === 1 ? '会话' : c.persist === 3 ? '企业' : '本机'; row.appendChild(pe);
    const la = document.createElement('div'); la.className = 'cell muted'; la.textContent = c.last || '—'; row.appendChild(la);
    const act = document.createElement('div'); act.className = 'cell act';
    act.appendChild(tinyBtn('删除', () => deleteCred(c), true));
    row.appendChild(act);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

async function newCred() {
  const target = window.prompt('目标名（如 git:https://github.com 或 服务器地址）', '');
  if (!target) return;
  const user = window.prompt('用户名', '') || '';
  const secret = window.prompt('密码 / 令牌', '');
  if (!secret) return;
  const r = await window.api.credAction({ action: 'add', target, user, secret, persist: 'local' });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadCreds();
}

async function deleteCred(c) {
  if (!window.confirm(`删除凭据 ${c.target}？`)) return;
  const r = await window.api.credAction({ action: 'delete', target: c.target, type: c.type });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  loadCreds();
}

// v2 导出用口令加密（PBKDF2-SHA256 + AES-256-CBC + HMAC），口令至少 12 位
const CRED_PW_MIN = 12;
function credPwError(code) {
  if (code === 'PASSPHRASE_TOO_WEAK') return `口令至少 ${CRED_PW_MIN} 位（建议用一句话，如“三只猫爱吃鱼2026”）`;
  if (code === 'WRONG_PASSPHRASE_OR_TAMPERED') return '口令错误，或文件被改动过（已拒绝）';
  if (code === 'WRONG_PASSPHRASE') return '口令错误';
  if (code === 'UNSUPPORTED_FORMAT') return '不认识的文件格式（不是本工具的凭据备份？）';
  return code || '未知错误';
}

async function exportCreds() {
  await openForm({
    title: '加密导出凭据',
    submitText: '导出',
    fields: [
      {
        key: 'password', label: '口令', type: 'password', required: true,
        placeholder: `至少 ${CRED_PW_MIN} 位`, hint: `至少 ${CRED_PW_MIN} 位，务必记住；忘记无法恢复`
      },
      { key: 'confirm', label: '确认口令', type: 'password', required: true, placeholder: '再输一次', hint: '两次输入必须一致' }
    ],
    validate(v) {
      if (String(v.password).length < CRED_PW_MIN) {
        return { key: 'password', error: `口令至少 ${CRED_PW_MIN} 位（建议用一句话，如“三只猫爱吃鱼2026”）` };
      }
      if (v.password !== v.confirm) return { key: 'confirm', error: '两次输入的口令不一致' };
      return '';
    },
    onSubmit: async (v) => {
      const r = await window.api.credExport({ passphrase: v.password });
      if (!r || r.cancelled) return { ok: true };
      if (!r.ok) return { ok: false, error: '导出失败：' + credPwError(r.error || r.msg) };
      toast('已加密导出凭据（PBKDF2-SHA256 + AES-256 + HMAC）', 'ok');
      return { ok: true };
    }
  });
}

async function importCreds() {
  let imported = false;
  const values = await openForm({
    title: '导入凭据',
    submitText: '导入',
    fields: [
      {
        key: 'password', label: '口令', type: 'password', required: true,
        placeholder: '导出时设置的口令', hint: '口令错误、或文件被改动过，都会被拒绝'
      }
    ],
    onSubmit: async (v) => {
      const r = await window.api.credImport({ passphrase: v.password });
      if (!r || r.cancelled) return { ok: true };
      if (r.error) return { ok: false, error: '导入失败：' + credPwError(r.error) };
      const extra = r.legacyFormat ? '（旧格式 v1，建议重新导出一次）' : '';
      toast(`导入完成：写入 ${(r.written || []).length}，失败 ${(r.failed || []).length}${extra}`, r.ok ? 'ok' : 'err');
      imported = true;
      return { ok: true };
    }
  });
  if (values && imported) loadCreds();
}


async function importUsersCsv() {
  const pick = await window.api.usersImportCsv({});
  if (!pick || pick.cancelled) return;
  const dry = await window.api.usersImportCsv({ file: pick.file, dryRun: true });
  if (dry.error) { toast('读取表格失败：' + dry.error, 'err'); return; }
  const msg = `表格共 ${dry.rows} 行\n将新建 ${(dry.created || []).length} 个账号，跳过 ${(dry.skipped || []).length} 个，失败 ${(dry.failed || []).length} 个\n\n继续导入？`;
  if (!window.confirm(msg)) return;
  const pw = window.prompt('表格没有“密码”列时使用的初始密码（可留空）', '') || '';
  const group = window.prompt('把这些账号加入哪个组？可留空（如 结构组）', '') || '';
  const bypass = window.confirm('本机密码策略可能要求 8 位以上。\n\n表格里是 123 这类短密码时，需要临时放开策略（导入后自动恢复）。\n\n确定=临时放开；取消=不放开');
  const r = await window.api.usersImportCsv({ file: pick.file, dryRun: false, password: pw, group, bypassPolicy: bypass });
  if (r.error) { toast('导入失败：' + r.error, 'err'); return; }
  toast(`导入完成：新建 ${(r.created || []).length}，跳过 ${(r.skipped || []).length}，失败 ${(r.failed || []).length}` + (r.policy ? '（' + r.policy + '）' : ''), r.ok ? 'ok' : 'err');
  loadUsers();
}


/* ---- 共享访问自检 ---- */
const smbTestState = { running: false, result: null };

function renderSmbTest() {
  const box = $('testRows');
  if (!smbTestState.result) { box.innerHTML = '<div class="empty-tip">输入共享地址后点击“开始检测”</div>'; return; }
  box.innerHTML = '';
  const frag = document.createDocumentFragment();
  (smbTestState.result.steps || []).forEach(st => {
    const row = document.createElement('div');
    row.className = 'sys-row diag';
    const n = document.createElement('div'); n.className = 'cell'; n.textContent = st.name;
    const v = document.createElement('div'); v.className = 'cell ' + (st.ok ? 'ok' : 'bad');
    v.textContent = st.ok ? '通过' : '失败';
    const d = document.createElement('div'); d.className = 'cell';
    d.style.cssText = 'font-size:11.5px;color:#5b6b80';
    d.textContent = (st.detail || '') + (st.hint ? '　建议：' + st.hint : '');
    row.append(n, v, d);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

async function runSmbTest() {
  const target = $('smbTestTarget').value.trim();
  if (!target) { toast('请输入共享地址', 'err'); return; }
  if (smbTestState.running) return;
  smbTestState.running = true;
  $('btnSmbTest').disabled = true;
  $('testRows').innerHTML = '<div class="empty-tip">检测中…</div>';
  try {
    const r = await window.api.smbTest({ target, user: $('smbTestUser').value.trim(), password: $('smbTestPass').value });
    if (!r || r.error) { toast('检测失败：' + ((r && r.error) || ''), 'err'); $('testRows').innerHTML = '<div class="empty-tip">检测失败</div>'; return; }
    smbTestState.result = r;
    renderSmbTest();
    toast(r.ok ? '全部通过' : '有问题项，见列表', r.ok ? 'ok' : 'err');
  } finally {
    smbTestState.running = false;
    $('btnSmbTest').disabled = false;
  }
}


/* ---------------- 整机配置快照 ---------------- */
const SNAP_LABELS = { tasks: '计划任务', drives: '映射盘', printers: '打印机', firewall: '防火墙规则', hosts: 'hosts', power: '电源计划', shell: '右键与自启', software: '软件清单', network: '网络配置' };
const snapState = { last: null };

function initSnapshotView() { renderSnapshot(snapState.last); }

function snapSections() {
  return Array.from(document.querySelectorAll('#snapSections input[data-sec]')).filter(i => i.checked).map(i => i.dataset.sec);
}

function renderSnapshot(result) {
  const box = $('snapRows');
  if (!result) { box.innerHTML = '<div class="empty-tip">选择分节后导出，或导入已有快照</div>'; return; }
  box.innerHTML = '';
  const frag = document.createDocumentFragment();
  const sec = result.sections || {};
  Object.keys(SNAP_LABELS).forEach(k => {
    const v = result.counts ? result.counts[k] : sec[k];
    if (v === undefined) return;
    let status = '', detail = '';
    if (result.counts) {
      status = '已导出';
      detail = typeof v === 'number' ? (v + ' 项') : '';
    } else if (v && typeof v === 'object') {
      const c = (v.created || []).length, s = (v.skipped || []).length, f = (v.failed || []).length;
      status = f ? '有失败' : '完成';
      detail = [c ? '新建 ' + c : '', s ? '跳过 ' + s : '', f ? '失败 ' + f : '', v.note || ''].filter(Boolean).join(' · ');
    }
    const row = document.createElement('div');
    row.className = 'sys-row snap';
    const n = document.createElement('div'); n.className = 'cell'; n.textContent = SNAP_LABELS[k];
    const st = document.createElement('div'); st.className = 'cell'; st.textContent = status;
    st.style.color = status === '有失败' ? '#c0392f' : '#0d8a5f';
    const d = document.createElement('div'); d.className = 'cell'; d.style.cssText = 'font-size:11.5px;color:#5b6b80'; d.textContent = detail || '—';
    row.append(n, st, d);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

async function exportSnapshot() {
  const sections = snapSections();
  if (!sections.length) { toast('至少选择一个分节', 'err'); return; }
  $('snapRows').innerHTML = '<div class="empty-tip">采集中（约 10–20 秒）…</div>';
  const r = await window.api.snapshotExport({ sections });
  if (!r || r.cancelled) { renderSnapshot(null); return; }
  if (!r.ok) { toast('导出失败：' + (r.msg || ''), 'err'); return; }
  snapState.last = r;
  $('snapLast').textContent = '已导出';
  $('snapLastSub').textContent = r.file;
  renderSnapshot(r);
  toast('快照已导出', 'ok');
}

async function importSnapshot(dryRun) {
  const sections = snapSections();
  if (!sections.length) { toast('至少选择一个分节', 'err'); return; }
  if (!dryRun) {
    const ok = window.confirm('执行导入会立刻修改本机的计划任务、映射盘、打印机、防火墙、hosts、电源与右键菜单。\n\n建议先「预演导入」看一遍差异。确定继续？');
    if (!ok) return;
  }
  const r = await window.api.snapshotImport({ sections, dryRun });
  if (!r || r.cancelled) return;
  if (r.error) { toast('导入失败：' + r.error, 'err'); return; }
  snapState.last = r;
  renderSnapshot(r);
  $('snapLast').textContent = dryRun ? '预演完成' : '导入完成';
  $('snapLastSub').textContent = r.file || '';
  toast(dryRun ? '预演完成，未修改系统' : '导入完成', r.ok ? 'ok' : 'err');
}


/* ---------------- 启动项 ---------------- */
const startupState = { data: null, loading: false };

function initStartupView() { if (!startupState.data) loadStartup(); else renderStartup(); }

async function loadStartup() {
  if (startupState.loading) return;
  startupState.loading = true;
  $('startupRows').innerHTML = '<div class="empty-tip">读取中…</div>';
  try {
    const d = await window.api.startupStatus();
    if (!d || d.error) { toast('读取启动项失败：' + ((d && d.error) || ''), 'err'); $('startupRows').innerHTML = '<div class="empty-tip">读取失败</div>'; return; }
    startupState.data = d;
    renderStartup();
  } finally { startupState.loading = false; }
}

function renderStartup() {
  const d = startupState.data; if (!d) return;
  const items = d.items || [];
  $('startupTotal').textContent = items.length;
  const off = items.filter(x => !x.enabled).length;
  $('startupOff').textContent = off;
  $('startupSrc').textContent = new Set(items.map(x => x.source)).size + ' 类';

  const box = $('startupRows'); box.innerHTML = '';
  if (!items.length) { box.innerHTML = '<div class="empty-tip">没有启动项</div>'; return; }
  const frag = document.createDocumentFragment();
  items.forEach(it => {
    const row = document.createElement('div'); row.className = 'sys-row startup';
    const n = document.createElement('div'); n.className = 'cell name'; n.textContent = it.name; n.title = it.name; row.appendChild(n);
    const c = document.createElement('div'); c.className = 'cell'; c.style.cssText = 'font-size:11.5px;color:#5b6b80;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'; c.textContent = it.command || '—'; c.title = it.command || ''; row.appendChild(c);
    const s = document.createElement('div'); s.className = 'cell muted'; s.textContent = it.source; row.appendChild(s);
    const st = document.createElement('div'); st.className = 'cell';
    const dot = document.createElement('span'); dot.className = 'sec-dot ' + (it.enabled ? 'on' : 'off');
    const txt = document.createElement('span'); txt.textContent = it.enabled ? '启用' : '已禁用'; txt.style.marginLeft = '6px';
    st.append(dot, txt); row.appendChild(st);
    const act = document.createElement('div'); act.className = 'cell act';
    act.appendChild(tinyBtn(it.enabled ? '禁用' : '启用', () => toggleStartup(it)));
    row.appendChild(act);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

async function toggleStartup(it) {
  const action = it.enabled ? 'disable' : 'enable';
  if (!window.confirm(`${action === 'disable' ? '禁用' : '启用'}「${it.name}」？\n\n来源：${it.source}`)) return;
  const r = await window.api.startupAction({ action, id: it.id });
  toast((r && r.msg) || '操作完成', r && r.ok ? 'ok' : 'err');
  startupState.data = null;
  loadStartup();
}


/* ---- 打印机 ---- */
const printerState = { data: null, loading: false };

async function loadPrinters() {
  if (printerState.loading) return;
  printerState.loading = true;
  if (!widgetLoadingText('prn', '读取中…')) $('prnRows').innerHTML = '<div class="empty-tip">读取中…</div>';
  try {
    const d = await window.api.printerStatus();
    if (!d || d.error) { toast('读取打印机失败：' + ((d && d.error) || ''), 'err'); return; }
    printerState.data = d;
    renderPrinters();
  } finally { printerState.loading = false; }
}

/* ---- 打印机表格：新组件列定义 ---- */
const PRN_COLUMNS = [
  { key: 'name', label: '打印机', sortable: true, render: prnNameCell },
  { key: 'driver', label: '驱动', sortable: true, render: prnDriverCell },
  { key: 'port', label: '端口', sortable: true, render: prnPortCell },
  { key: 'shared', label: '共享', sortable: false, render: prnSharedCell },
  { key: 'jobs', label: '队列', type: 'number', sortable: true, render: prnJobsCell },
  { key: 'status', label: '状态', sortable: true, render: prnStatusCell },
  { key: 'act', label: '操作', sortable: false, align: 'right', render: prnActCell }
];

function prnNameCell(p) {
  const n = cellDiv('cell name');
  n.textContent = (p.name || '') + (p.default ? ' ★' : '');
  n.title = p.name || '';
  return n;
}

function prnDriverCell(p) {
  const d = cellDiv('cell muted');
  d.textContent = p.driver || '—';
  d.title = p.driver || '';
  return d;
}

function prnPortCell(p) {
  const d = cellDiv('cell muted');
  d.textContent = p.port || '—';
  d.title = p.port || '';
  return d;
}

function prnSharedCell(p) {
  const d = cellDiv('cell muted');
  d.textContent = p.shared ? ('共享' + (p.shareName ? '：' + p.shareName : '')) : '—';
  return d;
}

function prnJobsCell(p) {
  const d = cellDiv('cell');
  d.textContent = String(p.jobs || 0);
  d.style.color = p.jobs ? '#c0392f' : '#5b6b80';
  return d;
}

function prnStatusCell(p) {
  const d = cellDiv('cell muted');
  d.textContent = p.status || '—';
  return d;
}

function prnActCell(p) {
  const act = cellDiv('cell act');
  if (p.jobs > 0) act.appendChild(tinyBtn('清空队列', () => clearPrinter(p.name), true));
  if (!p.default) act.appendChild(tinyBtn('设为默认', () => setDefaultPrinter(p.name)));
  act.appendChild(tinyBtn('打开队列', () => printerAction({ action: 'open-queue', name: p.name })));
  return act;
}

/** 懒挂载打印机表格；组件缺失或回滚模式下返回 null。 */
function ensurePrnTable() {
  if (tableState.prn) return tableState.prn;
  const api = widgetApi();
  if (!useWidgets() || !api) return null;
  tableState.prn = api.mount($('prnTable'), {
    columns: PRN_COLUMNS,
    rows: [],
    pageSize: 20,
    headSelector: '.sys-thead',
    bodySelector: '#prnRows',
    rowClass: 'sys-row prn',
    emptyText: '暂无数据',
    filter: { placeholder: '筛选打印机 / 驱动 / 端口 / 状态' },
    searchText: (p) => [
      p.name || '', p.driver || '', p.port || '', p.status || '',
      p.shared ? '共享' : '', p.shareName || '', p.default ? '默认' : ''
    ].join(' ')
  });
  return tableState.prn;
}

function renderPrinters() {
  const d = printerState.data; if (!d) return;
  $('prnSpoolerHint').textContent = '打印服务：' + (d.spooler || '—') + (d.default ? '　默认：' + d.default : '');
  const items = d.items || [];
  if (useWidgets()) {
    const ctrl = ensurePrnTable();
    if (ctrl) {
      ctrl.setEmptyText('暂无数据');
      ctrl.setRows(items);
      return;
    }
  }

  // —— 旧渲染（?legacy-table=1 回滚 / 组件缺失），保持原样 ——
  const box = $('prnRows'); box.innerHTML = '';
  if (!items.length) { box.innerHTML = '<div class="empty-tip">没有打印机</div>'; return; }
  const frag = document.createDocumentFragment();
  items.forEach(p => {
    const row = document.createElement('div'); row.className = 'sys-row prn';
    const n = document.createElement('div'); n.className = 'cell name'; n.textContent = p.name + (p.default ? ' ★' : ''); n.title = p.name; row.appendChild(n);
    const drv = document.createElement('div'); drv.className = 'cell muted'; drv.textContent = p.driver || '—'; drv.title = p.driver || ''; row.appendChild(drv);
    const port = document.createElement('div'); port.className = 'cell muted'; port.textContent = p.port || '—'; port.title = p.port || ''; row.appendChild(port);
    const sh = document.createElement('div'); sh.className = 'cell muted'; sh.textContent = p.shared ? ('共享' + (p.shareName ? '：' + p.shareName : '')) : '—'; row.appendChild(sh);
    const jb = document.createElement('div'); jb.className = 'cell'; jb.textContent = p.jobs || 0; jb.style.color = p.jobs ? '#c0392f' : '#5b6b80'; row.appendChild(jb);
    const st = document.createElement('div'); st.className = 'cell muted'; st.textContent = p.status || '—'; row.appendChild(st);
    const act = document.createElement('div'); act.className = 'cell act';
    if (p.jobs > 0) act.appendChild(tinyBtn('清空队列', () => clearPrinter(p.name), true));
    if (!p.default) act.appendChild(tinyBtn('设为默认', () => setDefaultPrinter(p.name)));
    act.appendChild(tinyBtn('打开队列', () => printerAction({ action: 'open-queue', name: p.name })));
    row.appendChild(act);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

async function printerAction(req) {
  const r = await window.api.printerAction(req);
  toast((r && r.msg) || (r && r.error) || '操作完成', r && r.ok ? 'ok' : 'err');
  printerState.data = null;
  loadPrinters();
}

async function clearPrinter(name) {
  if (!window.confirm(`清空「${name}」的打印队列？\n\n正在打印的任务会被取消。`)) return;
  printerAction({ action: 'clear', name });
}

async function clearAllPrinters() {
  if (!window.confirm('清空所有打印机的队列？')) return;
  printerAction({ action: 'clear-all' });
}

async function restartSpooler() {
  if (!window.confirm('重启打印服务（Print Spooler）？\n\n会中断正在打印的任务，通常用于解决“卡在正在打印”。')) return;
  printerAction({ action: 'restart-spooler' });
}

async function setDefaultPrinter(name) {
  printerAction({ action: 'set-default', name });
}


/* ---------------- 抓包 / 加密探针 ---------------- */
const capState = { entries: [], probes: [], tab: 'req', selected: null, probeOn: true, probeFilter: { q: '', type: 'all' }, filter: '' };

function initCapView() { renderCap(); }

function initCryptView() { renderCrypt(); }

function switchCapTab(tab) {
  capState.tab = tab;
  document.querySelectorAll('#view-cap .share-tab').forEach(b => b.classList.toggle('active', b.dataset.ctab === tab));
  renderCap();
}

function renderCap() {
  $('capReqTable').hidden = capState.tab !== 'req';
  $('capProbeTable').hidden = capState.tab !== 'probe';
  $('capCount').textContent = capState.entries.length;
  $('probeCount').textContent = capState.probes.length;
  const f = capState.filter || '';
  const list = f ? capState.entries.filter(e => ((e.url || '') + ' ' + (e.method || '') + ' ' + (e.status || '')).toLowerCase().includes(f)) : capState.entries;
  if ($('capFilterInfo')) $('capFilterInfo').textContent = f ? ('显示 ' + list.length + ' / ' + capState.entries.length + ' 条') : ('共 ' + capState.entries.length + ' 条');
  if (capState.tab === 'req') renderCapEntries(list); else renderCapProbes();
}

async function navigateCapture() {
  const url = $('capUrl').value.trim();
  if (!url) { toast('请输入网址', 'err'); return; }
  const r = await window.api.capNavigate({ url, probe: $('capProbeOn').checked });
  if (!r || !r.ok) { toast('打开失败：' + ((r && r.msg) || ''), 'err'); return; }
  capState.entries = []; capState.probes = [];
  renderCap();
}

async function openCapture() {
  const url = $('capUrl').value.trim();
  if (url && !/^https?:\/\//i.test(url)) { toast('请输入 http(s) 地址', 'err'); return; }
  if (!window.confirm('抓包会记录该窗口内的请求与页面加密调用。\n\n请确认：这是你拥有或已获书面授权的系统。继续？')) return;
  capState.entries = []; capState.probes = [];
  renderCap();
  const r = await window.api.capOpen({ url, probe: $('capProbeOn').checked });
  if (!r || !r.ok) { toast((r && r.msg) || '打开失败', 'err'); return; }
  toast('已打开抓包窗口' + (r.probe ? '（已注入探针）' : ''), 'ok');
}

function onCapEvent(ev) {
  if (!ev) return;
  if (ev.kind === 'req') {
    capState.entries.push({ id: ev.id, method: ev.method, url: ev.url, type: ev.type, postData: ev.postData, reqHeaders: ev.headers, status: '', mime: '', resHeaders: {}, body: '' });
  } else if (ev.kind === 'res') {
    const e = capState.entries.find(x => x.id === ev.id);
    if (e) { e.status = ev.status; e.mime = ev.mime; e.resHeaders = ev.headers; }
  } else if (ev.kind === 'body') {
    const e = capState.entries.find(x => x.id === ev.id);
    if (e) e.body = ev.body;
  } else if (ev.kind === 'probe') {
    capState.probes.push({ t: ev.t || Date.now(), type: ev.type, data: ev.data || {} });
    if (capState.probes.length > 2000) capState.probes.shift();
  } else if (ev.kind === 'nav') {
    const u = String(ev.url || '');
    if (u && u !== 'about:blank') {
      $('capUrl').value = u;
      document.title = '安全卫士 · 抓包 - ' + (ev.title || u);
    }
  } else if (ev.kind === 'closed') {
    toast('抓包窗口已关闭', 'ok');
  }
  if (document.getElementById('view-cap').classList.contains('active')) renderCap();
}

function renderCapEntries(list) {
  const box = $('capRows'); box.innerHTML = '';
  if (!capState.entries.length) { box.innerHTML = '<div class="empty-tip">打开地址后，这里会实时出现请求</div>'; return; }
  const frag = document.createDocumentFragment();
  (list || capState.entries).slice(-500).forEach(e => {
    const row = document.createElement('div');
    row.className = 'sys-row cap' + (capState.selected === e.id ? ' sel' : '');
    const m = document.createElement('div'); m.className = 'cell'; m.textContent = e.method; row.appendChild(m);
    const u = document.createElement('div'); u.className = 'cell'; u.textContent = e.url; u.title = e.url;
    u.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    row.appendChild(u);
    const s = document.createElement('div'); s.className = 'cell'; s.textContent = e.status || '…'; row.appendChild(s);
    const t = document.createElement('div'); t.className = 'cell muted'; t.textContent = e.mime || e.type || ''; row.appendChild(t);
    const z = document.createElement('div'); z.className = 'cell muted'; z.textContent = e.body ? (e.body.length + ' B') : '—'; row.appendChild(z);
    row.addEventListener('click', () => showCapDetail(e));
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

function showCapDetail(e) {
  capState.selected = e.id;
  $('capDetail').hidden = false;
  $('capDetailTitle').textContent = e.method + ' ' + e.url;
  const parts = [];
  parts.push('状态：' + (e.status || '—') + '　类型：' + (e.mime || e.type || '—'));
  parts.push('\n[请求头]\n' + Object.entries(e.reqHeaders || {}).map(([k, v]) => k + ': ' + v).join('\n'));
  if (e.postData) parts.push('\n[请求体]\n' + e.postData);
  parts.push('\n[响应头]\n' + Object.entries(e.resHeaders || {}).map(([k, v]) => k + ': ' + v).join('\n'));
  if (e.body) parts.push('\n[响应体]\n' + e.body.slice(0, 20000));
  $('capDetailBody').textContent = parts.join('\n');
  renderCapEntries();
}

function capProbeMatches(p, q, type) {
  if (type !== 'all' && p.type !== type) return false;
  if (!q) return true;
  const d = p.data || {};
  const hay = [p.type, d.op, d.alg, d.algo, d.algoName, d.url, d.method, d.input, d.outputStr, d.output, d.keyStr,
    d.outputB64Full, d.outputB64, d.outputHex, d.signatureHex, d.publicKey].filter(Boolean).join(' ').toLowerCase();
  return hay.indexOf(q) >= 0;
}

function renderCapProbes() {
  const box = $('capProbeRows'); box.innerHTML = '';
  if (!capState.probes.length) { box.innerHTML = '<div class="empty-tip">探针会记录 fetch/XHR、WebCrypto、CryptoJS、JSEncrypt、sm-crypto、btoa/atob 的调用</div>'; if ($('probeFilterInfo')) $('probeFilterInfo').textContent = '—'; return; }
  const q = capState.probeFilter.q;
  const type = capState.probeFilter.type;
  const list = capState.probes.filter(p => capProbeMatches(p, q, type));
  if ($('probeFilterInfo')) $('probeFilterInfo').textContent = '显示 ' + list.length + ' / ' + capState.probes.length + ' 条';
  if (!list.length) { box.innerHTML = '<div class="empty-tip">没有匹配的探针事件</div>'; return; }
  const frag = document.createDocumentFragment();
  list.slice(-500).forEach(p => {
    const row = document.createElement('div'); row.className = 'sys-row probe';
    const time = document.createElement('div'); time.className = 'cell muted';
    time.textContent = new Date(p.t).toLocaleTimeString(); row.appendChild(time);
    const type = document.createElement('div'); type.className = 'cell'; type.textContent = p.type; row.appendChild(type);
    const alg = document.createElement('div'); alg.className = 'cell';
    alg.textContent = [p.data.op, p.data.alg, p.data.algo && (p.data.algo.name || p.data.algo)].filter(Boolean).join(' / ') || '—';
    row.appendChild(alg);
    const inp = document.createElement('div'); inp.className = 'cell muted';
    inp.textContent = String(p.data.input || p.data.body || p.data.url || p.data.data || '').slice(0, 200);
    inp.title = inp.textContent; row.appendChild(inp);
    const out = document.createElement('div'); out.className = 'cell muted';
    out.textContent = String(p.data.outputStr || p.data.output || p.data.resultB64 || p.data.result || '').slice(0, 160);
    out.title = out.textContent; row.appendChild(out);
    const act = document.createElement('div'); act.className = 'cell act';
    const usable = isUsableProbe(p);
    const apBtn = document.createElement('button');
    apBtn.className = 'btn tiny' + (usable ? '' : ' ghost');
    apBtn.textContent = usable ? '带入工作台' : '不可带入';
    apBtn.title = usable ? '解析该事件并在「加解密」页生成反向步骤、预填明文' : unusableReason(p);
    apBtn.disabled = !usable;
    if (usable) {
      apBtn.addEventListener('click', (ev) => { ev.stopPropagation(); applyProbeToCrypt(p).catch((e) => toast('带入失败：' + e.message, 'err')); });
    }
    act.appendChild(apBtn);
    row.appendChild(act);
    if (usable) row.addEventListener('click', (ev) => { if (ev.target.tagName !== 'BUTTON') applyProbeToCrypt(p).catch((e) => toast('带入失败：' + e.message, 'err')); });
    row.title = usable ? '点击整行也可以带入工作台' : unusableReason(p);
    frag.appendChild(row);
  });
  box.appendChild(frag);
}

function exportHar() {
  if (!capState.entries.length) { toast('还没有可导出的请求', 'err'); return; }
  // HAR 默认脱敏：Cookie / Authorization / Set-Cookie 这类凭据不写进导出文件
  const SENSITIVE_HEADERS = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token)$/i;
  const redactHeaders = (obj) => Object.entries(obj || {}).map(([name, value]) => ({
    name,
    value: SENSITIVE_HEADERS.test(String(name).trim()) ? '<已脱敏>' : String(value)
  }));
  const entries = capState.entries.map(e => ({
    startedDateTime: new Date().toISOString(),
    time: 0,
    request: {
      method: e.method,
      url: e.url,
      httpVersion: 'HTTP/1.1',
      headers: redactHeaders(e.reqHeaders),
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: e.postData ? e.postData.length : 0,
      postData: e.postData ? { mimeType: 'application/json', text: e.postData } : undefined
    },
    response: {
      status: Number(e.status) || 0,
      statusText: '',
      httpVersion: 'HTTP/1.1',
      headers: redactHeaders(e.resHeaders),
      cookies: [],
      content: { size: (e.body || '').length, mimeType: e.mime || '', text: e.body || '' },
      redirectURL: '',
      headersSize: -1,
      bodySize: (e.body || '').length
    },
    cache: {},
    timings: { send: 0, wait: 0, receive: 0 }
  }));
  const har = { log: { version: '1.2', creator: { name: 'SafeCenter Capture', version: '1.0' }, entries } };
  window.api.capExportHar(JSON.stringify(har)).then(r => {
    if (r && r.ok) toast('已导出 HAR（Cookie / Authorization 已脱敏）：' + r.file, 'ok');
    else if (r && !r.cancelled) toast('导出失败：' + (r.msg || ''), 'err');
  });
}


/* ---------------- 加解密工作台 ---------------- */
const cryptState = { steps: [] };

function addCryptStep(type) {
  if (type === 'aes' || type === 'des' || type === '3des' || type === 'sm4') {
    cryptState.steps.push({ type, dir: 'decrypt', mode: 'cbc', keySource: 'literal', key: '', keyEnc: 'utf8', iv: '', ivEnc: 'utf8', padding: 'auto', password: '', salt: '', saltEnc: 'utf8', kdfAlgo: 'evp-md5', iterations: 100000 });
  } else if (type === 'rsa') {
    cryptState.steps.push({ type, dir: 'decrypt', padding: 'pkcs1', key: '' });
  } else if (type === 'sm2') {
    cryptState.steps.push({ type, dir: 'verify', userId: '1234567812345678', publicKey: '', privateKey: '', signature: '', sigEnc: 'base64' });
  } else if (type === 'hash') {
    cryptState.steps.push({ type, alg: 'sha256' });
  } else if (type === 'hmac') {
    cryptState.steps.push({ type, alg: 'sha256', key: '', keyEnc: 'utf8' });
  } else {
    cryptState.steps.push({ type, dir: 'decode' });
  }
  renderCrypt();
}

function cryptStepEl(step, i) {
  const box = document.createElement('div');
  box.className = 'crypt-step' + (step.enabled === false ? ' off' : '');
  const idx = document.createElement('b');
  idx.textContent = '#' + (i + 1);
  box.appendChild(idx);

  const mk = (tag, cls, val, ph, onChange) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (val !== undefined && val !== null) el.value = val;
    if (ph) el.placeholder = ph;
    el.addEventListener('input', () => onChange(el.value));
    return el;
  };
  const sel = (opts, val, onChange) => {
    const s = document.createElement('select');
    opts.forEach(([v, label]) => { const o = document.createElement('option'); o.value = v; o.textContent = label; s.appendChild(o); });
    s.value = val;
    s.addEventListener('change', () => onChange(s.value));
    return s;
  };
  const typeLabel = { aes: 'AES', des: 'DES', '3des': '3DES', sm4: 'SM4', rsa: 'RSA', hash: '哈希', hmac: 'HMAC', b64: 'Base64', hex: 'Hex', url: 'URL' }[step.type] || step.type;
  const tag = document.createElement('span');
  tag.className = 'crypt-tag';
  tag.textContent = typeLabel;
  box.appendChild(tag);

  if (['aes', 'des', '3des', 'sm4'].includes(step.type)) {
    const modes = step.type === 'sm4'
      ? [['cbc', 'CBC'], ['ecb', 'ECB']]
      : [['cbc', 'CBC'], ['ecb', 'ECB'], ['ctr', 'CTR'], ['cfb', 'CFB'], ['ofb', 'OFB'], ['gcm', 'GCM']];
    box.appendChild(sel([['decrypt', '解密'], ['encrypt', '加密']], step.dir, v => { step.dir = v; }));
    box.appendChild(sel(modes, step.mode, v => { step.mode = v; renderCrypt(); }));
    box.appendChild(sel([['literal', '直接填 key'], ['kdf', '口令派生']], step.keySource || 'literal', v => { step.keySource = v; renderCrypt(); }));

    if ((step.keySource || 'literal') === 'kdf') {
      box.appendChild(sel([['evp-md5', 'EVP-MD5'], ['evp-sha256', 'EVP-SHA256'], ['pbkdf2-sha256', 'PBKDF2-SHA256'], ['pbkdf2-sha1', 'PBKDF2-SHA1']], step.kdfAlgo || 'evp-md5', v => { step.kdfAlgo = v; renderCrypt(); }));
      box.appendChild(mk('input', 'k', step.password, '口令/密码', v => { step.password = v; }));
      box.appendChild(mk('input', 'iv', step.salt, 'salt', v => { step.salt = v; }));
      box.appendChild(sel([['utf8', 'salt=utf8'], ['hex', 'salt=hex'], ['base64', 'salt=base64']], step.saltEnc || 'utf8', v => { step.saltEnc = v; }));
      if ((step.kdfAlgo || '').indexOf('pbkdf2') === 0) {
        box.appendChild(mk('input', 'iv', String(step.iterations || 100000), 'iterations', v => { step.iterations = Number(v) || 100000; }));
      }
    } else {
      box.appendChild(mk('input', 'k', step.key, 'key', v => { step.key = v; }));
      box.appendChild(sel([['utf8', 'utf8'], ['hex', 'hex'], ['base64', 'base64']], step.keyEnc, v => { step.keyEnc = v; }));
      if (step.mode !== 'ecb') {
        box.appendChild(mk('input', 'iv', step.iv, 'iv', v => { step.iv = v; }));
        box.appendChild(sel([['utf8', 'utf8'], ['hex', 'hex'], ['base64', 'base64']], step.ivEnc, v => { step.ivEnc = v; }));
      }
    }
    box.appendChild(sel([['auto', 'PKCS7'], ['none', '不填充']], step.padding, v => { step.padding = v; }));
    if (step.mode === 'gcm') {
      box.appendChild(mk('input', 'iv', step.authTag, 'authTag(base64/hex)', v => { step.authTag = v; }));
      box.appendChild(sel([['base64', 'authTag=base64'], ['hex', 'authTag=hex']], step.authTagEnc || 'base64', v => { step.authTagEnc = v; }));
      box.appendChild(mk('input', 'iv', step.aad, 'AAD', v => { step.aad = v; }));
    }
  } else if (step.type === 'rsa') {
    box.appendChild(sel([['decrypt', '私钥解密'], ['encrypt', '公钥加密'], ['sign', '私钥签名'], ['verify', '公钥验签']], step.dir, v => { step.dir = v; renderCrypt(); }));
    if (step.dir === 'encrypt' || step.dir === 'decrypt') {
      box.appendChild(sel([['pkcs1', 'PKCS1'], ['oaep', 'OAEP']], step.padding, v => { step.padding = v; renderCrypt(); }));
      if (step.padding === 'oaep') {
        box.appendChild(sel([['sha256', 'OAEP-SHA256'], ['sha1', 'OAEP-SHA1']], step.oaepHash || 'sha256', v => { step.oaepHash = v; }));
      }
    }
    if (step.dir === 'sign' || step.dir === 'verify') {
      box.appendChild(sel([['sha256', 'SHA256'], ['sha1', 'SHA1'], ['sha512', 'SHA512']], step.hash || 'sha256', v => { step.hash = v; }));
    }
    if (step.dir === 'verify') {
      box.appendChild(mk('input', 'k', step.signature, '签名(base64)', v => { step.signature = v; }));
    }
    const ta = document.createElement('textarea');
    ta.className = 'rsakey'; ta.value = step.key || ''; ta.placeholder = 'PEM 密钥（公钥或私钥）';
    ta.addEventListener('input', () => { step.key = ta.value; });
    box.appendChild(ta);

    const infoBtn = document.createElement('button');
    infoBtn.className = 'btn ghost tiny';
    infoBtn.textContent = '密钥信息';
    infoBtn.addEventListener('click', async () => {
      const r = await window.api.rsaInspect({ pem: step.key });
      if (r && r.ok) window.alert('类型：' + r.type + '\n位数：' + r.bits + '\n指纹：' + String(r.fingerprintSha256).slice(0, 32) + '…');
      else toast('解析失败：' + ((r && r.error) || ''), 'err');
    });
    box.appendChild(infoBtn);

    if (step.dir === 'sign') {
      const cmpBtn = document.createElement('button');
      cmpBtn.className = 'btn ghost tiny';
      cmpBtn.textContent = '复算签名';
      cmpBtn.addEventListener('click', async () => {
        const r = await window.api.rsaCompareSignature({
          pem: step.key, data: $('cryptInput').value, signature: step.signature || '', hash: step.hash || 'sha256'
        });
        if (!r || !r.ok) { toast('复算失败：' + ((r && r.error) || ''), 'err'); return; }
        toast(r.match ? '签名一致（PKCS#1 v1.5 确定性）' : '签名不一致', r.match ? 'ok' : 'err');
      });
      box.appendChild(cmpBtn);
    }

    if (step.dir === 'encrypt') {
      const warn = document.createElement('span');
      warn.style.cssText = 'font-size:11px;color:#a86a00';
      warn.textContent = 'RSA 加密含随机填充，无法复算比对；需私钥解密核对';
      box.appendChild(warn);
    }
  } else if (step.type === 'sm2') {
    box.appendChild(sel([['verify', '验签'], ['sign', '签名'], ['encrypt', '公钥加密'], ['decrypt', '私钥解密']], step.dir, v => { step.dir = v; renderCrypt(); }));
    box.appendChild(sel([['C1C3C2', 'C1C3C2'], ['C1C2C3', 'C1C2C3']], step.sm2Mode || 'C1C3C2', v => { step.sm2Mode = v; }));
    if (step.dir === 'verify' || step.dir === 'sign') {
      box.appendChild(mk('input', 'k', step.userId, 'userId', v => { step.userId = v; }));
    }
    if (step.dir === 'verify') {
      box.appendChild(mk('input', 'k', step.publicKey, '公钥 hex(04||x||y)', v => { step.publicKey = v; }));
      box.appendChild(mk('input', 'iv', step.signature, '签名', v => { step.signature = v; }));
      box.appendChild(sel([['base64', '签名=base64'], ['hex', '签名=hex']], step.sigEnc || 'base64', v => { step.sigEnc = v; }));
    } else if (step.dir === 'sign' || step.dir === 'decrypt') {
      box.appendChild(mk('input', 'k', step.privateKey, '私钥 hex', v => { step.privateKey = v; }));
      if (step.dir === 'decrypt') {
        box.appendChild(sel([['hex', '密文=hex'], ['base64', '密文=base64']], step.cipherEnc || 'hex', v => { step.cipherEnc = v; }));
      }
    } else {
      box.appendChild(mk('input', 'k', step.publicKey, '公钥 hex(04||x||y)', v => { step.publicKey = v; }));
    }
  } else if (step.type === 'hash') {
    box.appendChild(sel([['md5', 'MD5'], ['sha1', 'SHA1'], ['sha256', 'SHA256'], ['sha512', 'SHA512']], step.alg, v => { step.alg = v; }));
  } else if (step.type === 'hmac') {
    box.appendChild(sel([['sha256', 'HMAC-SHA256'], ['sha1', 'HMAC-SHA1'], ['md5', 'HMAC-MD5']], step.alg, v => { step.alg = v; }));
    box.appendChild(mk('input', 'k', step.key, 'key', v => { step.key = v; }));
    box.appendChild(sel([['utf8', 'utf8'], ['hex', 'hex'], ['base64', 'base64']], step.keyEnc, v => { step.keyEnc = v; }));
  } else {
    box.appendChild(sel([['decode', '解码'], ['encode', '编码']], step.dir, v => { step.dir = v; }));
  }

  const tools = document.createElement('span');
  tools.className = 'crypt-tools';
  const mkBtn = (label, title, fn) => {
    const b = document.createElement('button');
    b.className = 'btn ghost tiny'; b.textContent = label; b.title = title || '';
    b.addEventListener('click', fn);
    tools.appendChild(b);
  };
  mkBtn('↑', '上移', () => { if (i > 0) { const a = cryptState.steps; [a[i - 1], a[i]] = [a[i], a[i - 1]]; renderCrypt(); } });
  mkBtn('↓', '下移', () => { const a = cryptState.steps; if (i < a.length - 1) { [a[i + 1], a[i]] = [a[i], a[i + 1]]; renderCrypt(); } });
  mkBtn('复制', '复制该步骤', () => { cryptState.steps.splice(i + 1, 0, JSON.parse(JSON.stringify(step))); renderCrypt(); });
  mkBtn(step.enabled === false ? '启用' : '停用', '临时跳过该步骤', () => { step.enabled = step.enabled === false ? true : false; renderCrypt(); });
  mkBtn('删除', '删除该步骤', () => { cryptState.steps.splice(i, 1); renderCrypt(); });
  box.appendChild(tools);
  return box;
}

function renderCrypt() {
  const box = $('cryptSteps');
  if (!cryptState.steps.length) { box.innerHTML = '<div class="empty-tip">还没有步骤：用下面的按钮添加（顺序即执行顺序）</div>'; return; }
  box.innerHTML = '';
  cryptState.steps.forEach((s, i) => box.appendChild(cryptStepEl(s, i)));
}

function cryptReq(extra) {
  return Object.assign({
    input: $('cryptInput').value,
    inputEnc: $('cryptInEnc').value,
    outputEnc: $('cryptOutEnc').value,
    steps: cryptState.steps
  }, extra || {});
}

async function runCrypt() {
  if (!cryptState.steps.length) { toast('先添加至少一个步骤', 'err'); return; }
  const r = await window.api.cryptRun(cryptReq());
  $('cryptOutput').textContent = r.ok ? (r.output + '\n\n（' + r.size + ' 字节）') : ('失败：' + r.error);
  if (!r.ok) toast('运行失败：' + r.error, 'err');
}

async function verifyCrypt() {
  const expected = $('cryptExpected').value;
  if (!expected) { toast('请填写预期密文', 'err'); return; }
  const r = await window.api.cryptVerify(cryptReq({ plain: $('cryptInput').value, expected, expectedEnc: $('cryptOutEnc').value }));
  if (!r.ok) { $('cryptOutput').textContent = '失败：' + r.error; return; }
  $('cryptOutput').textContent = (r.match ? '✅ 一致：算法与参数正确\n\n' : ('❌ 不一致（我算出 ' + r.gotLen + ' 字符，预期 ' + r.expLen + '；首个差异位置 ' + (r.diff >= 0 ? r.diff : '长度不同') + '）\n\n')) + r.output;
  toast(r.match ? '验证通过' : '不一致', r.match ? 'ok' : 'err');
}

function cryptFromCapture() {
  const e = capState.entries.find(x => x.id === capState.selected);
  if (!e) { toast('先在「请求」里点一条记录', 'err'); return; }
  $('cryptInput').value = e.postData || e.body || '';
  $('cryptInEnc').value = 'utf8';
  toast('已导入该请求的' + (e.postData ? '请求体' : '响应体'), 'ok');
}

function b64ToText(b) {
  try {
    const bin = atob(String(b || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  } catch (e) { return ''; }
}

function isUsableProbe(p) {
  const d = p && p.data;
  if (!d) return false;
  if (p.type === 'crypto.subtle') return !!(d.cipherB64 || d.resultB64 || d.dataB64);
  if (p.type === 'jsencrypt') return !!(d.outputB64 || d.output);
  if (p.type === 'cryptojs') return !!(d.outputB64 || d.outputStr) && !!(d.keyB64 || d.keyHex || d.keyStr);
  if (p.type === 'sm2') return !!(d.publicKey || d.privateKey);
  if (p.type === 'sm4') return !!(d.keyB64 || d.keyHex) && !!(d.outputB64 || d.outputB64Full || d.outputStr);
  return false;
}

function probeCipherType(algName) {
  if (!algName) return 'aes';
  if (algName.indexOf('AES') === 0) return 'aes';
  if (algName.indexOf('DES') === 0 && algName.indexOf('3DES') < 0) return 'des';
  return 'aes';
}

function probeMode(algName, modeName) {
  const src = (modeName || algName || '').toUpperCase();
  if (src.indexOf('GCM') >= 0) return 'gcm';
  if (src.indexOf('CTR') >= 0) return 'ctr';
  if (src.indexOf('CFB') >= 0) return 'cfb';
  if (src.indexOf('OFB') >= 0) return 'ofb';
  if (src.indexOf('ECB') >= 0) return 'ecb';
  return 'cbc';
}

// 把一条探针事件还原成“反向步骤”：探针里加密 → 工作台解密；探针里解密 → 工作台加密
async function applyProbeToCrypt(p) {
  if (!isUsableProbe(p)) { toast('这条探针事件缺少 key 或密文，无法还原', 'err'); return; }
  const d = p.data;
  let step = null;
  let cipherB64 = '';
  let plainText = '';

  if (p.type === 'crypto.subtle') {
    const isEncrypt = d.op === 'encrypt';
    const type = probeCipherType(d.algoName);
    const mode = probeMode(d.algoName, '');
    cipherB64 = isEncrypt ? (d.cipherB64 || d.resultB64) : d.dataB64;
    plainText = isEncrypt ? (d.dataStr || b64ToText(d.dataB64)) : (d.resultStr || b64ToText(d.resultB64));
    let keyB64 = d.keyB64 || '';
    if (!keyB64 && d.keyId) {
      const imp = capState.probes.slice().reverse().find(x => x.type === 'crypto.importKey' && x.data && x.data.keyId === d.keyId && x.data.keyB64);
      if (imp) keyB64 = imp.data.keyB64;
    }
    step = {
      type, mode, dir: isEncrypt ? 'decrypt' : 'encrypt',
      key: keyB64, keyEnc: 'base64',
      iv: d.ivB64 || '', ivEnc: 'base64',
      padding: mode === 'gcm' ? 'none' : 'auto',
      authTag: mode === 'gcm' ? (d.authTagB64 || '') : '',
      authTagEnc: 'base64'
    };
  } else if (p.type === 'cryptojs') {
    const isEncrypt = d.op === 'encrypt';
    const type = d.alg === 'TripleDES' ? '3des' : (d.alg === 'DES' ? 'des' : 'aes');
    const mode = probeMode('', d.mode);
    const keyB64 = d.keyB64 || '';
    const keyHex = d.keyHex || '';
    plainText = isEncrypt ? d.input : (d.outputStr || '');
    const ciphertext = isEncrypt ? (d.outputB64Full || d.outputB64 || '') : (d.inputB64Full || d.inputB64 || (d.input ? btoa(d.input) : ''));

    // 口令模式：CryptoJS 输出带 Salted__ 头，salt 自动拆出并走 KDF
    if (d.keyStr) {
      const r = await window.api.cryptojsStep({ passphrase: d.keyStr, ciphertextB64: ciphertext, mode });
      if (!r || !r.ok) { toast('口令模式还原失败：' + ((r && r.error) || ''), 'err'); return; }
      cryptState.steps = [r.step];
      $('cryptInput').value = r.ciphertextB64;
      $('cryptInEnc').value = 'base64';
      $('cryptOutEnc').value = 'utf8';
      $('cryptExpected').value = plainText || '';
      renderCrypt();
      await runCrypt();
      const got = $('cryptOutput').textContent.split('\n')[0];
      toast(got === plainText ? '已按口令模式还原并解密成功（salt 已自动拆分）' : '已带入，但明文不一致，请核对口令/模式', got === plainText ? 'ok' : 'err');
      return;
    }

    if (!keyB64 && !keyHex) { toast('CryptoJS 事件没有 key，无法还原', 'err'); return; }
    cipherB64 = ciphertext;
    step = {
      type, mode, dir: isEncrypt ? 'decrypt' : 'encrypt',
      key: keyB64 || keyHex, keyEnc: keyB64 ? 'base64' : 'hex',
      iv: d.ivB64 || '', ivEnc: 'base64',
      padding: 'auto'
    };
  }

  if (p.type === 'sm2') {
    const raw = String(d.publicKey || '');
    const pub = raw ? (raw.slice(0, 2).toLowerCase() === '04' ? raw : '04' + raw) : '';
    const isVerify = /Verify/i.test(d.op);
    const isSign = /Signature/i.test(d.op);
    const isDecrypt = /Decrypt/i.test(d.op);
    const isEncrypt = /Encrypt/i.test(d.op) && !isDecrypt;
    if (isDecrypt && d.privateKey) {
      cryptState.steps = [{ type: 'sm2', dir: 'decrypt', privateKey: String(d.privateKey), sm2Mode: 'C1C3C2', cipherEnc: 'hex' }];
      $('cryptInput').value = String(d.input || '');
      $('cryptInEnc').value = /^[0-9a-fA-F]+$/.test(String(d.input || '')) ? 'hex' : 'base64';
      $('cryptOutEnc').value = 'utf8';
      $('cryptExpected').value = String(d.output || '');
      renderCrypt();
      await runCrypt();
      const got = $('cryptOutput').textContent.split('\n')[0];
      toast(got && got === String(d.output || '') ? '已用探针里的私钥解密成功' : '已带入私钥解密，请核对结果', 'ok');
      return;
    }
    if (!pub) { toast('这条 SM2 事件没有可用公钥', 'err'); return; }
    if (isEncrypt) {
      cryptState.steps = [{ type: 'sm2', dir: 'encrypt', publicKey: pub, sm2Mode: 'C1C3C2' }];
      $('cryptInput').value = String(d.input || '');
      $('cryptInEnc').value = 'utf8';
      renderCrypt();
      toast('已带入 SM2 公钥加密步骤（每次密文不同，属正常随机）', 'ok');
      return;
    }
    if (isVerify || isSign) {
      const sig = String(d.signatureHex || d.signature || d.outputHex || d.output || '');
      if (!sig) { toast('这条 SM2 事件没有签名', 'err'); return; }
      cryptState.steps = [{ type: 'sm2', dir: 'verify', userId: '1234567812345678', publicKey: pub, signature: sig, sigEnc: 'hex' }];
      $('cryptInput').value = d.input || '';
      $('cryptInEnc').value = 'utf8';
      $('cryptOutEnc').value = 'utf8';
      $('cryptExpected').value = isVerify ? (String(d.output).toLowerCase() === 'true' ? 'verified' : 'invalid') : 'verified';
      renderCrypt();
      await runCrypt();
      const got = $('cryptOutput').textContent.split('\n')[0];
      toast(got === 'verified' ? '已带入公钥与签名，验签通过' : '已带入，但验签未通过（核对 userId/数据）', got === 'verified' ? 'ok' : 'err');
      return;
    }
    cryptState.steps = [{ type: 'sm2', dir: 'verify', userId: '1234567812345678', publicKey: pub, signature: '', sigEnc: 'hex' }];
    renderCrypt();
    toast('已带入公钥；SM2 加密需要私钥才能解密，工作台无法用公钥还原密文', 'ok');
    return;
  }

  if (p.type === 'sm4') {
    const keyB64 = d.keyB64 || '';
    const keyHex = d.keyHex || '';
    if (!keyB64 && !keyHex) { toast('SM4 事件没有 key，无法还原', 'err'); return; }
    const mode = String(d.mode || 'cbc').toLowerCase();
    const cipher = String(d.outputB64Full || d.outputB64 || d.outputStr || '');
    const plain = String(d.input || '');
    const isHex = /^[0-9a-fA-F]+$/.test(cipher) && cipher.length % 2 === 0;
    cryptState.steps = [{
      type: 'sm4', dir: 'decrypt', mode: mode === 'ecb' ? 'ecb' : 'cbc',
      key: keyB64 || keyHex, keyEnc: keyB64 ? 'base64' : 'hex',
      iv: d.ivB64 || '', ivEnc: 'base64', padding: 'auto'
    }];
    $('cryptInput').value = cipher;
    $('cryptInEnc').value = isHex && !d.outputB64 ? 'hex' : 'base64';
    $('cryptOutEnc').value = 'utf8';
    $('cryptExpected').value = plain;
    renderCrypt();
    await runCrypt();
    const got = $('cryptOutput').textContent.split('\n')[0];
    toast(!plain || got === plain ? '已按 SM4 带入并解密' : '已带入，但明文不一致，请核对 key/iv/模式', (!plain || got === plain) ? 'ok' : 'err');
    return;
  }

  if (p.type === 'jsencrypt') {
    const cipher = String(d.outputB64 || '');
    const plain = String(d.input || '');
    cryptState.steps = [{ type: 'rsa', dir: 'decrypt', padding: 'pkcs1', key: '', oaepHash: 'sha256' }];
    $('cryptInput').value = cipher;
    $('cryptInEnc').value = 'base64';
    $('cryptOutEnc').value = 'utf8';
    $('cryptExpected').value = plain;
    renderCrypt();
    toast('已带入 JSEncrypt 密文与公钥信息；RSA 解密需要粘贴私钥（客户端通常没有）', 'ok');
    return;
  }

  cryptState.steps = [step];
  $('cryptInput').value = cipherB64 || '';
  $('cryptInEnc').value = 'base64';
  $('cryptOutEnc').value = 'utf8';
  $('cryptExpected').value = plainText || '';
  renderCrypt();
  if (!step.key) {
    toast('已带入密文与明文，但探针没拿到 key；请在步骤里手动填写 key/iv（或使用 importKey 事件回溯）', 'err');
    return;
  }
  if (step.dir === 'decrypt') {
    runCrypt().then(() => {
      const got = $('cryptOutput').textContent.split('\n')[0];
      if (plainText && got !== plainText) toast('已带入，但解密结果与探针明文不一致，请核对 key/iv/填充', 'err');
      else toast('已带入并解密成功', 'ok');
    });
  } else {
    toast('已带入加密步骤（探针里是解密调用）', 'ok');
  }
}

function cryptFromProbe() {
  const p = capState.probes.slice().reverse().find(isUsableProbe);
  if (!p) { toast('还没有可用的探针事件（需要含 key 与密文）', 'err'); return; }
  applyProbeToCrypt(p).catch((e) => toast('带入失败：' + e.message, 'err'));
}

async function readCryptFile(ev) {
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  const text = await f.text();
  $('cryptInput').value = text;
  $('cryptInEnc').value = 'utf8';
  toast('已导入 ' + f.name + '（' + text.length + ' 字符）', 'ok');
  ev.target.value = '';
}

function saveCryptScheme() {
  const name = window.prompt('方案名称', '方案-' + new Date().toISOString().slice(0, 10));
  if (!name) return;
  let all = {};
  try { all = JSON.parse(localStorage.getItem('cryptSchemes') || '{}'); } catch (e) {}
  all[name] = { steps: cryptState.steps, inEnc: $('cryptInEnc').value, outEnc: $('cryptOutEnc').value };
  localStorage.setItem('cryptSchemes', JSON.stringify(all));
  toast('已保存方案：' + name, 'ok');
}

function loadCryptScheme() {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('cryptSchemes') || '{}'); } catch (e) {}
  const names = Object.keys(all);
  if (!names.length) { toast('还没有保存的方案', 'err'); return; }
  const name = window.prompt('输入方案名称\n\n已保存：' + names.join('、'), names[0]);
  if (!name || !all[name]) return;
  cryptState.steps = all[name].steps || [];
  $('cryptInEnc').value = all[name].inEnc || 'utf8';
  $('cryptOutEnc').value = all[name].outEnc || 'utf8';
  renderCrypt();
  toast('已加载方案：' + name, 'ok');
}


async function exportSchemeFile() {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('cryptSchemes') || '{}'); } catch (e) {}
  const list = Object.entries(all).map(([name, v]) => ({
    version: 2, name, createdAt: new Date().toISOString(), note: '',
    inputEnc: v.inEnc || 'utf8', outputEnc: v.outEnc || 'utf8', steps: v.steps || []
  }));
  if (!list.length && !cryptState.steps.length) { toast('还没有可导出的方案', 'err'); return; }
  if (cryptState.steps.length) {
    list.push({ version: 2, name: '当前方案-' + new Date().toISOString().slice(0, 16).replace('T', ' '), createdAt: new Date().toISOString(), note: '导出时的工作台当前步骤', inputEnc: $('cryptInEnc').value, outputEnc: $('cryptOutEnc').value, steps: cryptState.steps });
  }
  // 默认脱敏：要把明文口令/私钥写出去，必须再确认一次
  const redact = window.confirm('导出时是否脱敏？\n\n确定 = 脱敏（去掉口令、密钥、私钥、签名等敏感值，保留结构与算法）\n取消 = 进入“完整导出”确认');
  let finalRedact = redact;
  if (!redact) {
    if (!window.confirm('确认完整导出？导出的 JSON 里会包含明文口令 / 私钥 / 密钥，请勿外发或提交到仓库。')) return;
    finalRedact = false;
  }
  const outList = finalRedact ? list.map(redactScheme) : list;
  const json = JSON.stringify({ version: 2, redacted: finalRedact, schemes: outList }, null, 2);
  const r = await window.api.schemeExportFile({ name: redact ? '加解密方案-脱敏' : '加解密方案', json });
  if (r && r.ok) toast('已导出 ' + list.length + ' 个方案：' + r.file, 'ok');
  else if (r && !r.cancelled) toast('导出失败：' + (r.msg || ''), 'err');
}

async function importSchemeFile() {
  const r = await window.api.schemeImportFile();
  if (!r || r.cancelled) return;
  if (!r.ok) { toast('导入失败：' + (r.error || ''), 'err'); return; }
  let all = {};
  try { all = JSON.parse(localStorage.getItem('cryptSchemes') || '{}'); } catch (e) {}
  let added = 0, replaced = 0;
  (r.schemes || []).forEach(s => {
    if (!s || !s.name) return;
    if (all[s.name]) replaced++; else added++;
    all[s.name] = { steps: s.steps || [], inEnc: s.inputEnc || 'utf8', outEnc: s.outputEnc || 'utf8' };
  });
  localStorage.setItem('cryptSchemes', JSON.stringify(all));
  toast('已导入：新增 ' + added + '，替换 ' + replaced, 'ok');
}


const REDACT_KEYS = ['password', 'key', 'privateKey', 'signature', 'authTag'];
function redactScheme(s) {
  const clone = JSON.parse(JSON.stringify(s || {}));
  clone.redacted = true;
  clone.steps = (clone.steps || []).map(st => {
    const copy = Object.assign({}, st);
    REDACT_KEYS.forEach(k => {
      if (copy[k] !== undefined && copy[k] !== '') {
        copy[k + 'OriginalLength'] = String(copy[k]).length;
        copy[k] = '<已脱敏>';
      }
    });
    if (copy.keySource === 'kdf' && copy.password === '<已脱敏>') copy.kdfNote = '需要使用者自行填写口令';
    return copy;
  });
  return clone;
}


function unusableReason(p) {
  const d = (p && p.data) || {};
  if (!p) return '无效事件';
  if (['fetch', 'xhr', 'base64'].includes(p.type)) return '这是网络/编码事件，没有密钥，不能自动还原；请在「请求」标签查看报文';
  if (p.type === 'crypto.subtle') {
    if (!d.keyB64 && !d.keyId) return '没有 key 信息，也没有密文';
    return '缺少密文或明文，无法还原';
  }
  if (p.type === 'cryptojs') return '该调用没有传入 key（可能来自闭包），或没有密文';
  if (p.type === 'sm2') return '该 SM2 调用没有公钥/私钥参数';
  if (p.type === 'sm4') return '该 SM4 调用没有 key 参数';
  return '缺少 key 或密文';
}


async function autoTryCrypt() {
  const ciphertext = $('cryptInput').value.trim();
  if (!ciphertext) { toast('先把密文粘到输入框（或从抓包导入）', 'err'); return; }
  const keys = [];
  const ivs = [];
  capState.probes.forEach(p => {
    const d = p.data || {};
    if (d.keyB64) keys.push(d.keyB64);
    if (d.keyHex && /^[0-9a-fA-F]+$/.test(d.keyHex)) keys.push(btoa(d.keyHex.match(/../g).map(h => String.fromCharCode(parseInt(h, 16))).join('')));
    if (d.keyStr) keys.push(btoa(unescape(encodeURIComponent(d.keyStr))));
    if (d.ivB64) ivs.push(d.ivB64);
  });
  cryptState.steps.forEach(s => {
    if (s.key && !s.keySource) {
      try {
        if (s.keyEnc === 'base64') keys.push(s.key);
        else if (s.keyEnc === 'hex') keys.push(btoa(s.key.match(/../g).map(h => String.fromCharCode(parseInt(h, 16))).join('')));
        else keys.push(btoa(unescape(encodeURIComponent(s.key))));
      } catch (e) {}
    }
    if (s.iv) {
      try {
        if (s.ivEnc === 'base64') ivs.push(s.iv);
        else if (s.ivEnc === 'hex') ivs.push(btoa(s.iv.match(/../g).map(h => String.fromCharCode(parseInt(h, 16))).join('')));
        else ivs.push(btoa(unescape(encodeURIComponent(s.iv))));
      } catch (e) {}
    }
  });
  $('cryptOutput').textContent = '自动尝试中…（key 候选 ' + keys.length + '，iv 候选 ' + ivs.length + '）';
  const r = await window.api.cryptAutoTry({ ciphertext, keys: Array.from(new Set(keys)), ivs: Array.from(new Set(ivs)) });
  if (!r || !r.ok) { $('cryptOutput').textContent = '失败：' + ((r && r.error) || ''); return; }
  if (!r.count) {
    $('cryptOutput').textContent = '没有命中。\n\n说明：探针里没有可用的 key/iv，或密文不是 AES/SM4 的 CBC/ECB/CTR 格式。\n'
      + 'key 候选 ' + r.keys + ' 个，iv 候选 ' + r.ivs + ' 个。\n\n'
      + '请确认：页面是否把 key 放在服务端、WASM 或闭包里（这类无法本地解密）。';
    return;
  }
  const lines = r.results.map((x, i) => (i + 1) + '. ' + x.alg + ' / ' + x.padding + ' / ' + x.key + ' / ' + x.iv + (x.json ? ' [JSON]' : '') + '\n   ' + x.plaintext);
  $('cryptOutput').textContent = '命中 ' + r.count + ' 个候选（按可信度排序）：\n\n' + lines.join('\n\n');
  const best = r.results[0];
  const type = best.type || (/^SM4/.test(best.alg) ? 'sm4' : 'aes');
  cryptState.steps = [{
    type, dir: 'decrypt', mode: best.mode, key: best.keyB64, keyEnc: 'base64',
    iv: best.mode === 'ecb' ? '' : best.ivB64, ivEnc: 'base64',
    padding: best.padding === 'none' ? 'none' : 'auto'
  }];
  renderCrypt();
  toast('已用最佳候选生成步骤，可点「运行」复核', 'ok');
}


let ctxTimer = null;

async function ctxRecheck(silent) {
  const r = await window.api.ctxRecheck();
  if (!r || !r.ok) { if (!silent) toast('复查失败：' + ((r && r.error) || ''), 'err'); return; }
  if (r.back) toast('发现 ' + r.back + ' 项被程序重新写回，可再次禁用或锁定', 'err');
  else if (!silent) toast('复查完成：没有被写回的项', 'ok');
  loadCtxMenu(true);
}

async function loadCtxMenu(keepScroll) {
  const box = $('ctxRows'); box.innerHTML = '<div class="loading">正在读取注册表…</div>';
  const r = await window.api.ctxScan();
  if (!r || !r.ok) { box.innerHTML = '<div class="empty-tip">读取失败：' + ((r && r.error) || '') + '</div>'; return; }
  const items = r.items || [];
  state.ctxItems = items;
  const offN = items.filter(x => x.disabled || String(x.display||'').indexOf('[已禁用]') === 0).length;
  const lockN = items.filter(x => x.locked).length;
  if ($('ctxSummary')) $('ctxSummary').textContent = '共 ' + items.length + ' 项 · 已禁用 ' + offN + ' · 已锁定 ' + lockN;
  state.ctxItems = items;
  updateCtxSummary();
  renderCtxRows();
}

function updateCtxSummary() {
  const items = state.ctxItems || [];
  const offN = items.filter(x => x.disabled || String(x.display||'').indexOf('[已禁用]') === 0).length;
  const lockN = items.filter(x => x.locked).length;
  if ($('ctxSummary')) $('ctxSummary').textContent = '共 ' + items.length + ' 项 · 已禁用 ' + offN + ' · 已锁定 ' + lockN;
}

function reorderCtx() {
  const items = state.ctxItems || [];
  items.sort((a, b) => {
    const rank = (x) => ((x.disabled || String(x.display||'').indexOf('[已禁用]') === 0) ? 0 : (x.locked ? 1 : 2));
    const d = rank(a) - rank(b);
    if (d) return d;
    return String(a.display || '').localeCompare(String(b.display || ''), 'zh');
  });
}

function ctxGroupKey(it) {
  const strip = (s) => String(s || '').replace(/(Download|Portable|optimized|\d+)$/i, '');
  const d = String(it.display || '');
  const m = d.match(/^([A-Za-z][A-Za-z0-9_\-]{3,})/);
  if (m) { const k = strip(m[1]); if (k.length >= 4) return k; }
  const n = String(it.name || '');
  const m2 = n.match(/^([A-Za-z][A-Za-z0-9_\-]{3,})/);
  if (m2) { const k = strip(m2[1]); if (k.length >= 4) return k; }
  return '';
}

async function batchGroup(key, enable) {
  const list = (state.ctxItems || []).filter(it => ctxGroupKey(it) === key);
  const todo = list.filter(it => enable ? (it.disabled || String(it.display||'').indexOf('[已禁用]') === 0) : !it.disabled);
  if (!todo.length) { toast(enable ? '该组已全部启用' : '该组已全部禁用', 'ok'); return; }
  if (!window.confirm((enable ? '启用' : '禁用') + '分组「' + key + '」的 ' + todo.length + ' 项？')) return;
  const res = await window.api.ctxBatch({ action: enable ? 'enable' : 'disable', paths: todo.map(x => x.path) });
  if (res && res.results) {
    const map = new Map(res.results.map(x => [x.path, x.ok]));
    todo.forEach(it => {
      if (!map.get(it.path)) return;
      it._display = it._display || it.display;
      it.disabled = !enable;
      it.display = it.disabled ? ('[已禁用] ' + (it.name || it._display)) : (it._display || it.name);
    });
  }
  updateCtxSummary();
  renderCtxRows();
  toast((enable ? '已启用 ' : '已禁用 ') + ((res && res.okCount) || 0) + ' 项' + ((res && res.failCount) ? ('，失败 ' + res.failCount) : ''), (res && res.failCount) ? 'err' : 'ok');
}

function renderCtxRows() {
  const box = $('ctxRows');
  if (!box) return;
  reorderCtx();
  const items = state.ctxItems || [];
  const q = ($('ctxSearch') && $('ctxSearch').value || '').trim().toLowerCase();
  const shown = q ? items.filter(it => ((it.display||'') + ' ' + (it.name||'') + ' ' + (it.base||'') + ' ' + (it.root||'') + ' ' + (it.command||'') + ' ' + (it.clsid||'')).toLowerCase().includes(q)) : items;
  box.innerHTML = '';
  if (!shown.length) { box.innerHTML = '<div class="empty-tip">没有匹配的条目</div>'; return; }
  const counts = {};
  shown.forEach(it => { const k = ctxGroupKey(it); if (k) counts[k] = (counts[k] || 0) + 1; });
  let lastGroup = null;
  shown.forEach(it => {
    const gk = ctxGroupKey(it);
    if (gk && counts[gk] >= 2 && gk !== lastGroup) {
      lastGroup = gk;
      const head = document.createElement('div'); head.className = 'sys-row ctx group-head';
      const nm = document.createElement('div'); nm.className = 'cell name'; nm.textContent = '分组：' + gk + '（' + counts[gk] + ' 项）'; head.appendChild(nm);
      const tp = document.createElement('div'); tp.className = 'cell muted'; tp.textContent = '分组'; head.appendChild(tp);
      const lo = document.createElement('div'); lo.className = 'cell muted'; lo.textContent = '—'; head.appendChild(lo);
      const members = shown.filter(x => ctxGroupKey(x) === gk);
      const offN = members.filter(x => x.disabled || String(x.display||'').indexOf('[已禁用]') === 0).length;
      const stt = document.createElement('div'); stt.className = 'cell';
      stt.innerHTML = offN === members.length ? '<span class="ctx-off-text">已禁用</span>' : (offN === 0 ? '<span class="pill on">启用中</span>' : '<span class="ctx-off-text">部分禁用</span>');
      head.appendChild(stt);
      const act = document.createElement('div'); act.className = 'cell act';
      const off = document.createElement('button'); off.className = 'btn ghost tiny danger'; off.textContent = '关闭分组';
      off.addEventListener('click', () => batchGroup(gk, false)); act.appendChild(off);
      const on = document.createElement('button'); on.className = 'btn ghost tiny success'; on.textContent = '打开分组';
      on.addEventListener('click', () => batchGroup(gk, true)); act.appendChild(on);
      head.appendChild(act);
      box.appendChild(head);
    }
    if (!gk || counts[gk] < 2) lastGroup = null;
    const row = document.createElement('div'); row.className = 'sys-row ctx';
    const name = document.createElement('div'); name.className = 'cell name'; name.textContent = it.display || it.name; name.title = it.path; row.appendChild(name);
    const type = document.createElement('div'); type.className = 'cell muted'; type.textContent = it.type; row.appendChild(type);
    const loc = document.createElement('div'); loc.className = 'cell muted'; loc.textContent = it.root + ' · ' + it.base; loc.title = it.path; row.appendChild(loc);
    const off = !!(it.disabled || String(it.display || '').indexOf('[已禁用]') === 0);
    const st = document.createElement('div'); st.className = 'cell'; st.innerHTML = it.locked ? '<span class="pill locked">已锁定</span>' : (off ? '<span class="ctx-off-text">已禁用</span>' : '<span class="pill on">启用中</span>'); row.appendChild(st);
    const act = document.createElement('div'); act.className = 'cell act';
    const b = document.createElement('button'); b.className = 'btn ghost tiny ' + (it.disabled ? 'success' : 'danger');
    b.textContent = off ? '启用' : '禁用';
    b.title = it.disabled ? '从备份恢复该注册表项' : '导出注册表备份后删除该项';
    b.addEventListener('click', async () => {
      if (!off && !window.confirm('禁用「' + (it.display || it.name) + '」？\n\n会先导出注册表备份，可随时恢复。')) return;
      const req = { path: it.path };
      const wasDisabled = !!off;
      let res = null;
      if (!wasDisabled) res = await window.api.ctxDisable(req);
      else if (it.disabledBy === '备份') res = await window.api.ctxEnable(req);
      else res = await window.api.ctxEnableKey(req);
      if (res && res.ok) {
        it._display = it._display || it.display;
        it.disabled = !wasDisabled;
        it.display = it.disabled ? ('[已禁用] ' + (it.name || it._display)) : (it._display || it.name);
        updateCtxSummary();
        renderCtxRows();
      }
      toast(res && res.ok ? (wasDisabled ? '已启用（已恢复注册表）' : '已禁用并备份') : ('失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
    });
    act.appendChild(b);
    const lk = document.createElement('button');
    lk.className = 'btn ghost tiny ' + (it.locked ? 'success' : 'danger');
    lk.textContent = it.locked ? '解锁' : '锁定';
    lk.title = it.locked ? '解除锁定并尽力恢复注册表' : '锁定：删除该项并记住，被程序写回时自动删除';
    lk.addEventListener('click', async () => {
      if (!it.locked && !window.confirm('锁定「' + (it.display || it.name) + '」？\n\n会先备份注册表，之后每次复查发现被写回都会自动删除。')) return;
      const req = { path: it.path, label: it.display || it.name, clsid: it.clsid || '' };
      const wasLocked = !!it.locked;
      const res = wasLocked ? await window.api.ctxUnlockKey(req) : await window.api.ctxLockKey(req);
      if (res && res.ok) {
        it._display = it._display || it.display;
        it.locked = !wasLocked;
        it.disabled = it.locked;
        it.display = it.disabled ? ('[已禁用] ' + (it.name || it._display)) : (it._display || it.name);
        updateCtxSummary();
        renderCtxRows();
      }
      toast(res && res.ok ? (wasLocked ? '已解锁' : '已锁定') : ('操作失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
    });
    act.appendChild(lk);
    row.appendChild(act);
    box.appendChild(row);
  });
  if (r.refreshing) setTimeout(loadPower, 1500);
}



async function loadPower() {
  const cards = $('powerCards'), box = $('powerRows');
  if (!cards || !box) return;
  cards.innerHTML = '<div class="power-card"><b>正在读取 powercfg（约 5-8 秒）…</b><span class="v">—</span></div>';
  box.innerHTML = '';
  const r = await window.api.powerStatus();
  if (!r || !r.ok) { cards.innerHTML = '<div class="power-card warn"><b>读取失败</b><span class="v">' + ((r && r.error) || '') + '</span></div>'; return; }
  const fmt = (s) => (s > 0 ? Math.round(s / 60) + ' 分钟' : '从不');
  const card = (label, value, cls) => '<div class="power-card ' + (cls || '') + '"><b>' + label + '</b><span class="v">' + value + '</span></div>';
  cards.innerHTML =
    card('熄屏超时', fmt(r.monitorTimeout), r.monitorTimeout > 0 ? 'ok' : 'warn') +
    card('睡眠超时', fmt(r.sleepTimeout), r.sleepTimeout > 0 ? 'ok' : 'warn') +
    card('屏保锁屏', r.screenSaverActive ? fmt(r.screenSaverTimeout) : '未启用', r.screenSaverActive ? 'ok' : 'warn') +
    card('阻止项', (r.total || 0) + ' 个', (r.displayBlockers || r.systemBlockers) ? 'warn' : 'ok');
  const items = r.items || [];
  if (r.refreshing && !items.length) {
    box.innerHTML = '<div class="empty-tip">正在后台读取 powercfg（约 2 秒），稍自动刷新…</div>';
    setTimeout(loadPower, 1500);
    return;
  }
  if (!items.length) { box.innerHTML = '<div class="empty-tip">没有程序在阻止熄屏或睡眠</div>'; return; }
  items.forEach(it => {
    const row = document.createElement('div'); row.className = 'sys-row power';
    const kind = document.createElement('div'); kind.className = 'cell'; kind.textContent = it.kind; row.appendChild(kind);
    const type = document.createElement('div'); type.className = 'cell muted'; type.textContent = it.type; row.appendChild(type);
    const name = document.createElement('div'); name.className = 'cell name'; name.textContent = it.name || it.path || '未知'; name.title = it.path || ''; row.appendChild(name);
    const reason = document.createElement('div'); reason.className = 'cell muted'; reason.textContent = it.reason || '—'; row.appendChild(reason);
    const act = document.createElement('div'); act.className = 'cell act';
    if (it.pid) {
      const b = document.createElement('button'); b.className = 'btn ghost tiny danger'; b.textContent = '结束进程'; b.title = '进程结束可能丢失未保存数据';
      b.addEventListener('click', async () => {
        if (!window.confirm('结束「' + (it.name || it.path) + '」（PID ' + it.pid + '）？')) return;
        const res = await window.api.powerKill({ pid: it.pid });
        toast(res && res.ok ? '已结束' : ('失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
        loadPower();
      });
      act.appendChild(b);
    } else {
      act.innerHTML = '<span class="hint">驱动/系统占用</span>';
    }
    row.appendChild(act);
    box.appendChild(row);
  });
}


function ctxMatched() {
  const items = state.ctxItems || [];
  const q = ($('ctxSearch') && $('ctxSearch').value || '').trim().toLowerCase();
  if (!q) return [];
  return items.filter(it => ((it.display||'') + ' ' + (it.name||'') + ' ' + (it.base||'') + ' ' + (it.command||'')).toLowerCase().includes(q));
}

async function batchCtx(enable) {
  const list = ctxMatched();
  if (!list.length) { toast('先在搜索框输入关键字，再点批量操作', 'err'); return; }
  const todo = list.filter(it => enable ? (it.disabled || String(it.display||'').indexOf('[已禁用]') === 0) : !it.disabled);
  if (!todo.length) { toast(enable ? '匹配项都已启用' : '匹配项都已禁用', 'ok'); return; }
  if (!window.confirm((enable ? '启用' : '禁用') + ' 匹配的 ' + todo.length + ' 项？')) return;
  const res = await window.api.ctxBatch({ action: enable ? 'enable' : 'disable', paths: todo.map(x => x.path) });
  if (res && res.results) {
    const map = new Map(res.results.map(x => [x.path, x.ok]));
    todo.forEach(it => {
      if (!map.get(it.path)) return;
      it._display = it._display || it.display;
      it.disabled = !enable;
      it.display = it.disabled ? ('[已禁用] ' + (it.name || it._display)) : (it._display || it.name);
    });
  }
  updateCtxSummary();
  renderCtxRows();
  toast((enable ? '已启用 ' : '已禁用 ') + ((res && res.okCount) || 0) + ' 项' + ((res && res.failCount) ? ('，失败 ' + res.failCount) : ''), (res && res.failCount) ? 'err' : 'ok');
}


let __qaDir = '';

async function loadQa() {
  const cards = $('qaCards'), box = $('qaRows');
  if (!cards || !box) return;
  cards.innerHTML = '<div class="power-card"><b>读取中…</b><span class="v">—</span></div>';
  box.innerHTML = '';
  const r = await window.api.qaStatus();
  if (!r || !r.ok) { cards.innerHTML = '<div class="power-card warn"><b>读取失败</b><span class="v">' + ((r && r.error) || '') + '</span></div>'; return; }
  __qaDir = (r.path || '').replace(/[\\/][^\\/]+$/, '');
  const size = r.size ? (r.size / 1024).toFixed(0) + ' KB' : '—';
  const card = (label, value, cls) => '<div class="power-card ' + (cls || '') + '"><b>' + label + '</b><span class="v">' + value + '</span></div>';
  cards.innerHTML =
    card('固定项文件', r.exists ? '存在' : '不存在', r.exists ? 'ok' : 'warn') +
    card('文件大小', size, 'ok') +
    card('最后写入', r.mtime || '—', 'ok') +
    card('备份数量', String(r.backupCount || 0), (r.backupCount || 0) > 0 ? 'ok' : 'warn') +
    card('Explorer 异常(7天)', String(r.explorerCrashes || 0), (r.explorerCrashes || 0) ? 'warn' : 'ok');
  if ($('chkQaAuto')) $('chkQaAuto').checked = !!r.autoTask;
  window.__qaMirrorDir = r.mirrorDir || '';
  if ($('qaMirrorInput')) $('qaMirrorInput').value = r.mirrorDir || '';
  const list = r.backups || [];
  if (!list.length) { box.innerHTML = '<div class="empty-tip">还没有备份，点右上角「立即备份」</div>'; return; }
  list.forEach(b => {
    const row = document.createElement('div'); row.className = 'sys-row qa';
    const nm = document.createElement('div'); nm.className = 'cell name'; nm.textContent = b.name; nm.title = b.name; row.appendChild(nm);
    const sz = document.createElement('div'); sz.className = 'cell muted'; sz.textContent = (b.size / 1024).toFixed(0) + ' KB'; row.appendChild(sz);
    const tm = document.createElement('div'); tm.className = 'cell muted'; tm.textContent = b.time; row.appendChild(tm);
    const act = document.createElement('div'); act.className = 'cell act';
    const btn = document.createElement('button'); btn.className = 'btn ghost tiny success'; btn.textContent = '恢复';
    btn.addEventListener('click', async () => {
      if (!window.confirm('用该备份恢复快速访问固定项？\n\n会先备份当前状态，然后重启资源管理器。')) return;
      const res = await window.api.qaRestore({ name: b.name });
      toast(res && res.ok ? '已恢复，资源管理器已重启' : ('恢复失败：' + ((res && res.error) || '')), res && res.ok ? 'ok' : 'err');
      setTimeout(loadQa, 1500);
    });
    act.appendChild(btn); row.appendChild(act);
    box.appendChild(row);
  });
}


let updInfo = null;

async function checkUpdate(manual) {
  const st = $('updState');
  if (st) st.textContent = '检查中…';
  const r = await window.api.updateCheck();
  if (!r || !r.ok) {
    if (st) st.textContent = '检查失败：' + ((r && r.error) || '');
    if (manual) toast('检查更新失败：' + ((r && r.error) || ''), 'err');
    return;
  }
  updInfo = r;
  if ($('updCur')) $('updCur').textContent = 'v' + r.current;
  if ($('updLatest')) $('updLatest').textContent = r.latest ? ('v' + r.latest) : '—';
  if (r.hasUpdate) {
    if (st) st.textContent = '发现新版本';
    if ($('btnUpdInstall')) $('btnUpdInstall').disabled = false;
    if (manual) toast('发现新版本 v' + r.latest, 'ok');
  } else {
    if (st) st.textContent = '已是最新';
    if ($('btnUpdInstall')) $('btnUpdInstall').disabled = true;
    if (manual) toast('已是最新版本', 'ok');
  }
}

async function installUpdate() {
  const btn = $('btnUpdInstall');
  const st = $('updState');
  if (!updInfo || !updInfo.hasUpdate) { toast('请先检查更新', 'err'); return; }
  btn.disabled = true;
  if (st) st.textContent = '开始下载…';
  const d = await window.api.updateDownload();
  if (!d || !d.ok) { btn.disabled = false; if (st) st.textContent = '下载失败'; toast('下载失败：' + ((d && d.error) || ''), 'err'); return; }
  if (st) st.textContent = '下载完成，准备安装…';
  if (!window.confirm('已下载 v' + updInfo.latest + ' 安装包。\n\n现在静默安装并重启？')) { btn.disabled = false; return; }
  await window.api.updateInstall();
}


async function openQuarantine() {
  const res = await window.api.recoveryList();
  const items = (res && res.items) || [];
  // 说明清楚：清理（垃圾/缓存）是永久删除，不会进隔离区；隔离区目前只接"可恢复"的删除动作。
  if (!items.length) { toast('隔离区为空：垃圾清理是永久删除，不进隔离区；大文件删除走系统回收站', 'ok'); return; }
  const mask = document.createElement('div');
  mask.style.cssText = 'position:fixed;inset:0;z-index:9998;background:rgba(15,23,42,.38);display:flex;align-items:center;justify-content:center';
  const box = document.createElement('div');
  box.style.cssText = 'width:760px;max-height:72vh;overflow:auto;background:#fff;border-radius:14px;padding:16px 18px;box-shadow:0 18px 60px rgba(0,0,0,.25)';
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px';
  const title = document.createElement('b');
  title.textContent = '隔离区（' + items.length + ' 项）';
  const ops = document.createElement('span');
  const purge = document.createElement('button');
  purge.className = 'btn ghost small';
  purge.textContent = '清理 30 天前';
  const close = document.createElement('button');
  close.className = 'btn ghost small';
  close.style.marginLeft = '8px';
  close.textContent = '关闭';
  ops.append(purge, close);
  head.append(title, ops);
  const list = document.createElement('div');
  items.forEach((it) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;align-items:center;padding:7px 4px;border-bottom:1px solid #eef2f7;font-size:12px';
    const nm = document.createElement('div');
    nm.style.cssText = 'flex:1;min-width:0;word-break:break-all;color:#3c4043';
    nm.textContent = it.original;
    const meta = document.createElement('span');
    meta.style.cssText = 'color:#7a8699;white-space:nowrap';
    meta.textContent = (it.size > 1048576 ? (it.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(it.size / 1024)) + ' KB') + ' · ' + String(it.at || '').slice(0, 16).replace('T', ' ');
    const btn = document.createElement('button');
    btn.className = 'btn ghost small';
    btn.textContent = '恢复';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const r2 = await window.api.recoveryRestore(it.id);
      if (r2 && r2.ok) { toast('已恢复到 ' + r2.restored, 'ok'); row.remove(); }
      else { btn.disabled = false; toast('恢复失败：' + ((r2 && (r2.userMessage || r2.error)) || ''), 'err'); }
    });
    row.append(nm, meta, btn);
    list.append(row);
  });
  box.append(head, list);
  mask.append(box);
  document.body.append(mask);
  const closeAll = () => mask.remove();
  close.addEventListener('click', closeAll);
  mask.addEventListener('click', (e) => { if (e.target === mask) closeAll(); });
  purge.addEventListener('click', async () => {
    if (!window.confirm('清理 30 天前的隔离文件？此操作不可恢复。')) return;
    const r3 = await window.api.recoveryPurge({ olderThanDays: 30 });
    toast(r3 && r3.ok ? ('已清理 ' + r3.removed + ' 项，释放 ' + (r3.freedBytes / 1048576).toFixed(1) + ' MB') : ('清理失败：' + ((r3 && (r3.userMessage || r3.error)) || '')), r3 && r3.ok ? 'ok' : 'err');
    if (r3 && r3.ok) { mask.remove(); openQuarantine(); }
  });
}


function applyTheme(dark) {
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
}

/* ---------------- 任务中心面板（A4） ---------------- */
// 面板打开期间：有 task-updated 推送时按 id 只改对应行 + 5s 轮询兜底；
// 推送 API 缺失时退回原来的 1s 轮询，行为保持一致。
let taskPanel = null;      // { mask, title, tableBody, empty, poll, scrollWrap }
let taskPollTimer = null;
let taskPanelRefreshTimer = null;
let taskUnsubscribe = null;

/** 推送里的状态文案（与 app/task-center.js 的 STATE_TEXT 保持一致）。 */
const TASK_STATE_TEXT = { running: '进行中', done: '已完成', failed: '失败', cancelled: '已取消' };

function taskPillClass(state) {
  if (state === 'running') return 'pill';
  if (state === 'failed') return 'pill locked';
  if (state === 'done') return 'pill on';
  return 'pill';
}

/** 合并短时间内的多次整表刷新请求（新任务 / 行已消失时才用）。 */
function scheduleTaskPanelRefresh() {
  if (!taskPanel || taskPanelRefreshTimer) return;
  taskPanelRefreshTimer = setTimeout(() => {
    taskPanelRefreshTimer = null;
    if (taskPanel) refreshTaskPanel();
  }, 120);
}

/**
 * 只按 id 更新任务面板里对应的那一行（状态 / 进度 / 消息），不重建整张表。
 * 面板没开、或收到的是面板里还没有的任务时，退回防抖整表刷新。
 */
function applyTaskPatch(payload) {
  if (!taskPanel || !payload || typeof payload !== 'object') return;
  const id = String(payload.id || '');
  if (!id) return;
  const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : {};
  const refs = taskPanel.rows;
  const rec = refs ? refs.get(id) : null;

  if (patch.removed) {
    if (rec) {
      if (rec.tr.parentNode) rec.tr.parentNode.removeChild(rec.tr);
      refs.delete(id);
    }
    if (!refs || refs.size === 0) scheduleTaskPanelRefresh();
    return;
  }

  if (!rec) { scheduleTaskPanelRefresh(); return; }

  if (typeof patch.state === 'string' && patch.state) {
    rec.pill.textContent = TASK_STATE_TEXT[patch.state] || patch.state;
    rec.pill.className = taskPillClass(patch.state);
    rec.tr.dataset.state = patch.state;
    // 已经结束的任务不该再挂着「取消」按钮
    if (patch.state !== 'running' && rec.op.textContent) rec.op.textContent = '';
  }
  if (patch.progress !== undefined && patch.progress !== null && patch.progress !== '') {
    const n = Number(patch.progress);
    if (Number.isFinite(n)) rec.progressTd.textContent = Math.round(n) + '%';
  }
  if (patch.message !== undefined || patch.error !== undefined) {
    const text = patch.message || patch.error || '';
    rec.reasonTd.textContent = text;
    rec.reasonTd.title = text;
  }
}

/** 订阅主进程 task-updated（特性检测）；订阅失败不影响 1s 轮询。 */
function startTaskPush() {
  if (taskUnsubscribe) return;
  if (!window.api || typeof window.api.onTaskUpdated !== 'function') return;
  try {
    const off = window.api.onTaskUpdated((payload) => {
      try { applyTaskPatch(payload); } catch (e) { /* 单条推送异常不打断后续 */ }
    });
    if (typeof off === 'function') {
      taskUnsubscribe = off;
      window.addEventListener('beforeunload', stopTaskPush);
    }
  } catch (e) {
    taskUnsubscribe = null;
  }
}

/** 取消订阅（beforeunload / 页面卸载时调用）。 */
function stopTaskPush() {
  if (!taskUnsubscribe) return;
  try { taskUnsubscribe(); } catch (e) {}
  taskUnsubscribe = null;
}

function stopTaskPoll() {
  if (taskPollTimer) { clearInterval(taskPollTimer); taskPollTimer = null; }
  if (taskPanelRefreshTimer) { clearTimeout(taskPanelRefreshTimer); taskPanelRefreshTimer = null; }
}

function closeTaskPanel() {
  stopTaskPoll();
  if (taskPanel && taskPanel.mask && taskPanel.mask.parentNode) taskPanel.mask.remove();
  taskPanel = null;
}

function taskCell(text, opts) {
  const o = opts || {};
  const td = document.createElement('td');
  td.textContent = text === null || text === undefined ? '' : String(text);
  td.style.cssText = 'padding:6px 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
    + (o.center ? 'text-align:center;' : '') + (o.muted ? 'color:#7a8699;' : '') + (o.css || '');
  if (o.title) td.title = String(o.title);
  return td;
}

async function refreshTaskPanel() {
  if (!taskPanel || taskPanel.busy) return;
  taskPanel.busy = true;
  let res = null;
  try { res = await window.api.tasksList(); } catch (e) { res = null; }
  if (!taskPanel) return;
  taskPanel.busy = false;
  if (!res || !res.ok) {
    taskPanel.title.textContent = '任务中心';
    taskPanel.body.textContent = '读取任务失败：' + ((res && res.error) || '未知错误');
    taskPanel.rows = new Map();
    return;
  }
  const vm = res.vm || { rows: [], total: 0, running: 0 };
  taskPanel.title.textContent = res.summary || '任务中心';
  const scrollTop = taskPanel.body.scrollTop;
  taskPanel.body.textContent = '';
  // 行级引用表：推送到达时按 id 只改对应行，不重建整表
  const refs = new Map();
  taskPanel.rows = refs;

  if (!vm.total) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:18px 2px;color:#7a8699';
    empty.textContent = '暂无任务（长任务执行时会出现在这里）';
    taskPanel.body.append(empty);
    return;
  }

  const table = document.createElement('table');
  table.style.cssText = 'width:100%;table-layout:fixed;border-collapse:collapse;font-size:12px';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  hr.style.cssText = 'color:#7a8699;font-size:11px';
  [['任务', 'left', '26%'], ['状态', 'center', '12%'], ['进度', 'center', '8%'], ['耗时', 'center', '8%'], ['说明', 'left', '34%'], ['', 'center', '12%']].forEach(([label, align, width]) => {
    const th = document.createElement('th');
    th.textContent = label;
    th.style.cssText = 'font-weight:500;padding:4px 6px;text-align:' + align + ';width:' + width;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  const tbody = document.createElement('tbody');
  const pending = taskPanel.pending || (taskPanel.pending = new Set());
  // 记住焦点位置：轮询整表重建时不把键盘焦点弄丢
  const active = document.activeElement;
  const focusedId = active && active.closest && active.closest('tr[data-id]') && active.closest('tr[data-id]').dataset.id;
  const focusedIsCancel = !!(focusedId && active.classList && active.classList.contains('btn'));

  vm.rows.forEach((row) => {
    const tr = document.createElement('tr');
    tr.dataset.id = row.id;
    tr.dataset.state = row.state;
    tr.style.cssText = 'border-top:1px solid #eef2f7';
    tr.appendChild(taskCell(row.label, { title: row.type }));
    const st = document.createElement('td');
    st.style.cssText = 'text-align:center;padding:6px 4px';
    const pill = document.createElement('span');
    pill.className = 'pill' + (row.state === 'running' ? '' : (row.state === 'failed' ? ' locked' : (row.state === 'done' ? ' on' : '')));
    pill.textContent = row.stateText;
    st.appendChild(pill);
    tr.appendChild(st);
    const progressTd = taskCell(row.progress + '%', { center: true });
    tr.appendChild(progressTd);
    tr.appendChild(taskCell(row.elapsedText, { center: true }));
    const reason = row.message || row.error || '';
    const reasonTd = taskCell(reason, { muted: true, title: reason });
    tr.appendChild(reasonTd);
    const op = document.createElement('td');
    op.style.cssText = 'text-align:center;padding:6px 4px';
    // 只有真的拿到子进程句柄的任务才显示“取消”（提权阶段取消不了，就不显示）
    if (row.state === 'running' && row.cancellable) {
      const btn = document.createElement('button');
      btn.className = 'btn ghost tiny danger';
      btn.dataset.action = 'cancel';
      btn.textContent = pending.has(row.id) ? '取消中…' : '取消';
      btn.disabled = pending.has(row.id);
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '取消中…';
        pending.add(row.id);
        const r = await window.api.taskCancel(row.id);
        if (r && r.ok) toast('已取消：' + row.label, 'ok');
        else { pending.delete(row.id); toast('取消失败：' + ((r && r.error) || '任务可能已结束'), 'err'); }
        refreshTaskPanel();
      });
      op.appendChild(btn);
    }
    tr.appendChild(op);
    tbody.appendChild(tr);
    refs.set(String(row.id), { tr, pill, progressTd, reasonTd, op });
  });

  table.append(thead, tbody);
  taskPanel.body.appendChild(table);
  taskPanel.body.scrollTop = scrollTop;
  // 运行中的任务不再出现在列表里时，清掉“取消中”标记
  vm.rows.forEach((row) => { if (row.state !== 'running') pending.delete(row.id); });
  if (focusedId) {
    const tr = tbody.querySelector('tr[data-id="' + focusedId + '"]');
    const again = tr && (focusedIsCancel ? tr.querySelector('button[data-action="cancel"]') : null);
    if (again && !again.disabled) { try { again.focus(); } catch (e) {} }
  }
}

async function openTaskPanel() {
  if (taskPanel) { await refreshTaskPanel(); return; }

  const mask = document.createElement('div');
  mask.style.cssText = 'position:fixed;inset:0;z-index:9998;background:rgba(15,23,42,.38);display:flex;align-items:center;justify-content:center';
  const box = document.createElement('div');
  box.style.cssText = 'width:720px;max-height:70vh;display:flex;flex-direction:column;background:var(--panel,#fff);border-radius:14px;padding:16px 18px;box-shadow:0 18px 60px rgba(0,0,0,.25)';
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px';
  const title = document.createElement('b');
  title.textContent = '任务中心';
  const ops = document.createElement('div');
  ops.style.cssText = 'display:flex;gap:8px';
  const clear = document.createElement('button');
  clear.className = 'btn ghost small';
  clear.textContent = '清空已完成';
  clear.title = '清除已完成 / 失败 / 已取消的任务记录（运行中的任务不受影响）';
  clear.addEventListener('click', async () => {
    const r = await window.api.tasksClear();
    if (r && r.ok) toast(r.removed ? ('已清空 ' + r.removed + ' 条已结束任务') : '没有可清空的已结束任务', 'ok');
    else toast('清空失败：' + ((r && r.error) || ''), 'err');
    refreshTaskPanel();
  });
  const close = document.createElement('button');
  close.className = 'btn ghost small';
  close.textContent = '关闭';
  close.addEventListener('click', closeTaskPanel);
  ops.append(clear, close);
  head.append(title, ops);

  const body = document.createElement('div');
  body.style.cssText = 'font-size:12px;color:#7a8699;overflow:auto;min-height:40px';

  box.append(head, body);
  mask.append(box);
  document.body.append(mask);
  mask.addEventListener('click', (e) => { if (e.target === mask) closeTaskPanel(); });

  const panel = { mask, title, body, pending: new Set(), busy: false, rows: new Map() };
  taskPanel = panel;
  await refreshTaskPanel();
  // 首次刷新期间用户可能已经关掉面板：确认还是同一个面板再开始轮询
  if (taskPanel !== panel) return;
  stopTaskPoll();
  // 有 task-updated 推送时只做 5s 兜底轮询；没有推送时保持原来的 1s 轮询
  taskPollTimer = setInterval(refreshTaskPanel, taskUnsubscribe ? 5000 : 1000);
}
