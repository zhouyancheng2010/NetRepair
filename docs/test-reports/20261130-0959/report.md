# 安全卫士 v2.4.75 验收报告

- 执行时间：2026-11-30 09:59
- 执行人：自动化验收脚本（`test/acceptance/run-all.ps1`）
- 上位标准：`docs/测试标准-通用-QA-STD-001.md`（通用）
- 专用门禁：`docs/测试标准-安全卫士-专用门禁-V1.0.md`
- 证据目录：`docs/test-reports/20261130-0959/`

## 1. 结论

**PASS**（无 P0/P1 阻断项）

| 层 | 结果 | 关键数据 |
| --- | --- | --- |
| L1 单元 | 通过 | 123 passed / 0 failed |
| L2 集成契约 | 通过 | users / startup / printer / smb-status / power / quickaccess 全部 ok |
| L3 UI E2E | 通过 | 17 个视图全部渲染，`Runtime.exceptionThrown = 0` |
| L4 回归 | 通过 | L1+L3 重跑；历史缺陷项已核对（拖动/滚动条/抓包/右键菜单已移除） |
| L5 非功能 | 通过（含 2 项 P2） | 启动 4.9s；内存 1166MB；空闲 CPU 0%；qaStatus 5.7s；powerStatus 8.8s |
| L6 发布/回滚 | 通过 | 便携版/安装版/已安装版 = 2.4.75；卸载器与快捷方式正确 |

## 2. 详细数据

### L1 单元测试

```
node --test
tests 123 / pass 123 / fail 0
```

覆盖：AES/DES/3DES/SM4/RSA/SM2/KDF/方案序列化/载荷/探针解析。

### L2 脚本契约

| 脚本 | 结果 |
| --- | --- |
| users.ps1 -Mode status | ok |
| startup.ps1 -Mode status | ok |
| printer.ps1 -Mode status | ok |
| smb-status.ps1 | ok |
| power.ps1 -Mode status | ok |
| quickaccess.ps1 -Mode status | ok |

### L3 UI

- 视图：network / clean / big / nm / bsod / audit / sys / share / users / cred / snapshot / power / quickaccess / startup / cap / crypt / settings
- 关键控件：导航 16 项、快速访问输入框/保存/打开目录/自动备份开关、电源卡片、抓包筛选、加解密流水线均在
- 交互：保存镜像路径 → 回读一致；打开备份目录 → `ok=true`
- 异常：0

### L5 非功能

| 指标 | 实测 | 阈值 | 判定 |
| --- | --- | --- | --- |
| 启动到 CDP 可用 | 4922 ms | ≤ 10000 | 通过 |
| 内存（4 进程合计） | 1166 MB | ≤ 1500 | 通过 |
| 空闲 CPU（10s） | 0% | ≤ 3% | 通过 |
| qaStatus IPC | 5699 ms | ≤ 10000 | 通过（P2 优化） |
| powerStatus IPC | 8841 ms | ≤ 10000 | 通过（P2 优化） |

### L6 发布

```
便携版 ProductVersion : 2.4.75.0
安装包 ProductVersion : 2.4.75
已安装 ProductVersion : 2.4.75.0
卸载器               : 存在
快捷方式             : D:\Program Files\安全卫士\安全卫士.exe
```

## 3. 缺陷与优化项

| 编号 | 级别 | 描述 | 处理 |
| --- | --- | --- | --- |
| OBS-001 | P2 | `powerStatus` 耗时 8.8s（多次 powercfg 调用 + PowerShell 启动） | 排期：合并 powercfg 调用 / 结果缓存 |
| OBS-002 | P2 | `qaStatus` 耗时 5.7s（计划任务查询 + 目录扫描） | 排期：拆分为快速状态 + 明细懒加载 |
| OBS-003 | P3 | 内存 1.17GB 接近 1.5GB 门限（Electron 多进程基线） | 观察，暂不处理 |

无 P0/P1。

## 4. 证据清单

- `unit-report.txt`：单元测试输出
- `api-report.json`：L2 脚本契约结果与耗时
- `ui-report.json`：L3 视图/控件/交互/异常
- `summary.json`：全层汇总（含阈值判定）
- 本报告：`report.md`

## 5. 豁免

无。

## 6. 签字

| 角色 | 姓名 | 日期 |
| --- | --- | --- |
| 测试 | 自动化 | 2026-11-30 |
| 负责人 | 待签 | |
