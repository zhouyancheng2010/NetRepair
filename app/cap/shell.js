/* Chrome 风格外壳：标签页 + 地址栏 + 书签栏 + 菜单 */
(function () {
  const $ = (id) => document.getElementById(id);
  const tabs = [];
  let activeId = null;
  let seq = 0;
  let home = 'https://www.hao123.com/';
  let favCache = {};

  function hostOf(u) { try { return new URL(u).host; } catch (e) { return ''; } }

  function setFav(el, text, seed, iconUrl) {
    el.innerHTML = '';
    if (iconUrl) {
      const img = document.createElement('img');
      img.src = iconUrl;
      img.onerror = () => { el.innerHTML = ''; setFav(el, text, seed, ''); };
      el.appendChild(img);
      el.style.background = 'transparent';
      return;
    }
    const f = favOf(text, seed);
    el.style.background = f.color;
    el.textContent = f.ch;
  }

  function normalize(input) {
    const s = String(input || '').trim();
    if (!s) return '';
    if (/^(https?|file|about):/i.test(s)) return s;
    if (/^[\w.-]+\.[a-z]{2,}([/:?#].*)?$/i.test(s)) return 'https://' + s;
    return 'https://www.baidu.com/s?wd=' + encodeURIComponent(s);
  }

  function activeTab() { return tabs.find(t => t.id === activeId) || null; }

  function setAddr(url) {
    if (!url || url === 'about:blank') return;
    $('addr').value = url;
    try {
      const u = new URL(url);
      $('lock').classList.toggle('insecure', u.protocol !== 'https:');
    } catch (e) { $('lock').classList.remove('insecure'); }
  }

  function setLoading(loading) {
    const btn = $('reload');
    const a = btn.querySelector('.ic-reload');
    const b = btn.querySelector('.ic-stop');
    if (a) a.classList.toggle('hide', !!loading);
    if (b) b.classList.toggle('hide', !loading);
    btn.title = loading ? '停止' : '刷新';
  }

  function favOf(text, seed) {
    const palette = ['#4285f4', '#34a853', '#fbbc04', '#ea4335', '#a142f4', '#00acc1', '#ff7043'];
    let h = 0;
    const s = String(seed || text || '?');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    const color = palette[h % palette.length];
    const ch = String(text || '?').trim().charAt(0).toUpperCase() || '?';
    return { color, ch };
  }

  function renderTabs() {
    const box = $('tabs'); box.innerHTML = '';
    tabs.forEach(t => {
      const el = document.createElement('div');
      el.className = 'tab' + (t.id === activeId ? ' active' : '');
      const fav = document.createElement('span'); fav.className = 'fav'; setFav(fav, t.title || t.url, t.url, t.favicon || favCache[hostOf(t.url)]); el.appendChild(fav);
      const title = document.createElement('span'); title.className = 't'; title.textContent = t.title || t.url || '新标签页'; el.appendChild(title);
      const x = document.createElement('button'); x.className = 'x'; x.title = '关闭';
      x.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      x.addEventListener('click', (ev) => { ev.stopPropagation(); closeTab(t.id); });
      el.appendChild(x);
      el.addEventListener('click', () => activate(t.id));
      box.appendChild(el);
    });
  }

  function activate(id) {
    activeId = id;
    tabs.forEach(t => { t.wv.classList.toggle('hidden', t.id !== id); });
    const t = activeTab();
    if (t) { setAddr(t.url || t.wv.getURL() || ''); renderTabs(); }
  }

  function closeTab(id) {
    const i = tabs.findIndex(t => t.id === id);
    if (i < 0) return;
    const t = tabs[i];
    try { t.wv.remove(); } catch (e) {}
    tabs.splice(i, 1);
    if (!tabs.length) { newTab(home); return; }
    if (activeId === id) activate(tabs[Math.max(0, i - 1)].id);
    else renderTabs();
  }

  function newTab(url, activateNow = true) {
    const id = 'tab' + (++seq);
    const wv = document.createElement('webview');
    wv.setAttribute('allowpopups', '');
    wv.dataset.id = id;
    wv.classList.add('hidden');
    $('views').appendChild(wv);

    const t = { id, wv, url: url || home, title: '新标签页' };
    tabs.push(t);
    renderTabs();

    wv.addEventListener('dom-ready', () => {
      try { window.capShell.tabCreated(wv.getWebContentsId(), wv.getURL()); } catch (e) {}
    });
    const sync = () => {
      t.url = wv.getURL() || t.url;
      if (t.id === activeId) setAddr(t.url);
      renderTabs();
    };
    wv.addEventListener('did-navigate', () => { t.errorShown = false; sync(); });
    wv.addEventListener('did-navigate-in-page', sync);
    wv.addEventListener('page-title-updated', (e) => { t.title = e.title; renderTabs(); });
    wv.addEventListener('page-favicon-updated', (e) => {
      const icon = e && e.favicons && e.favicons[0];
      if (!icon) return;
      t.favicon = icon;
      const host = hostOf(wv.getURL());
      if (host) { favCache[host] = icon; window.capShell.setFavicon(host, icon); }
      renderTabs();
    });
    wv.addEventListener('did-start-loading', () => { if (t.id === activeId) setLoading(true); });
    wv.addEventListener('did-stop-loading', () => { if (t.id === activeId) setLoading(false); });
    wv.addEventListener('did-fail-load', (e) => {
      if (e && e.errorCode === -3) return;
      t.title = '无法访问此网站';
      if (t.id === activeId) setLoading(false);
      renderTabs();
      if (!t.errorShown) {
        t.errorShown = true;
        const u = (e && e.validatedURL) || t.url || '';
        const d = (e && e.errorDescription) || '';
        const html = '<!doctype html><meta charset="utf-8"><body style="margin:0;font-family:Segoe UI,Microsoft YaHei;color:#3c4043;background:#fff">'
          + '<div style="padding:48px 56px;max-width:560px">'
          + '<div style="font-size:20px;margin-bottom:14px">无法访问此网站</div>'
          + '<div style="font-size:13px;color:#5f6368;line-height:1.8">' + u.replace(/</g, '&lt;') + '<br>' + d.replace(/</g, '&lt;') + '</div>'
          + '<div style="margin-top:18px;font-size:12px;color:#80868b">检查网络连接、代理设置，或在地址栏换一个网址试试。</div>'
          + '</div></body>';
        try { wv.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)); } catch (err) {}
      }
    });

    wv.addEventListener('new-window', (e) => { e.preventDefault(); newTab(e.url); });

    wv.setAttribute('src', url || home);
    if (activateNow) activate(id);
    return t;
  }

  function renderBookmarks(list) {
    const box = $('bookmarks'); box.innerHTML = '';
    (list || []).forEach(b => {
      const el = document.createElement('div');
      el.className = 'bm';
      const fav = document.createElement('span'); fav.className = 'fav'; setFav(fav, b.title || b.url, b.url, favCache[hostOf(b.url)]); el.appendChild(fav);
      const label = document.createElement('span'); label.textContent = b.title || b.url; el.appendChild(label);
      el.title = b.url;
      el.addEventListener('click', () => {
        const t = activeTab();
        if (t) t.wv.loadURL(b.url); else newTab(b.url);
      });
      box.appendChild(el);
    });
  }

  function bind() {
    $('back').addEventListener('click', () => { const t = activeTab(); if (t && t.wv.canGoBack()) t.wv.goBack(); });
    $('fwd').addEventListener('click', () => { const t = activeTab(); if (t && t.wv.canGoForward()) t.wv.goForward(); });
    $('reload').addEventListener('click', () => {
      const t = activeTab(); if (!t) return;
      const stop = $('reload').querySelector('.ic-stop');
      if (stop && !stop.hidden) { try { t.wv.stop(); } catch (e) {} setLoading(false); }
      else t.wv.reload();
    });
    $('home').addEventListener('click', () => { const t = activeTab(); if (t) t.wv.loadURL(home); else newTab(home); });
    $('newTab').addEventListener('click', () => newTab(home));

    $('addr').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const url = normalize($('addr').value);
      if (!url) return;
      const t = activeTab();
      if (t) t.wv.loadURL(url); else newTab(url);
      $('addr').blur();
    });

    $('star').addEventListener('click', async () => {
      const t = activeTab(); if (!t) return;
      const url = t.wv.getURL(); if (!url) return;
      const list = await window.capShell.addBookmark(url, t.title || url);
      renderBookmarks(list);
      $('star').classList.add('on');
      setTimeout(() => { $('star').classList.remove('on'); }, 900);
    });

    $('menu').addEventListener('click', (e) => { e.stopPropagation(); $('menuBox').hidden = !$('menuBox').hidden; });
    document.addEventListener('click', () => { $('menuBox').hidden = true; });
    $('menuBox').addEventListener('click', async (e) => {
      const act = e.target && e.target.dataset ? e.target.dataset.act : '';
      const t = activeTab(); if (!t) return;
      if (act === 'home') t.wv.loadURL(home);
      if (act === 'devtools') {
        const id = t.wv.getWebContentsId();
        const r = await window.capShell.openDevtools(id);
        if (r && !r.ok) alert('无法打开开发者工具：' + (r.msg || ''));
      }
      if (act === 'copy') { try { await navigator.clipboard.writeText(t.wv.getURL()); } catch (err) {} }
      if (act === 'bookmark') { const list = await window.capShell.addBookmark(t.wv.getURL(), t.title); renderBookmarks(list); }
      if (act === 'close') closeTab(t.id);
      $('menuBox').hidden = true;
    });
  }

  function init() {
    bind();
    window.capShell.onInit((d) => {
      newTab((d && d.url) || home);
    });
    window.capShell.onCmd((d) => {
      if (!d) return;
      const t = activeTab();
      if (d.cmd === 'navigate') {
        const url = normalize(d.url || '');
        if (!url) return;
        if (t) t.wv.loadURL(url); else newTab(url);
      } else if (d.cmd === 'back' && t && t.wv.canGoBack()) t.wv.goBack();
      else if (d.cmd === 'forward' && t && t.wv.canGoForward()) t.wv.goForward();
      else if (d.cmd === 'reload' && t) t.wv.reload();
      else if (d.cmd === 'home') { if (t) t.wv.loadURL(home); else newTab(home); }
      else if (d.cmd === 'newtab') newTab(d.url || home);
    });
    window.capShell.ready();
    (async () => {
      try { favCache = (await window.capShell.getFavicons()) || {}; } catch (e) { favCache = {}; }
      try {
        const cfg = await window.capShell.getBookmarks();
        if (cfg && cfg.home) home = cfg.home;
        renderBookmarks(cfg && cfg.list);
      } catch (e) {}
      renderTabs();
    })();
  }

  init();
})();
