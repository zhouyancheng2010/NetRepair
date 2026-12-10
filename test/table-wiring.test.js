'use strict';

// 接线契约测试：只校验“改坏了会静默失效”的接线点（脚本顺序、三个列表挂载、
// 回滚开关、任务打点与取消 IPC）。渲染细节由 CDP 冒烟与人工目视验收覆盖。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'app', 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'app', 'renderer', 'renderer.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'app', 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'app', 'preload.js'), 'utf8');

test('index.html：table-widget.js 必须在 renderer.js 之前加载', () => {
  const widgetAt = html.indexOf('<script src="table-widget.js">');
  const rendererAt = html.indexOf('<script src="renderer.js">');
  assert.ok(widgetAt > 0, 'index.html 未引入 table-widget.js');
  assert.ok(rendererAt > 0, 'index.html 未引入 renderer.js');
  assert.ok(rendererAt > widgetAt, 'table-widget.js 必须排在 renderer.js 之前');
});

test('renderer：三个长列表都挂到 TableWidget，并保留 ?legacy-table=1 回滚', () => {
  assert.match(renderer, /legacy-table=1/, '缺少回滚开关');
  assert.ok(renderer.includes('const PROC_COLUMNS'), '缺少进程列定义');
  assert.ok(renderer.includes('const SVC_COLUMNS'), '缺少服务列定义');
  assert.ok(renderer.includes('const BIG_COLUMNS'), '缺少大文件列定义');
  assert.ok(renderer.includes("$('bigTable')"), '大文件容器未接线');
  assert.ok(/api\.mount\(\$\(isProc \? 'procTable' : 'svcTable'\)/.test(renderer), '进程/服务容器未接线');
});

test('renderer：大文件勾选按路径维护（Set<path>），不依赖行索引', () => {
  assert.match(renderer, /selectable:\s*\{\s*keyOf:\s*\(it\)\s*=>\s*it\.path\s*\}/);
  assert.match(renderer, /bigPicked = new Set\(keys\)/);
  assert.match(renderer, /bigPicked\.has\(it\.path\)/);
});

test('main：长任务打点覆盖 callStreaming / runPS / runPSJson 并登记进度', () => {
  assert.match(main, /function callStreaming\(args, onProgress, meta\)/);
  assert.match(main, /function runPS\(name, args, elevated, outFile, taskId\)/);
  assert.match(main, /function runPSJson\(name, args, elevated, meta\)/);
  assert.ok(main.includes('taskProgress(taskId, p)'), 'callStreaming 未上报进度');
  assert.ok(main.includes('taskStore.prune(FINISHED_TASK_LIMIT)'), '任务表未做上限裁剪');
  assert.ok(main.includes("label: '网络检测'"), 'A4-01 网络检测未登记任务');
  assert.ok(main.includes("label: '垃圾清理'"), 'A4-02 清理未登记任务');
});

test('main / preload：任务面板可取消运行中任务且能清空终态任务', () => {
  assert.ok(main.includes("ipcMain.handle('taskCancel'"), '缺少 taskCancel');
  assert.ok(main.includes("ipcMain.handle('tasksClear'"), '缺少 tasksClear');
  assert.ok(preload.includes("ipcRenderer.invoke('taskCancel'"), 'preload 未暴露 taskCancel');
  assert.ok(preload.includes("ipcRenderer.invoke('tasksClear'"), 'preload 未暴露 tasksClear');
});
