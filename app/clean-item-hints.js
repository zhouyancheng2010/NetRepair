'use strict';

// 垃圾清理项的安全提示（CommonJS，纯函数，零依赖）。
//
// 清理页原本只有「名称 + 一句说明 + 大小」，用户看不出「删了会怎样」。
// 这里按清理项 id 给出：档位（可清理 / 谨慎）、一句话后果、建议动作。
// 规则与「大文件」页共用同一套三档用语（见 app/bigfile-rules.js 的 LEVEL_META）。
//
// 说明：C++ 侧 CleanItem 已经带了 safety，但那是"是否默认勾选"的粗粒度标记；
// 这里补的是用户判断需要的「后果」与「建议」，两者可以不同（例如回收站 C++ 标 safe，
// 但清空回收站不可逆，这里判为谨慎）。

const { LEVEL_META } = require('./bigfile-rules');

/**
 * 每个清理项的安全提示。
 * consequence：删了会怎样（一句话）
 * suggestion：建议怎么做
 * level：safe / careful（缺省跟 C++ 的 safety 走）
 */
const HINTS = {
  /* ---------- 临时/缓存类：可清理 ---------- */
  'temp-user': {
    consequence: '程序需要时会自动重建临时文件；正在运行的程序占用的部分会跳过。',
    suggestion: '可以直接清理。',
  },
  'temp-win': {
    consequence: '系统临时文件会按需重建；被占用的文件会跳过。',
    suggestion: '可以直接清理。',
  },
  'wu-cache': {
    consequence: '已下载但还没装的更新包会被删掉，需要时会重新下载；不影响已安装的更新。',
    suggestion: '可以直接清理。',
  },
  'do-cache': {
    consequence: '下次更新时要重新从局域网/互联网下载，其余无影响。',
    suggestion: '可以直接清理。',
  },
  'win-logs': {
    consequence: '只影响历史诊断记录；正在写入的日志会被跳过。',
    suggestion: '可以直接清理；正在排查问题时可先保留。',
  },
  'eventlogs': {
    level: 'careful',
    consequence: '会清空 Application / System / Setup 日志（Security 需在事件查看器里单独清理），之后排查蓝屏/故障将没有历史记录。注意：.evtx 是预分配文件，清空内容通常不会明显释放磁盘空间。',
    suggestion: '只占用空间且不排查问题时再清理；想真正腾空间请用「组件存储清理」或系统磁盘清理。',
  },
  'prefetch': {
    consequence: '程序首次启动会稍慢，随后自动重建。',
    suggestion: '可以直接清理。',
  },
  'dumps': {
    consequence: '只影响崩溃排查；如果正在排查蓝屏，最近的转储可能有价值。',
    suggestion: '可以直接清理。',
  },
  'recycle-bin': {
    level: 'careful',
    consequence: '回收站里的文件会被永久删除，之后无法再还原。',
    suggestion: '先打开回收站确认没有要还原的文件。',
  },
  'browser-cache': {
    consequence: '网页首次打开会稍慢；书签、密码、登录状态都不受影响。',
    suggestion: '可以直接清理。',
  },
  'browser-shader': {
    consequence: '首次渲染略慢，随后自动重建。',
    suggestion: '可以直接清理。',
  },
  'd3d-cache': {
    consequence: '图形程序首次启动略慢，着色器缓存会自动重建。',
    suggestion: '可以直接清理。',
  },
  'pip-cache': {
    consequence: '下次 pip 安装依赖要重新下载，不影响已装环境。',
    suggestion: '可以直接清理。',
  },
  'npm-cache': {
    consequence: '下次 npm install 要重新下载，不影响已有项目。',
    suggestion: '可以直接清理。',
  },
  'js-cache': {
    consequence: 'Yarn / pnpm 下次安装依赖要重新下载。',
    suggestion: '可以直接清理。',
  },
  'dotnet-cache': {
    consequence: 'NuGet 包下次还原时要重新下载；已编译产物不受影响。',
    suggestion: '可以直接清理。',
  },
  'jvm-cache': {
    consequence: 'Gradle / Maven 下次构建要重新下载依赖。',
    suggestion: '可以直接清理；离线构建环境请保留。',
  },
  'go-cache': {
    consequence: 'Go 下次构建要重新下载模块。',
    suggestion: '可以直接清理。',
  },
  'dev-cache': {
    consequence: 'Codex / Electron / Playwright 等运行时缓存会被重建，首次运行稍慢。',
    suggestion: '可以直接清理。',
  },
  'updater-leftovers': {
    consequence: '已经安装完成的更新包，删除不影响当前版本。',
    suggestion: '可以直接清理。',
  },
  'wps-backup': {
    consequence: '只删除 7 天前的自动备份，近 7 天的恢复点会保留。',
    suggestion: '可以直接清理；最近改过重要文档时可先另存一份。',
  },
  'wps-cloud-cache': {
    consequence: '云端文件不受影响，再次打开会重新下载。',
    suggestion: '可以直接清理。',
  },
  'memdump': {
    consequence: '蓝屏内存转储会被删除；不影响系统运行，但排查蓝屏时可能有用。',
    suggestion: '可以直接清理；正在排查蓝屏请保留最近一次。',
  },
  'panther': {
    consequence: 'Windows 安装/升级日志被删除，只影响历史排查。',
    suggestion: '可以直接清理。',
  },
  'cbs-logs': {
    consequence: '组件服务日志被删除，只影响历史排查。',
    suggestion: '可以直接清理。',
  },
  'config-msi': {
    consequence: '安装程序遗留的暂存目录，删除不影响已安装程序。',
    suggestion: '可以直接清理。',
  },
  'upgrade-leftovers': {
    consequence: '系统升级过程残留，删除不影响当前系统。',
    suggestion: '可以直接清理。',
  },
  'inetcache': {
    consequence: '系统组件的网页缓存会重新生成。',
    suggestion: '可以直接清理。',
  },
  'office-cache': {
    consequence: 'Office 首次打开文档会稍慢，缓存会重新生成。',
    suggestion: '可以直接清理。',
  },
  'firefox-cache': {
    consequence: 'Firefox 网页首次加载稍慢；书签与配置不受影响。',
    suggestion: '可以直接清理。',
  },
  'service-logs': {
    consequence: '服务账户日志被删除，只影响历史排查。',
    suggestion: '可以直接清理。',
  },

  /* ---------- 谨慎类：删了会丢东西 ---------- */
  'im-cache': {
    level: 'careful',
    consequence: '聊天软件的文件缓存会被清掉，已下载的图片/文件/语音可能一并消失且无法恢复（聊天记录本身通常另存）。',
    suggestion: '先把要留的文件另存出来，再清理。',
  },
  'windows-old': {
    level: 'careful',
    consequence: '升级前的整个系统备份被删除，之后无法回滚到旧系统。',
    suggestion: '确认新系统稳定、不再需要回滚后再删。',
  },
  'user-profiles': {
    level: 'careful',
    consequence: '只清理 30 天未登录账户的配置目录，这些账户的桌面/文档会永久丢失。',
    suggestion: '先确认没有别人的账户需要保留；不确定就不要勾。',
  },
  'hiberfil': {
    level: 'careful',
    consequence: '会关闭休眠并删除 hiberfil.sys，同时快速启动也会失效。',
    suggestion: '需要休眠/快速启动的用户不要勾选。',
  },
  'winsxs': {
    level: 'careful',
    consequence: '调用 DISM 清理组件残留，耗时数分钟且不可中断；清理后将无法卸载已安装的更新。',
    suggestion: '空间确实紧张时再做，做之前先创建还原点。',
  },
  'drivers': {
    level: 'careful',
    consequence: '旧版驱动包被删除；如果之后要回滚驱动，需要重新下载。',
    suggestion: '保留最近一版驱动更稳妥。',
  },
  'restorepoints': {
    level: 'careful',
    consequence: '删除 C 盘所有系统还原点，系统出问题时将无法回滚。',
    suggestion: '强烈建议保留至少一个还原点，只删更早的。',
  },
};

/** 兜底文案：没有登记的 id 按 safety 给通用后果。 */
const FALLBACK = {
  safe: {
    consequence: '属于可清理内容，删除后会自动重建或需要时重新下载。',
    suggestion: '可以直接清理；不确定时先用回收站方式删除以便还原。',
  },
  careful: {
    consequence: '删除后无法自动恢复，请确认确实不再需要。',
    suggestion: '先「打开位置」确认内容，再决定是否删除。',
  },
};

/**
 * 取某个清理项的安全提示。
 * @param {{id?:string, safety?:string, name?:string}} item 清理项（C++ cleanScan 返回的结构）
 * @returns {{level:string, levelText:string, tone:string, consequence:string, suggestion:string, title:string}}
 */
function hintsFor(item) {
  const it = item && typeof item === 'object' ? item : {};
  const id = typeof it.id === 'string' ? it.id.trim() : '';
  const hit = Object.prototype.hasOwnProperty.call(HINTS, id) ? HINTS[id] : null;
  const level = (hit && hit.level) || (it.safety === 'careful' ? 'careful' : 'safe');
  const meta = LEVEL_META[level] || LEVEL_META.safe;
  const fallback = FALLBACK[level] || FALLBACK.safe;
  return {
    level,
    levelText: meta.text,
    tone: meta.tone,
    title: typeof it.name === 'string' ? it.name : '',
    consequence: (hit && hit.consequence) || fallback.consequence,
    suggestion: (hit && hit.suggestion) || fallback.suggestion,
  };
}

/**
 * 批量附加提示并汇总档位数量。
 * @param {Array} items 清理项数组
 * @returns {{items:Array, counts:{safe:number,careful:number,total:number}}}
 */
function hintsAll(items) {
  const list = Array.isArray(items) ? items : [];
  const counts = { safe: 0, careful: 0, total: 0 };
  const out = list.map((item) => {
    const hints = hintsFor(item);
    counts[hints.level] = (counts[hints.level] || 0) + 1;
    counts.total += 1;
    return Object.assign({}, item, { hints });
  });
  return { items: out, counts };
}

module.exports = { HINTS, FALLBACK, hintsFor, hintsAll };
