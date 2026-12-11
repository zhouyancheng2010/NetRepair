'use strict';

// 大文件风险分类（CommonJS，纯函数，零依赖，供 app/main.js 与单测共用）。
//
// 目标：让用户在"大文件"列表里一眼看出「这是什么 / 删了会怎样 / 建议怎么办」，
// 而不是靠文件名猜。分类只做三档，宁可保守：
//   safe    可清理 —— 缓存/临时/旧安装包/转储，删了会自动重建或可重新下载
//   careful 谨慎   —— 备份/旧版本/虚拟机磁盘/回收站，删了会丢历史或回滚能力
//   keep    保留   —— 系统组件/恢复镜像/程序本体/正在使用的日志，直接禁用勾选
//
// 判定顺序（先命中先返回）：硬保留 → 明确的缓存（可能藏在 Program Files 里）→ 谨慎
// → Program Files/ProgramData 兜底保留 → 通用可清理 → 未知落到谨慎（不确定就别诱导删除）。
// 顺序很关键：Google\Update\crx_cache 在 Program Files 下，必须先命中缓存规则，
// 而 Program Files\App\cache 这种不明缓存仍应判"保留"。

/** 三档风险。 */
const LEVELS = Object.freeze({ SAFE: 'safe', CAREFUL: 'careful', KEEP: 'keep' });

/** 档位对应的中文与颜色语义（渲染层直接用）。 */
const LEVEL_META = Object.freeze({
  safe: { text: '可清理', tone: 'ok', hint: '删了会自动重建，或需要时可重新下载' },
  careful: { text: '谨慎', tone: 'warn', hint: '删了会丢历史 / 回滚能力，需要你确认' },
  keep: { text: '保留', tone: 'bad', hint: '系统或程序正在使用，不建议删除' },
});

/** 归一化：统一分隔符、小写；保留原始路径用于展示。 */
function normalizePath(value) {
  let s = String(value === null || value === undefined ? '' : value);
  s = s.replace(/\//g, '\\').replace(/\\+/g, '\\');
  if (s.length > 1) s = s.replace(/\\+$/, '');
  return s;
}

/** 取文件名（不含目录）。 */
function baseName(p) {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf('\\');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function has(p, needle) {
  return p.indexOf(needle) >= 0;
}

function endsWithAny(name, suffixes) {
  return suffixes.some((suffix) => name.endsWith(suffix));
}

// --- 规则表：按顺序匹配，先命中先返回 -----------------------------------------
// 每条：{ level, category, title, reason, suggestion, match(ctx) }
// ctx: { path（小写、反斜杠、带前导 \）, name（小写文件名）, bytes }
const RULES = [
  /* ===== ① 硬保留：删了会坏系统 ===== */
  {
    level: 'keep', category: '系统日志',
    title: 'Windows 事件日志',
    reason: '安全/系统事件日志，正在被事件日志服务占用；删除会丢失审计与排障记录，而且通常删不掉。',
    suggestion: '不要删除；如需缩小，请在「事件查看器」里清理或轮转日志。',
    match: (c) => !has(c.path, '\\windows.old\\')
      && (has(c.path, '\\windows\\system32\\winevt\\logs\\') || endsWithAny(c.name, ['.evtx'])),
  },
  {
    level: 'keep', category: '系统组件',
    title: 'Windows 系统组件',
    reason: '属于 Windows 自身（System32 / WinSxS / servicing），删除会导致系统或更新功能损坏。',
    suggestion: '不要删除；需要释放空间请用「垃圾清理」里的组件存储清理（走 DISM）。',
    match: (c) => !has(c.path, '\\windows.old\\')
      && (has(c.path, '\\windows\\system32\\') || has(c.path, '\\windows\\syswow64\\')
        || has(c.path, '\\windows\\winsxs\\') || has(c.path, '\\windows\\servicing\\')
        || has(c.path, '\\windows\\assembly\\')),
  },
  {
    level: 'keep', category: '恢复环境',
    title: 'Windows 恢复镜像',
    reason: 'WinRE 恢复环境镜像（winre.wim / $WinREAgent），删除后“高级启动/系统还原”会不可用。',
    suggestion: '不要删除；确实要腾空间请用系统自带的“磁盘清理 → 系统文件”处理。',
    match: (c) => has(c.path, '\\recovery\\') || has(c.path, '\\$winreagent\\')
      || (endsWithAny(c.name, ['.wim']) && (has(c.path, '\\recovery\\') || has(c.path, '\\windows\\'))),
  },
  {
    level: 'keep', category: '页面文件',
    title: '虚拟内存 / 休眠文件',
    reason: '系统直接管理的 pagefile.sys / hiberfil.sys / swapfile.sys，手动删除会导致蓝屏或休眠异常。',
    suggestion: '不要删除；要调整请在「电源与唤醒」或系统属性里关闭休眠/改虚拟内存。',
    match: (c) => c.name === 'pagefile.sys' || c.name === 'hiberfil.sys' || c.name === 'swapfile.sys',
  },

  /* ===== ② 明确缓存（可能位于 Program Files，必须先于兜底保留） ===== */
  {
    level: 'safe', category: '更新缓存',
    title: 'Windows 更新/传递优化缓存',
    reason: '更新下载与 Delivery Optimization 缓存，删了会在下次更新时重新下载。',
    suggestion: '可以直接清理。',
    match: (c) => has(c.path, '\\deliveryoptimization\\cache\\')
      || has(c.path, '\\softwaredistribution\\download\\'),
  },
  {
    level: 'safe', category: '浏览器缓存',
    title: '浏览器更新/网页缓存',
    reason: 'Chrome/Edge 的更新包与网页缓存，浏览器会自动重建。',
    suggestion: '可以直接清理（浏览器首次打开可能略慢）。',
    match: (c) => has(c.path, '\\google\\update\\crx_cache\\')
      || (has(c.path, '\\google\\chrome\\user data\\') && has(c.path, '\\cache'))
      || (has(c.path, '\\microsoft\\edge\\user data\\') && has(c.path, '\\cache')),
  },
  {
    level: 'safe', category: 'IDE 缓存',
    title: 'IDE 扩展/编译缓存',
    reason: 'VS Code 等编辑器的扩展包缓存与编译缓存，会被重新解压/生成。',
    suggestion: '可以直接清理（扩展会在下次启动时重建）。',
    match: (c) => has(c.path, '\\cachedextensionvsixs\\') || has(c.path, '\\cacheddata\\')
      || has(c.path, '\\code\\cache\\') || endsWithAny(c.name, ['.vsix']),
  },
  {
    level: 'safe', category: '包管理器缓存',
    title: '包管理器缓存',
    reason: 'npm / pip / NuGet 等下载缓存，删除后重新安装依赖会再次下载。',
    suggestion: '可以直接清理。',
    match: (c) => has(c.path, '\\npm-cache\\') || has(c.path, '\\pip\\cache\\') || has(c.path, '\\.nuget\\packages\\'),
  },

  /* ===== ③ 谨慎：删了会丢历史 / 回滚能力 ===== */
  {
    level: 'careful', category: '回收站',
    title: '回收站里的文件',
    reason: '这些文件已经在回收站，删除后无法再还原。',
    suggestion: '确认确实不需要还原再删；建议先打开回收站看一眼。',
    match: (c) => has(c.path, '\\$recycle.bin\\'),
  },
  {
    level: 'careful', category: '旧系统备份',
    title: '旧版 Windows 备份',
    reason: 'Windows.old 是升级前的系统备份，删除后无法回滚到旧系统。',
    suggestion: '确认新系统稳定后删除；需要回滚请保留。',
    match: (c) => has(c.path, '\\windows.old\\'),
  },
  {
    level: 'careful', category: '虚拟磁盘',
    title: '虚拟机 / 容器数据盘',
    reason: '虚拟磁盘（.vhdx/.vhd/.vmdk 等）里是整台虚拟机或容器的数据，删除即永久丢失。',
    suggestion: '先确认对应虚拟机/容器已不再需要；建议先在软件里删除实例再删磁盘。',
    match: (c) => endsWithAny(c.name, ['.vhdx', '.vhd', '.vmdk', '.qcow2', '.img', '.avhdx'])
      || (has(c.path, '\\docker\\') && has(c.path, '\\disk\\')),
  },
  {
    level: 'careful', category: '旧版本备份',
    title: '旧版本/升级前备份',
    reason: '路径里带 .old / .bak / backup，通常是升级前的数据副本，删除会失去回滚能力。',
    suggestion: '确认新版本稳定、不再需要回滚后再删。',
    match: (c) => /\.(old|bak|backup)([\\-_.]|$)/.test(c.path) || has(c.path, '\\backup\\'),
  },
  {
    level: 'careful', category: '系统镜像',
    title: '系统安装镜像',
    reason: 'ISO 等安装镜像体积大，删除后需要重新下载（若这是唯一副本则无法恢复）。',
    suggestion: '只保留当前在用的镜像；确认官网可再次下载后再删。',
    match: (c) => endsWithAny(c.name, ['.iso', '.esd']),
  },
  {
    level: 'careful', category: '项目依赖',
    title: '开发项目依赖目录',
    reason: 'node_modules / .git 等目录删除后项目无法直接运行，需要重新安装或克隆。',
    suggestion: '只清理已废弃的项目；在用的请保留。',
    match: (c) => has(c.path, '\\node_modules\\') || has(c.path, '\\.git\\'),
  },
  {
    level: 'careful', category: '压缩包',
    title: '压缩包/归档',
    reason: '压缩包可能是某份资料的唯一副本，删除后不一定能找回。',
    suggestion: '确认内容已在别处留存再删。',
    match: (c) => endsWithAny(c.name, ['.zip', '.7z', '.rar', '.tar', '.gz', '.xz']),
  },
  {
    level: 'careful', category: '安装包缓存',
    title: '安装包/组件缓存',
    reason: 'Package Cache 等目录被安装器用于“修复/卸载”，删除后修复和卸载可能失败。',
    suggestion: '一般保留；确实空间紧张时先确认对应软件已不再需要修复。',
    match: (c) => has(c.path, '\\package cache\\') || has(c.path, '\\installer\\{'),
  },

  /* ===== ④ 兜底保留：已安装程序本体 ===== */
  {
    level: 'keep', category: '程序文件',
    title: '已安装程序的本体',
    reason: '位于 Program Files / ProgramData 的程序文件或组件，删除后对应软件会损坏。',
    suggestion: '不要删除；不想要这个软件请从「设置 → 应用」卸载。',
    match: (c) => has(c.path, '\\program files\\') || has(c.path, '\\program files (x86)\\')
      || has(c.path, '\\programdata\\'),
  },
  {
    level: 'keep', category: '程序二进制',
    title: '程序/插件二进制',
    reason: '可执行文件（.exe/.dll/.node）且不在下载或缓存目录，通常是某个软件或插件的一部分。',
    suggestion: '不要删除；确认是旧安装包请到「下载」目录里处理。',
    match: (c) => endsWithAny(c.name, ['.exe', '.dll', '.node', '.sys', '.msi', '.msix'])
      && !has(c.path, '\\downloads\\') && !has(c.path, '\\temp\\') && !has(c.path, '\\tmp\\')
      && !has(c.path, '\\crashdumps\\'),
  },

  /* ===== ⑤ 通用可清理 ===== */
  {
    level: 'safe', category: '旧安装包',
    title: '下载目录里的安装包',
    reason: '下载目录中的安装包/更新包，需要时可重新下载。',
    suggestion: '可以直接清理；需要时重新下载即可。',
    match: (c) => has(c.path, '\\downloads\\')
      && (endsWithAny(c.name, ['.exe', '.msi', '.msix', '.appx', '.dmg'])
        || /(setup|installer|install|update|patch|hotfix)/.test(c.name)),
  },
  {
    level: 'safe', category: '临时文件',
    title: '临时文件',
    reason: '系统或程序的临时目录，删了会自动重建。',
    suggestion: '可以直接清理。',
    match: (c) => has(c.path, '\\temp\\') || has(c.path, '\\tmp\\') || endsWithAny(c.name, ['.tmp', '.temp']),
  },
  {
    level: 'safe', category: '崩溃转储',
    title: '崩溃转储/调试符号',
    reason: '蓝屏/程序崩溃转储与调试符号，只在排查问题时有用。',
    suggestion: '可以直接清理；如果正在排查蓝屏，请先保留最近的转储。',
    match: (c) => has(c.path, '\\crashdumps\\') || endsWithAny(c.name, ['.dmp', '.mdmp', '.pdb']),
  },
  {
    level: 'safe', category: '日志文件',
    title: '程序日志',
    reason: '程序日志，删除只影响历史排查信息。',
    suggestion: '可以直接清理（正在写的日志可能删不掉，属正常）。',
    match: (c) => endsWithAny(c.name, ['.log', '.etl', '.trace']),
  },
  {
    level: 'safe', category: '缓存文件',
    title: '程序缓存',
    reason: '路径中含 cache/caches，属于可重建的缓存。',
    suggestion: '可以直接清理（对应程序首次运行会稍慢）。',
    match: (c) => has(c.path, '\\cache\\') || has(c.path, '\\caches\\') || endsWithAny(c.name, ['.cache', '.chk']),
  },
];

/** 默认兜底：不确定的文件按“谨慎”处理，不诱导删除。 */
const FALLBACK = {
  level: 'careful', category: '其他',
  title: '未能识别的文件',
  reason: '不在已知规则里，无法确认用途；可能是某个程序的数据文件。',
  suggestion: '先「打开位置」看清它属于哪个程序，或只用回收站删除以便还原。',
};

/**
 * 对一个文件做风险分类。
 * @param {{path?:string, bytes?:number}} item 大文件条目
 * @returns {{level:string, levelText:string, tone:string, category:string, title:string, reason:string, suggestion:string}}
 */
function classify(item) {
  const raw = item && typeof item === 'object' ? item : {};
  const path = normalizePath(raw.path);
  const name = baseName(path).toLowerCase();
  const ctx = { path: '\\' + path.toLowerCase().replace(/^\\+/, ''), name, bytes: Number(raw.bytes) || 0 };

  for (const rule of RULES) {
    let hit = false;
    try { hit = rule.match(ctx); } catch (e) { hit = false; }
    if (!hit) continue;
    const meta = LEVEL_META[rule.level] || LEVEL_META.careful;
    return {
      level: rule.level,
      levelText: meta.text,
      tone: meta.tone,
      category: rule.category,
      title: rule.title,
      reason: rule.reason,
      suggestion: rule.suggestion,
    };
  }

  const meta = LEVEL_META[FALLBACK.level];
  return {
    level: FALLBACK.level,
    levelText: meta.text,
    tone: meta.tone,
    category: FALLBACK.category,
    title: FALLBACK.title,
    reason: FALLBACK.reason,
    suggestion: FALLBACK.suggestion,
  };
}

/**
 * 批量分类并汇总（用于给列表加字段与底部统计）。
 * @param {Array} items 大文件条目
 * @returns {{items:Array, counts:{safe:number,careful:number,keep:number,total:number}}}
 */
function classifyAll(items) {
  const list = Array.isArray(items) ? items : [];
  const counts = { safe: 0, careful: 0, keep: 0, total: 0 };
  const enriched = list.map((item) => {
    const info = classify(item);
    counts[info.level] = (counts[info.level] || 0) + 1;
    counts.total += 1;
    return Object.assign({}, item, { info });
  });
  return { items: enriched, counts };
}

module.exports = {
  LEVELS,
  LEVEL_META,
  classify,
  classifyAll,
  normalizePath,
  baseName,
};
