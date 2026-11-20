/**
 * 加密探针（注入到抓包窗口的每个页面）。
 * 只记录调用与参数，不做任何绕过；事件通过 console 前缀回传给主进程。
 */
(function () {
  if (window.__SAFECENTER_PROBE__) return;
  window.__SAFECENTER_PROBE__ = true;

  const MAX = 4000;
  function str(v) {
    try {
      if (v == null) return '';
      if (typeof v === 'string') return v.length > MAX ? v.slice(0, MAX) + '…' : v;
      if (v instanceof ArrayBuffer) return '[ArrayBuffer ' + v.byteLength + ']';
      if (ArrayBuffer.isView(v)) return '[View ' + v.constructor.name + ' ' + v.byteLength + ']';
      if (typeof v === 'object') {
        const s = JSON.stringify(v);
        return s.length > MAX ? s.slice(0, MAX) + '…' : s;
      }
      return String(v);
    } catch (e) { return '[unserializable]'; }
  }
  function send(type, data) {
    try { console.log('__PROBE__' + JSON.stringify({ type, data, t: Date.now() })); } catch (e) {}
  }
  function stack() {
    try { return (new Error()).stack.split('\n').slice(2, 6).join('\n'); } catch (e) { return ''; }
  }

  // fetch
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url);
      const body = init && init.body;
      send('fetch', { url: String(url || ''), method: (init && init.method) || 'GET', body: str(body) });
      return origFetch.apply(this, arguments);
    };
  }

  // XHR
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__probe = { method: m, url: u };
    return XO.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (b) {
    const p = this.__probe || {};
    send('xhr', { url: String(p.url || ''), method: p.method || 'GET', body: str(b) });
    return XS.apply(this, arguments);
  };

  // WebCrypto
  if (window.crypto && window.crypto.subtle) {
    const s = window.crypto.subtle;
    ['encrypt', 'decrypt', 'digest', 'sign', 'deriveKey'].forEach(function (name) {
      const orig = s[name];
      if (typeof orig !== 'function') return;
      s[name] = function (algo, key, data) {
        const info = { op: name, algo: str(algo && (algo.name || algo)) };
        if (name === 'digest') info.data = str(data);
        else { info.data = str(data); info.key = key && key.algorithm ? String(key.algorithm.name || '') : ''; }
        const p = orig.apply(s, arguments);
        if (p && typeof p.then === 'function') {
          return p.then(function (r) { info.result = str(r); info.stack = stack(); send('crypto.subtle', info); return r; },
                        function (e) { info.error = String(e); send('crypto.subtle', info); throw e; });
        }
        return p;
      };
    });
  }

  // CryptoJS / JSEncrypt / sm-crypto（存在才挂钩）
  function hookLib(name) {
    const lib = window[name];
    if (!lib) return;
    ['AES', 'DES', 'TripleDES', 'RC4', 'MD5', 'SHA1', 'SHA256', 'HmacSHA256'].forEach(function (alg) {
      const obj = lib[alg];
      if (!obj) return;
      ['encrypt', 'decrypt'].forEach(function (fn) {
        if (typeof obj[fn] !== 'function') return;
        const orig = obj[fn];
        obj[fn] = function () {
          const args = Array.prototype.slice.call(arguments);
          const out = orig.apply(this, args);
          send('cryptojs', { alg: alg, op: fn, input: str(args[0]), output: str(out && (out.ciphertext || out.toString ? out.toString() : out)), stack: stack() });
          return out;
        };
      });
    });
  }
  hookLib('CryptoJS');
  hookLib('JSEncrypt');
  if (window.smCrypto) hookLib('smCrypto');
  if (window.sm2) {
    ['doEncrypt', 'doDecrypt'].forEach(function (fn) {
      if (typeof window.sm2[fn] !== 'function') return;
      const orig = window.sm2[fn];
      window.sm2[fn] = function () {
        const out = orig.apply(this, arguments);
        send('sm2', { op: fn, input: str(arguments[0]), output: str(out), stack: stack() });
        return out;
      };
    });
  }

  // btoa / atob（很多站点用它做 base64 参数）
  const btoaOrig = window.btoa, atobOrig = window.atob;
  window.btoa = function (v) { const r = btoaOrig.call(window, v); send('base64', { op: 'btoa', input: str(v), output: r }); return r; };
  window.atob = function (v) { const r = atobOrig.call(window, v); send('base64', { op: 'atob', input: str(v), output: str(r) }); return r; };

  send('probe.ready', { href: location.href });
})();
