# Docker / WSL 磁盘回收说明

- 脚本：`app/ps/docker-reclaim.ps1`
- 文档版本：V1.0.0（2026-12-10）
- 定位：Windows 终端运维脚本。**默认只统计、零变更**；只有显式 `-Apply` 才会清理，压缩虚拟磁盘还需要管理员权限与维护窗口。

---

## 1. 适用场景

适合：

1. Docker Desktop（WSL2 后端）长期使用后，`docker_data.vhdx` 只增不减，系统盘/数据盘剩余空间告警。
2. 需要先拿到「当前占用 + 可回收空间」基线，再决定是否清理（只读模式，随时可跑）。
3. 悬空镜像、已停止容器、悬空构建缓存堆积，希望在不碰业务卷的前提下回收空间。
4. `docker system prune` 已执行但磁盘空间没有变化，需要压缩 WSL 虚拟磁盘把空洞真正还给 Windows。
5. 批量运维（计划任务/巡检）需要结构化 JSON 结果留档、审计。

不适合或需另行处理：

- Docker 使用 Hyper-V 后端（无 `docker_data.vhdx`）→ 脚本自动降级为「docker 逻辑占用」口径，不做压缩。
- 远程 docker context / 非本机引擎 → 只做统计与 prune，`dockerFound` 与引擎检测按本机 CLI 判断。
- Linux 原生宿主机 → 本脚本仅面向 Windows。

---

## 2. 安全设计（默认不破坏）

| 约定 | 说明 |
| --- | --- |
| 默认只读 | 不加 `-Apply` 时只执行 `docker system df` 等查询，**不删除、不压缩、不停进程** |
| 默认不加 `-a` | 仅清理悬空镜像、已停止容器、未使用网络、悬空构建缓存；显式 `-PruneAll` 才加 `-a` |
| 永不加 `--volumes` | Docker 卷（含数据库等用户数据）**不会被删除** |
| 不碰数据目录 | 脚本不删除、不移动 Docker 数据目录与 vhdx，只做压缩 |
| 压缩前先停服 | 自动停止 Docker Desktop 与 WSL（压缩前置条件），**不会自动重启**，避免影响正在使用容器的用户 |
| 单步失败不中断 | prune / Optimize-VHD / diskpart / wsl 任一步失败只写入 `notes`，继续后续步骤 |
| 不自动提权 | 非管理员时跳过压缩并在 `notes` 说明，需要人工以管理员身份重跑 |
| 外部调用带超时 | docker CLI 无响应时按超时终止，避免卡死调用方（实测存在 `system df` 挂起的环境） |
| 压缩双通道 | 优先 `Optimize-VHD`，失败回退 `diskpart compact vdisk`，两种都失败也不修改磁盘内容 |

> `docker system prune` 属于不可逆操作。默认模式只清理「悬空/停止/未使用」对象；`-PruneAll` 会额外清理未被任何容器使用的镜像，执行前请确认。

---

## 3. 前置条件

1. Windows 10/11，PowerShell 5.1（脚本按 5.1 语法编写，文件 UTF-8 BOM）。
2. 已安装 Docker Desktop；`docker.exe` 优先从 `D:\Program Files\Docker\resources\bin\docker.exe` 探测，其次 `%ProgramFiles%`、`%LOCALAPPDATA%`、`PATH`。
3. 压缩需要：
   - 管理员权限（UAC 提权）；
   - `wsl.exe`（通常位于 `%SystemRoot%\System32`）；
   - Hyper-V PowerShell 模块（提供 `Optimize-VHD`）**或** `diskpart.exe`（系统自带，作为回退）。
4. 维护窗口：压缩期间 Docker 会被关闭，容器停止；磁盘越大，`Optimize-VHD -Mode Full` 耗时越长（数分钟级）。

---

## 4. 参数

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `-Out` | string | `%TEMP%\docker-reclaim-<时间戳>.json` | 结果 JSON 输出路径；父目录不存在会自动创建 |
| `-Apply` | switch | 关 | 真正执行 `docker system prune`，并在找到 vhdx 时尝试压缩 |
| `-PruneAll` | switch | 关 | 仅配合 `-Apply` 生效；为 `system prune` 追加 `-a` |
| `-VhdPath` | string | 自动探测 | 指定 vhdx 路径（必须以 `.vhdx` 结尾且存在，否则回退自动探测） |

vhdx 自动探测顺序：

1. `-VhdPath`（若存在且为 `.vhdx`）；
2. `D:\Program Files\Docker\DockerData\wsl\disk\docker_data.vhdx`；
3. `D:\Program Files\Docker\DockerData\wsl\data\ext4.vhdx`；
4. `%ProgramFiles%\Docker\DockerData\wsl\disk\docker_data.vhdx`；
5. Docker Desktop 设置（`%APPDATA%\Docker\settings-store.json`、`settings.json`）中的 `DataFolder`/`dataFolder`/`DataRoot` 推导出的 `wsl\disk\docker_data.vhdx`、`wsl\data\ext4.vhdx`；
6. `%LOCALAPPDATA%\Docker\wsl\disk\docker_data.vhdx`、`%LOCALAPPDATA%\Docker\wsl\data\ext4.vhdx`；
7. 兜底：在 `D:\Program Files\Docker`、`%ProgramFiles%\Docker`、`%LOCALAPPDATA%\Docker` 下按深度 5 搜索 `docker_data.vhdx` / `ext4.vhdx`。

---

## 5. 命令示例

```powershell
# 1) 只统计（默认，只读；建议先跑这个）
.\app\ps\docker-reclaim.ps1 -Out D:\temp\docker-reclaim.json

# 2) 标准清理：悬空镜像/已停止容器/未使用网络/构建缓存 + 压缩 vhdx
#    需管理员权限；会先关闭 Docker Desktop 与 WSL
Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','.\app\ps\docker-reclaim.ps1','-Apply','-Out','D:\temp\docker-reclaim.json'

# 3) 深度清理：额外清理未被使用的镜像（不可逆，风险更高）
.\app\ps\docker-reclaim.ps1 -Apply -PruneAll -Out D:\temp\docker-reclaim.json

# 4) 自定义虚拟磁盘位置（例如 Docker 数据目录改到 E 盘）
.\app\ps\docker-reclaim.ps1 -Apply -VhdPath 'E:\DockerData\wsl\disk\docker_data.vhdx' -Out D:\temp\docker-reclaim.json

# 5) 读取结果
$r = Get-Content D:\temp\docker-reclaim.json -Raw -Encoding UTF8 | ConvertFrom-Json
'{0} -> {1} GB, 释放 {2} GB, prune={3}, compact={4}' -f $r.beforeGB, $r.afterGB, $r.freedGB, $r.pruned, $r.compacted
$r.notes | ForEach-Object { Write-Host $_ }
```

内联执行（与安全卫士 `app/main.js` 的 `runPS` 方式一致，脚本内容被包进脚本块后追加 `-Out`）：

```powershell
& { <docker-reclaim.ps1 全文> } -Apply -Out 'D:\temp\docker-reclaim.json'
```

计划任务示例（每日 03:00 只读巡检，只留档不清理）：

```powershell
$act = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "I:\安装包\NetRepair\app\ps\docker-reclaim.ps1" -Out "D:\temp\docker-reclaim-daily.json"'
$trg = New-ScheduledTaskTrigger -Daily -At '03:00'
Register-ScheduledTask -TaskName 'Docker磁盘巡检' -Action $act -Trigger $trg -RunLevel Highest
```

---

## 6. 执行流程

```
0. 探测 vhdx（不依赖引擎，未装/未跑 Docker 时也能报告磁盘占用）
1. 检测 docker.exe → 检测 com.docker* 进程 → docker version 探测引擎
   未安装 / 未运行：ok=false，中文说明，不做任何变更
2. 统计：docker system df（容错解析 Images / Containers / Local Volumes / Build Cache）
3. 仅 -Apply：
   3.1 docker system prune -f（-PruneAll 时追加 -a）
   3.2 再次 system df，记录清理后逻辑占用
   3.3 找到 vhdx 且为管理员时：
       记录压缩前大小 → docker desktop stop + 关闭 Docker Desktop 进程
       → wsl --shutdown → 等待 vhdx 独占可打开
       → 优先 Optimize-VHD -Mode Full
       → 失败回退 diskpart（select vdisk + compact vdisk；
         再失败回退 select vdisk + attach vdisk readonly + compact vdisk + detach）
       记录压缩后大小
4. 汇总 beforeGB / afterGB / freedGB（两位小数），写 JSON
```

说明：

- 压缩前必须停止 Docker/WSL，否则 vhdx 被占用，两种压缩方式都会失败（脚本仍会尝试并在 `notes` 记录原因）。
- 脚本**不会**自动重新启动 Docker Desktop；清理完成后按业务需要手动启动。
- 无论成功失败，脚本都会写出 JSON；异常会被捕获成 `ok=false` + `notes`。

---

## 7. 输出 JSON

```json
{
  "ok": true,
  "dockerFound": true,
  "beforeGB": 7.29,
  "afterGB": 3.12,
  "freedGB": 4.17,
  "pruned": true,
  "compacted": true,
  "notes": [
    "WSL 虚拟磁盘：D:\\Program Files\\Docker\\DockerData\\wsl\\disk\\docker_data.vhdx（7.29GB）",
    "docker.exe：D:\\Program Files\\Docker\\resources\\bin\\docker.exe",
    "docker system df（清理前）：镜像 4.25GB，容器 1.15GB，卷 2.33GB，构建缓存 1.00GB；合计 8.73GB",
    "执行：docker system prune -f",
    "prune 完成，docker 报告回收 1.2GB",
    "Optimize-VHD（Hyper-V，Full）执行成功：vhdx 7.29GB → 3.12GB"
  ]
}
```

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `ok` | bool | 本次任务是否按请求完成。未安装/未运行 Docker、prune 失败、请求了压缩但未压缩成功均为 `false`；此时仍返回已测得的数据与 `notes` |
| `dockerFound` | bool | 是否探测到 `docker.exe`（表示「Docker 已安装」；引擎是否在跑看 `notes`） |
| `beforeGB` | number | 执行前占用（GB，两位小数） |
| `afterGB` | number | 执行后占用（GB，两位小数） |
| `freedGB` | number | `beforeGB - afterGB`，不为负（异常时按 0 计并写 `notes`） |
| `pruned` | bool | 是否成功执行 prune（只读模式恒为 `false`） |
| `compacted` | bool | 压缩动作是否成功执行（`Optimize-VHD` 或 `diskpart`；只读/无 vhdx/非管理员恒为 `false`） |
| `notes` | string[] | 中文执行日志：探测结果、df 明细、每步结果与失败原因、占用口径、耗时 |

**占用口径**（`notes` 中会明确写出）：

- 找到 vhdx：`beforeGB/afterGB` 取 **vhdx 文件实际大小**，这与 Windows 磁盘占用一致，压缩效果可直接体现；
- 未找到 vhdx：退化为 `docker system df` 合计（逻辑占用），此时 `freedGB` 只是逻辑占用的下降量，宿主磁盘不一定立即变小；
- 两者都没有（未安装 Docker 且无 vhdx）：均为 0，并在 `notes` 说明。
- 换算：`1GB = 1024^3 字节`；`beforeGB/afterGB/freedGB` 均保留两位小数，四舍五入后三者可能有 0.01 的舍入差。
- 编码：JSON 文件为 UTF-8（带 BOM），与仓库其它 `ps` 脚本一致；PowerShell 5.1 的 `Get-Content` 可自动识别，Node 侧（`main.js`）解析前会去掉 BOM。

---

## 8. 风险与注意事项

1. **压缩会中断业务**：Docker Desktop 被关闭、容器停止。请在维护窗口执行，并提前通知使用容器的同事。
2. **prune 不可逆**：`docker system prune -f` 会删除已停止容器、悬空镜像、未使用网络、悬空构建缓存；`-PruneAll` 还会删除「未被任何容器使用」的镜像（下次使用需重新拉取/构建）。
3. **卷不会被清理**：脚本从不传 `--volumes`，也不会删除卷；如确需清理卷，请人工 `docker volume rm` 并自行确认数据归属。
4. **WSL 虚拟磁盘只增不减**：在容器内删除文件，宿主上的 vhdx 不会自动缩小；必须 prune + 压缩两步才能真正释放。仅执行 prune 时 `freedGB` 可能为 0（脚本会在 `notes` 提示）。
5. **`Optimize-VHD -Mode Full` 较慢**：几十 GB 的 vhdx 可能耗时数分钟，期间磁盘 I/O 较高；不要与其他重 I/O 任务并行。
6. **vhdx 被占用**：若 Docker Desktop、WSL 或备份/杀软仍持有句柄，压缩会失败；脚本会等待约 45 秒并在 `notes` 记录，可稍后重试。
7. **不要手工删除 `docker_data.vhdx`**：等同清空所有镜像、容器、卷数据，属于灾难性操作，本脚本不会这样做。
8. **非管理员**：prune 可执行，压缩会被跳过，`ok=false`，需要以管理员身份重跑。
9. **自定义安装**：Docker 数据目录被改到其他盘时，优先用 `-VhdPath` 显式指定；探测失败时 `notes` 会说明，`freedGB` 退回逻辑口径。
10. **杀软/EDR 拦截**：`diskpart`、`wsl --shutdown`、结束 `Docker Desktop` 进程可能被终端安全软件拦截，失败原因会写入 `notes`。
11. **并发**：同一台机器不要同时跑多个本脚本实例（会互相争抢 vhdx 与 Docker 停止状态）。

---

## 9. 如何验证释放

按顺序做，任一项都能独立佐证：

1. **脚本自身 JSON**：对比 `beforeGB` / `afterGB` / `freedGB`，并阅读 `notes` 里的「压缩前/后 vhdx 大小」。
2. **vhdx 文件大小**（最直接，等于宿主磁盘占用）：

   ```powershell
   $v = 'D:\Program Files\Docker\DockerData\wsl\disk\docker_data.vhdx'
   $i = Get-Item -LiteralPath $v
   '{0:N0} bytes = {1:N2} GB' -f $i.Length, ($i.Length / 1GB)
   ```

   压缩前后各取一次，差值应约等于 `freedGB`。

3. **docker 逻辑占用**（证明 prune 生效）：

   ```powershell
   docker system df
   docker system df -v   # 逐项明细
   ```

4. **宿主剩余空间**：

   ```powershell
   Get-Volume -DriveLetter D | Select-Object DriveLetter, SizeRemaining, @{n='FreeGB';e={[math]::Round($_.SizeRemaining/1GB,2)}}
   ```

   或资源管理器查看 D 盘可用空间（压缩完成后应增加）。

5. **功能回归**（压缩后启动 Docker Desktop，确认数据完好）：

   ```powershell
   Start-Process 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
   docker version
   docker images
   docker ps -a
   docker volume ls
   ```

   `docker images` / `docker volume ls` 中应保留未被 prune 的对象（卷应全部保留）。

6. **手动复核压缩**（不改数据，仅验证工具链可用）：

   ```powershell
   # 需先关闭 Docker Desktop 并执行 wsl --shutdown
   Optimize-VHD -Path 'D:\Program Files\Docker\DockerData\wsl\disk\docker_data.vhdx' -Mode Full
   # 或 diskpart 脚本（另存为 compact.txt，ANSI 编码）
   # select vdisk file="D:\Program Files\Docker\DockerData\wsl\disk\docker_data.vhdx"
   # compact vdisk
   # exit
   ```

---

## 10. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `ok=false`，`notes` 提示「未检测到 docker.exe」 | 未安装 Docker Desktop，或 `docker.exe` 不在默认路径/PATH；安装后再跑，或临时把 Docker 加入 PATH |
| `ok=false`，提示「Docker 引擎未运行或无法连接」 | Docker Desktop 未启动、WSL 引擎异常；启动后重试。脚本此时不做任何变更 |
| `ok=false`，提示「docker system df 执行失败或超时」 | 引擎繁忙或异常（实测有环境 `system df` 卡住）；`docker version` 正常但 df 卡住时需重启 Docker Desktop / `wsl --shutdown` 后重试 |
| `pruned=true` 但 `freedGB=0` | 正常：prune 只回收容器内空间，vhdx 未压缩前宿主磁盘不变；加 `-Apply` 走压缩，或查看 `notes` 中压缩失败原因 |
| `notes` 提示「未找到 docker_data.vhdx」 | Hyper-V 后端/自定义路径；用 `-VhdPath` 指定，或确认 Docker 数据目录位置后重跑 |
| `notes` 提示「未检测到 Optimize-VHD」 | 未安装 Hyper-V PowerShell 模块；脚本自动回退 `diskpart`，不影响最终结果 |
| `notes` 提示「vhdx 仍被占用」 | Docker/WSL/杀软仍持有句柄；手动 `wsl --shutdown`、退出 Docker Desktop 后重跑，或重启后压缩 |
| `compacted=false`，`ok=false` | 压缩未成功（非管理员/文件被占用/磁盘工具报错），`notes` 有具体退出码与片段；数据未被修改，可重试 |
| 压缩后 `docker images` 少了一些镜像 | 使用了 `-PruneAll`，未被容器使用的镜像被清理；重新 `docker pull` / 重新构建即可 |
| 脚本能否直接删 Docker 数据目录？ | 不能，设计上不允许：脚本只执行 prune 与 vhdx 压缩，不删除目录/卷 |

---

## 11. 与安全卫士集成

`app/main.js` 的 `runPS` 会把 `app/ps/*.ps1` 的内容内联进一个脚本块再执行，并追加 `-Out <临时 json>`：

```
& { <脚本全文> } <参数...> -Out '<outFile>'
```

因此本脚本遵守以下约定：

- 不使用 `$PSScriptRoot` / `$MyInvocation.MyCommand.Path`（内联后为空）；
- 不调用 `exit`（避免提前结束包装脚本）；
- 结果只通过 `-Out` 输出 JSON（UTF-8 带 BOM，与仓库其它 `ps` 脚本一致；`main.js` 解析前会去掉 BOM）；
- 参数只使用开关与字符串，避免交互式输入；
- 全程无 `Read-Host`、无弹窗、无 `pause`。

建议的 IPC 接线（本次不改动 `main.js`，仅说明）：`-Apply` 走管理员提权（`elevated=true`），并在渲染层做二次确认；只读统计走普通权限即可。

---

## 12. 自检结果（2026-12-10）

| 检查项 | 结果 |
| --- | --- |
| 文件编码 | UTF-8 BOM（`EF BB BF`） |
| JSON 编码 | UTF-8 带 BOM（`Get-Content -Raw` 可自动识别；Node 侧剥离 BOM 后 `JSON.parse`） |
| PowerShell 5.1 语法 | `[Parser]::ParseFile` 0 错误 |
| 禁用构造 | 无三元运算符、无 `??` |
| 真实环境只读模式 | `dockerFound=true`，vhdx 7.29GB，`ok=false`（该机 `docker system df` 持续卡住，按超时记录）；未做任何变更 |
| 模拟 docker（标准 `df` 输出） | 明细解析正确：4.567GB→4.25GB、1.234GB→1.15GB、2.5GB→2.33GB、1.075GB→1.00GB，合计 8.73GB |
| 模拟 `-Apply` | `pruned=true`，prune 参数为 `system prune -f`；`-PruneAll` 时为 `system prune -f -a` |
| 模拟压缩成功 | 100MB dummy vhdx → 20MB，`beforeGB=0.10`、`afterGB=0.02`、`freedGB=0.08`、`compacted=true` |
| 模拟压缩失败 | `Optimize-VHD` 与 `diskpart` 均失败时只写 `notes`，脚本继续执行并输出 JSON（`ok=false`） |
| 模拟未安装 Docker | `ok=false`、`dockerFound=false`，中文说明，`beforeGB/afterGB` 取 vhdx 大小 |
| 内联执行（main.js 方式） | 参数绑定与 `-Out` 输出正常 |

> 说明：压缩路径为 mock 验证（`Optimize-VHD`/`diskpart` 被替换），**未对真实 vhdx 执行压缩**；真实环境的压缩效果请按第 9 节自行验证。
