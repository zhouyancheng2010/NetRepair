/**
 * 加密探针（注入到抓包窗口的每个页面）。
 * 记录调用与参数（含 base64 原始字节），不做任何绕过；事件通过 console 前缀回传给主进程。
 */
(function () {
  if (window.__SAFECENTER_PROBE__) return;
  window.__SAFECENTER_PROBE__ = true;

  const MAX = 4000;                       // 展示字段（input/output/…）的字符上限
  const MAX_FULL_BYTES = 4 * 1024 * 1024; // fullB64/fullHex 的原始字节上限
  const MAX_EVENT_BYTES = 8 * 1024 * 1024; // 单条 __PROBE__ 事件的 JSON 上限
  const TRUNCATED_MARK = '…(truncated)';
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

  /* ---------------- 字节类字段的“全量”采集 ----------------
   * bytesOf/b64/hex 保持原样，供既有字段使用；
   * fullB64/fullHex 额外提供 4MB 上限的完整字节，超限时截断并追加 …(truncated)。
   */
  function clipBytes(bytes) {
    if (bytes.byteLength <= MAX_FULL_BYTES) {
      return { bytes: bytes, totalBytes: bytes.byteLength, truncated: false };
    }
    return { bytes: bytes.subarray(0, MAX_FULL_BYTES), totalBytes: bytes.byteLength, truncated: true };
  }
  function fullBytesInfo(v) {
    try {
      if (v == null) return { bytes: null, totalBytes: 0, truncated: false };
      if (typeof v === 'string') {
        // 先按字符数粗剪，避免为一个超长字符串分配多份 TextEncoder 结果。
        const sliced = v.length > MAX_FULL_BYTES ? v.slice(0, MAX_FULL_BYTES) : v;
        const enc = new TextEncoder().encode(sliced);
        if (enc.byteLength <= MAX_FULL_BYTES) {
          return { bytes: enc, totalBytes: enc.byteLength, truncated: v.length > MAX_FULL_BYTES };
        }
        return { bytes: enc.subarray(0, MAX_FULL_BYTES), totalBytes: enc.byteLength, truncated: true };
      }
      if (v instanceof ArrayBuffer) return clipBytes(new Uint8Array(v));
      if (ArrayBuffer.isView(v)) return clipBytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      if (v && v.words && typeof v.sigBytes === 'number') {
        const total = Math.max(0, v.sigBytes | 0);
        const take = Math.min(total, MAX_FULL_BYTES);
        const out = new Uint8Array(take);
        for (let i = 0; i < take; i++) out[i] = (v.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
        return { bytes: out, totalBytes: total, truncated: total > take };
      }
      return { bytes: null, totalBytes: 0, truncated: false };
    } catch (e) { return { bytes: null, totalBytes: 0, truncated: false }; }
  }
  function b64OfBytes(b) {
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoaOrig(s);
  }
  const HEX_TABLE = [];
  for (let i = 0; i < 256; i++) HEX_TABLE.push(i.toString(16).padStart(2, '0'));
  function hexOfBytes(b) {
    const parts = new Array(b.length);
    for (let i = 0; i < b.length; i++) parts[i] = HEX_TABLE[b[i]];
    return parts.join('');
  }
  function fullB64Info(v) {
    const info = fullBytesInfo(v);
    if (!info.bytes) return { text: '', totalBytes: info.totalBytes, truncated: false };
    return {
      text: b64OfBytes(info.bytes) + (info.truncated ? TRUNCATED_MARK : ''),
      totalBytes: info.totalBytes,
      truncated: info.truncated
    };
  }
  function fullHexInfo(v) {
    const info = fullBytesInfo(v);
    if (!info.bytes) return { text: '', totalBytes: info.totalBytes, truncated: false };
    return {
      text: hexOfBytes(info.bytes) + (info.truncated ? TRUNCATED_MARK : ''),
      totalBytes: info.totalBytes,
      truncated: info.truncated
    };
  }
  function fullB64(v) { return fullB64Info(v).text; }
  function fullHex(v) { return fullHexInfo(v).text; }
  function isHexString(v) {
    return typeof v === 'string' && v.length > 0 && v.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(v);
  }

  /* ---------------- 事件发送（超过 8MB 只发摘要） ---------------- */
  function utf8Length(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }
  function roughSize(data) {
    let n = 0;
    try {
      if (data && typeof data === 'object') {
        Object.keys(data).forEach(function (k) {
          const v = data[k];
          if (typeof v === 'string') n += v.length + k.length + 4;
        });
      }
    } catch (e) {}
    return n;
  }
  function summarizeEvent(type, data, bytes) {
    const out = {
      type: type,
      summary: true,
      op: (data && data.op) || '',
      bytes: bytes,
      reason: 'single probe event exceeds 8MB; body omitted'
    };
    const lengths = {};
    const truncated = {};
    try {
      Object.keys(data || {}).forEach(function (k) {
        const v = data[k];
        if (typeof v === 'string') lengths[k] = v.length;
        else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
        if (/Truncated$/.test(k) && v === true) truncated[k] = true;
      });
    } catch (e) {}
    out.lengths = lengths;
    out.truncated = truncated;
    return out;
  }
  function send(type, data) {
    try {
      const payload = { type: type, data: data, t: Date.now() };
      const rough = roughSize(data);
      let json = null;
      if (rough <= MAX_EVENT_BYTES) {
        try { json = JSON.stringify(payload); } catch (e) { json = null; }
      }
      const bytes = json == null ? rough : utf8Length(json);
      if (json != null && bytes <= MAX_EVENT_BYTES) {
        console.log('__PROBE__' + json);
        return;
      }
      console.warn('[SAFECENTER_PROBE] 事件 ' + type + ' 约 ' + bytes + ' 字节，超过 8MB 上限，仅发送摘要（正文已省略）');
      console.log('__PROBE__' + JSON.stringify({ type: type, data: summarizeEvent(type, data, bytes), t: Date.now() }));
    } catch (e) {}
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
  const keyIds = new WeakMap();
  let keySeq = 0;
  function idFor(key) {
    try {
      if (!key || typeof key !== 'object') return '';
      let id = keyIds.get(key);
      if (!id) { id = 'k' + (++keySeq); keyIds.set(key, id); }
      return id;
    } catch (e) { return ''; }
  }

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
          dataStr: typeof data === 'string' ? data : '',
          keyId: idFor(key),
          keyExtractable: !!(key && key.extractable !== false)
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

    const origImportKey = s.importKey;
    if (typeof origImportKey === 'function') {
      s.importKey = function (format, keyData, algorithm, extractable, usages) {
        const p = origImportKey.apply(s, arguments);
        if (p && typeof p.then === 'function') {
          return p.then(function (key) {
            const id = idFor(key);
            send('crypto.importKey', {
              keyId: id, format: String(format), algorithm: str(algorithm),
              extractable: !!extractable, usages: Array.isArray(usages) ? usages : [],
              keyB64: b64(keyData),
              keyJwk: format === 'jwk' && keyData ? keyData : undefined,
              keyAlgo: key && key.algorithm ? String(key.algorithm.name || '') : '',
              stack: stack()
            });
            return key;
          }, function (e) { throw e; });
        }
        return p;
      };
    }

    const origDeriveKey = s.deriveKey;
    if (typeof origDeriveKey === 'function') {
      s.deriveKey = function (algorithm, baseKey, derivedKeyType, extractable, usages) {
        const p = origDeriveKey.apply(s, arguments);
        if (p && typeof p.then === 'function') {
          return p.then(function (key) {
            const id = idFor(key);
            send('crypto.deriveKey', {
              keyId: id,
              baseKeyId: idFor(baseKey),
              baseKeyB64: (baseKey && baseKey.extractable !== false) ? '' : '',
              algorithm: str(algorithm),
              derivedAlgo: str(derivedKeyType),
              extractable: !!extractable,
              usages: Array.isArray(usages) ? usages : [],
              stack: stack()
            });
            return key;
          }, function (e) { throw e; });
        }
        return p;
      };
    }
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
          const outBytes = out && out.ciphertext ? out.ciphertext : out;
          const inFull = fullB64Info(args[0]);
          const outFull = fullB64Info(outBytes);
          const outStrRaw = out && out.toString ? out.toString() : '';
          send('cryptojs', {
            alg: alg,
            op: fn,
            input: str(args[0]),
            inputB64: typeof args[0] === 'string' ? b64(args[0]) : '',
            inputB64Full: inFull.text,
            inputB64FullTruncated: inFull.truncated,
            keyB64: b64(args[1]),
            keyHex: hex(args[1]),
            keyStr: typeof args[1] === 'string' ? args[1] : '',
            ivB64: cfg.iv ? b64(cfg.iv) : '',
            mode: cfg.mode && cfg.mode.name ? String(cfg.mode.name) : '',
            padding: cfg.padding && cfg.padding.name ? String(cfg.padding.name) : '',
            outputStr: str(outStrRaw),
            outputStrTruncated: outStrRaw.length > MAX,
            outputB64: out && out.ciphertext ? b64(out.ciphertext) : b64(out),
            outputB64Full: outFull.text,
            outputB64FullTruncated: outFull.truncated,
            stack: stack()
          });
          return out;
        };
      });
    });
  }

  // sm-crypto 的 sm4（window.smCrypto.sm4 或页面直接暴露的 window.sm4）
  function hookSm4(lib, label) {
    if (!lib || (typeof lib !== 'object' && typeof lib !== 'function')) return;
    ['encrypt', 'decrypt'].forEach(function (fn) {
      if (typeof lib[fn] !== 'function') return;
      const orig = lib[fn];
      lib[fn] = function () {
        const args = Array.prototype.slice.call(arguments);
        const cfg = args[2] || {};
        const out = orig.apply(this, args);
        const inFull = fullB64Info(args[0]);
        const outFull = fullB64Info(out);
        const outStrRaw = out && out.toString ? out.toString() : (out == null ? '' : String(out));
        const mode = cfg.mode && cfg.mode.name ? String(cfg.mode.name) : (typeof cfg.mode === 'string' ? cfg.mode : '');
        const padding = cfg.padding && cfg.padding.name ? String(cfg.padding.name) : (typeof cfg.padding === 'string' ? cfg.padding : '');
        send('sm4', {
          lib: label,
          op: fn,
          input: str(args[0]),
          inputB64: typeof args[0] === 'string' ? b64(args[0]) : '',
          inputB64Full: inFull.text,
          inputB64FullTruncated: inFull.truncated,
          keyB64: b64(args[1]),
          keyHex: hex(args[1]),
          keyStr: typeof args[1] === 'string' ? args[1] : '',
          ivB64: cfg.iv ? b64(cfg.iv) : '',
          mode: mode,
          padding: padding,
          outputStr: str(outStrRaw),
          outputStrTruncated: outStrRaw.length > MAX,
          outputB64: b64(out),
          outputB64Full: outFull.text,
          outputB64FullTruncated: outFull.truncated,
          stack: stack()
        });
        return out;
      };
    });
  }
  hookSm4(window.sm4, 'sm4');
  if (window.smCrypto && window.smCrypto.sm4 && window.smCrypto.sm4 !== window.sm4) {
    hookSm4(window.smCrypto.sm4, 'smCrypto.sm4');
  }
  // JSEncrypt：加密/解密在原型上，单独钩
  if (window.JSEncrypt && window.JSEncrypt.prototype) {
    ['encrypt', 'decrypt'].forEach(function (fn) {
      const orig = window.JSEncrypt.prototype[fn];
      if (typeof orig !== 'function') return;
      window.JSEncrypt.prototype[fn] = function () {
        const args = Array.prototype.slice.call(arguments);
        let pub = '';
        try { if (this && typeof this.getPublicKeyB64 === 'function') pub = this.getPublicKeyB64() || ''; } catch (e) {}
        const out = orig.apply(this, args);
        send('jsencrypt', {
          op: fn,
          input: str(args[0]),
          inputB64: typeof args[0] === 'string' ? b64(args[0]) : '',
          publicKeyB64: pub,
          output: String(out || ''),
          outputB64: typeof out === 'string' ? b64(out) : '',
          stack: stack()
        });
        return out;
      };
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
        const outDisplay = str(out);
        const sigRaw = fn === 'doVerifySignature' ? args[1] : (fn === 'doSignature' ? out : '');
        const inB64 = fullB64Info(args[0]);
        const inHex = fullHexInfo(args[0]);
        const outB64 = fullB64Info(out);
        // 约定：out 本身是 hex 字符串时原样保留，否则对字节做 fullHex。
        const outHex = (typeof out === 'string' && isHexString(out))
          ? { text: out, truncated: false }
          : fullHexInfo(out);
        // 签名参数本身通常就是 hex 字符串：与 outputHex 同一约定，hex 原样保留。
        const sigHex = fn === 'doVerifySignature'
          ? ((typeof args[1] === 'string' && isHexString(args[1]))
            ? { text: args[1], truncated: false }
            : fullHexInfo(args[1]))
          : { text: '', truncated: false };
        const info = {
          op: fn,
          input: str(args[0]),
          inputB64: inB64.text,
          inputB64Truncated: inB64.truncated,
          inputHex: inHex.text,
          inputHexTruncated: inHex.truncated,
          publicKey: pubOf(args),
          privateKey: typeof args[1] === 'string' && /^[0-9a-fA-F]{64}$/.test(args[1]) ? args[1] : '',
          output: outDisplay,
          outputTruncated: outDisplay.length > MAX,
          outputB64: outB64.text,
          outputB64Truncated: outB64.truncated,
          outputHex: outHex.text,
          outputHexTruncated: outHex.truncated,
          signature: str(sigRaw),
          signatureTruncated: typeof sigRaw === 'string' && sigRaw.length > MAX,
          signatureHex: sigHex.text,
          signatureHexTruncated: sigHex.truncated,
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
