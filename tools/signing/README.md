# 代码签名（自签名）

本目录存放「安全卫士」的代码签名材料与工具。**没有私钥**——私钥在构建机的证书存储里，不可导出。

## 文件

| 文件 | 说明 |
|---|---|
| `SafeCenter-CodeSigning.cer` | 公钥证书，可随仓库/安装包分发，用于在目标机器上建立信任 |
| `sign-artifacts.ps1` | 给已构建的产物补签名并校验（幂等，可重复执行） |
| `install-cert.ps1` | 在目标机器导入/移除信任（`-Scope CurrentUser` 或 `LocalMachine`） |

## 证书

| 项 | 值 |
|---|---|
| 主题 | `CN=安全卫士 (SafeCenter), O=SafeCenter, C=CN` |
| 类型 | 自签名代码签名证书（EKU = Code Signing `1.3.6.1.5.5.7.3.3`） |
| 算法 | RSA 3072 / SHA-256 |
| 有效期 | 2026-12-11 ~ 2029-12-11（3 年） |
| 指纹 | `068EBEAC616A305CB38214EE9EFB540190BA1D4B` |
| 私钥 | 不可导出（Non-exportable），只存在于构建机 `Cert:\CurrentUser\My` |

## 构建时怎么用

`build.ps1` 默认自动签名（找到证书就签，`-NoSign` 可关）：

1. 设置 `CSC_NAME=安全卫士 (SafeCenter)`，electron-builder 打包时用它签主程序与安装包（这样安装包里的 payload 也是签过的）；
2. 打包完成后调用 `sign-artifacts.ps1`，补签 electron-builder 覆盖不到的 `安全卫士托盘.exe`、`resources\core\NetRepair.exe`，并对全部产物做"指纹必须匹配"的校验。

单独补签已构建的产物：

```powershell
.\tools\signing\sign-artifacts.ps1 -Version 2.4.109
```

## 目标机器怎么信任

自签名证书默认不被任何机器信任，**不导入就仍会提示"未知发布者"**。两种方式：

```powershell
# 方式一：只对当前用户生效（不需要管理员）
.\install-cert.ps1 -Scope CurrentUser

# 方式二：本机所有用户生效（需要管理员）
.\install-cert.ps1 -Scope LocalMachine
```

导入后验证：

```powershell
Get-AuthenticodeSignature 'D:\Program Files\安全卫士\安全卫士.exe' | Format-List Status, SignerCertificate
# 期望：Status = Valid，SignerCertificate.Subject = CN=安全卫士 (SafeCenter), ...
```

撤销信任：

```powershell
.\install-cert.ps1 -Remove -Scope LocalMachine
```

## 边界与风险

- **不是全球可信**：只有导入过这张证书的机器才认它。发给陌生人第一次运行仍会出现"未知发布者 / SmartScreen 警告"。
- **不要自动给用户装根证书**：安装器自动导入 = 自己给自己授信，会削弱系统信任模型。当前实现只在 README 里给出命令，由使用者自行决定。
- **私钥不可导出**：构建机重装/换机后证书即丢失。届时需要重新生成证书（指纹会变），并让所有目标机器重新导入；已发布的旧版本签名仍可验证（用旧 `.cer`）。
- **想彻底消除警告**：需要 CA 签发的 OV/EV 代码签名证书（Certum Open Source ≈ €100/年、SSL.com/DigiCert OV/EV、或 Azure Trusted Signing）。换证书只需改 `build.ps1 -SignSubject` 与 `app/signing.json` 里的指纹。

## 与升级链的关系

`app/signing.json` 里记录了指纹与是否强制：

```json
{ "thumbprint": "068EBEAC616A305CB38214EE9EFB540190BA1D4B", "require": false }
```

- `require: false`（当前）：升级包优先校验 Authenticode 签名；签名无效/不受信任时**回退到 SHA-256 校验**，并在审计里记一条 `update-signature-warn`。
- `require: true`（换成 CA 证书后建议开启）：签名必须有效且指纹匹配，否则拒绝自动更新。
