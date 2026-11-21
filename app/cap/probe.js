/**
 * 加密探针（注入到抓包窗口的每个页面）。
 * 记录调用与参数（含 base64 原始字节），不做任何绕过；事件通过 console 前缀回传给主进程。
 */
(function () {
  if (window.__SAFECENTER_PROBE__) return;
  window.__SAFECENTER_PROBE__ = true;

  const MAX = 4000;
  const btoaOrig = window.btoa.bind(window);
  const atobOrig = window.atob.bind(window);

  function bytesOf(v) {
    try {
      if (v == null) return null;
      if (v instanceof ArrayBuffer) return new Uint8Array(v);
      if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      if (v && v.words && typeof v.sigBytes === 'number') {
        const out = new Uint8Array(v.sigBytes);
        for (let i = 0; i < v.sigBytes; i++) out[i] = (v.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
        return out;
      }
      if (typeof v === 'string') return new TextEncoder().encode(v);
      return null;
    } catch (e) { return null; }
  }
  function b64(v) {
    try {
      const b = bytesOf(v);
      if (!b) return '';
      let s = '';
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      return btoaOrig(s);
    } catch (e) { return ''; }
  }
  function hex(v) {
    try {
      const b = bytesOf(v);
      return b ? Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('') : '';
    } catch (e) { return ''; }
  }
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
      send('fetch', {
        url: String(url || ''),
        method: (init && init.method) || 'GET',
        body: str(body),
        bodyB64: typeof body === 'string' ? b64(body) : ''
      });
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
    send('xhr', {
      url: String(p.url || ''),
      method: p.method || 'GET',
      body: str(b),
      bodyB64: typeof b === 'string' ? b64(b) : ''
    });
    return XS.apply(this, arguments);
  };

  // WebCrypto
  if (window.crypto && window.crypto.subtle) {
    const s = window.crypto.subtle;
    ['encrypt', 'decrypt', 'digest', 'sign', 'deriveKey'].forEach(function (name) {
      const orig = s[name];
      if (typeof orig !== 'function') return;
      s[name] = function (algo, key, data) {
        const info = {
          op: name,
          algo: str(algo && (algo.name || algo)),
          algoName: algo && algo.name ? String(algo.name) : '',
          ivB64: algo && algo.iv ? b64(algo.iv) : '',
          tagLength: algo && algo.tagLength ? algo.tagLength : '',
          dataB64: b64(data),
          dataStr: typeof data === 'string' ? data : ''
        };
        const keyAlgo = key && key.algorithm;
        if (keyAlgo) info.keyAlgo = String(keyAlgo.name || '');
        let keyPromise = Promise.resolve(null);
        try {
          if (key && key.extractable !== false && crypto.subtle.exportKey) {
            keyPromise = crypto.subtle.exportKey('raw', key).catch(function () { return null; });
          }
        } catch (e) {}
        const p = orig.apply(s, arguments);
        if (p && typeof p.then === 'function') {
          return Promise.all([p, keyPromise]).then(function (res) {
            const r = res[0];
            const kb = res[1];
            info.keyB64 = kb ? b64(kb) : '';
            info.resultB64 = b64(r);
            info.resultStr = typeof r === 'string' ? r : '';
            if (info.algoName === 'AES-GCM' && name === 'encrypt') {
              const all = bytesOf(r);
              if (all && all.length > 16) {
                info.cipherB64 = b64(all.subarray(0, all.length - 16));
                info.authTagB64 = b64(all.subarray(all.length - 16));
              }
            }
            info.stack = stack();
            send('crypto.subtle', info);
            return r;
          }, function (e) {
            info.error = String(e);
            send('crypto.subtle', info);
            throw e;
          });
        }
        return p;
      };
    });
  }

  // CryptoJS / JSEncrypt / sm-crypto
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
          const cfg = args[2] || {};
          const out = orig.apply(this, args);
          send('cryptojs', {
            alg: alg,
            op: fn,
            input: str(args[0]),
            inputB64: typeof args[0] === 'string' ? b64(args[0]) : '',
            keyB64: b64(args[1]),
            keyHex: hex(args[1]),
            keyStr: typeof args[1] === 'string' ? args[1] : '',
            ivB64: cfg.iv ? b64(cfg.iv) : '',
            mode: cfg.mode && cfg.mode.name ? String(cfg.mode.name) : '',
            padding: cfg.padding && cfg.padding.name ? String(cfg.padding.name) : '',
            outputStr: out && out.toString ? out.toString() : '',
            outputB64: out && out.ciphertext ? b64(out.ciphertext) : b64(out),
            stack: stack()
          });
          return out;
        };
      });
    });
  }
  hookLib('CryptoJS');
  hookLib('JSEncrypt');
  if (window.smCrypto) hookLib('smCrypto');

  if (window.sm2) {
    const isHexKey = function (v) { return typeof v === 'string' && /^(04)?[0-9a-fA-F]{128}$/.test(v); };
    const pubOf = function (args) {
      for (let i = 0; i < args.length; i++) {
        if (isHexKey(args[i])) return String(args[i]);
        if (args[i] && typeof args[i] === 'object') {
          if (isHexKey(args[i].publicKey)) return String(args[i].publicKey);
          if (isHexKey(args[i].pubKey)) return String(args[i].pubKey);
        }
      }
      return '';
    };
    ['doEncrypt', 'doDecrypt', 'doSignature', 'doVerifySignature'].forEach(function (fn) {
      if (typeof window.sm2[fn] !== 'function') return;
      const orig = window.sm2[fn];
      window.sm2[fn] = function () {
        const args = Array.prototype.slice.call(arguments);
        const out = orig.apply(this, args);
        const info = {
          op: fn,
          input: str(args[0]),
          publicKey: pubOf(args),
          privateKey: typeof args[1] === 'string' && /^[0-9a-fA-F]{64}$/.test(args[1]) ? args[1] : '',
          output: typeof out === 'string' ? out : str(out),
          outputB64: b64(out),
          signature: fn === 'doVerifySignature' ? str(args[1]) : (fn === 'doSignature' ? str(out) : ''),
          mode: typeof args[2] === 'number' ? args[2] : (args[2] && args[2].mode) || '',
          stack: stack()
        };
        send('sm2', info);
        return out;
      };
    });
  }

  // btoa / atob
  window.btoa = function (v) { const r = btoaOrig(v); send('base64', { op: 'btoa', input: str(v), output: r }); return r; };
  window.atob = function (v) { const r = atobOrig(v); send('base64', { op: 'atob', input: str(v), output: str(r) }); return r; };

  send('probe.ready', { href: location.href });
})();
