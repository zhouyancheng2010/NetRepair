param([string]$Mode = 'status', [string]$Out, [string]$In, [string]$Json, [string]$Passphrase)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class CredApi {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
        [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
        [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredEnumerate(IntPtr filter, uint flags, out uint count, out IntPtr credentials);

    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr buffer);

    public static CREDENTIAL Get(IntPtr p) {
        return (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    }

    public static string BlobToBase64(CREDENTIAL c) {
        if (c.CredentialBlobSize == 0 || c.CredentialBlob == IntPtr.Zero) return "";
        byte[] b = new byte[c.CredentialBlobSize];
        Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
        return Convert.ToBase64String(b);
    }

    public static bool Write(string target, string user, string comment, uint type, uint persist, byte[] blob) {
        CREDENTIAL c = new CREDENTIAL();
        c.Type = type;
        c.TargetName = target;
        c.UserName = user;
        c.Comment = comment;
        c.Persist = persist;
        c.CredentialBlobSize = (uint)blob.Length;
        c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
        try {
            Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
            return CredWrite(ref c, 0);
        } finally {
            Marshal.FreeHGlobal(c.CredentialBlob);
        }
    }
}
'@

function New-CredKeyPair([string]$pass, [byte[]]$salt, [int]$iter) {
  # PBKDF2-HMAC-SHA256 派生 64 字节：前 32 字节做 AES 密钥，后 32 字节做 HMAC 密钥
  $kdf = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pass, $salt, $iter, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
  $raw = $kdf.GetBytes(64)
  $enc = New-Object byte[] 32
  $mac = New-Object byte[] 32
  [Array]::Copy($raw, 0, $enc, 0, 32)
  [Array]::Copy($raw, 32, $mac, 0, 32)
  return @{ Enc = $enc; Mac = $mac }
}

function Test-SameBytes([byte[]]$a, [byte[]]$b) {
  if ($null -eq $a -or $null -eq $b -or $a.Length -ne $b.Length) { return $false }
  $diff = 0
  for ($i = 0; $i -lt $a.Length; $i++) { $diff = $diff -bor ($a[$i] -bxor $b[$i]) }
  return ($diff -eq 0)
}

function Decrypt-Payload([string]$json, [string]$pass) {
  $w = $json | ConvertFrom-Json

  # v2：PBKDF2-SHA256(200k) + AES-256-CBC + HMAC-SHA256（先验 MAC 再解密）
  if ($w.version -eq 2) {
    if (-not $pass) { throw 'WRONG_PASSPHRASE' }
    $salt = [Convert]::FromBase64String([string]$w.kdf.salt)
    $iter = [int]$w.kdf.iter
    $keys = New-CredKeyPair $pass $salt $iter
    $iv = [Convert]::FromBase64String([string]$w.iv)
    $ct = [Convert]::FromBase64String([string]$w.data)
    $tag = [Convert]::FromBase64String([string]$w.tag)
    $hmac = [System.Security.Cryptography.HMACSHA256]::new($keys.Mac)
    $combined = New-Object byte[] ($iv.Length + $ct.Length)
    [Array]::Copy($iv, 0, $combined, 0, $iv.Length)
    [Array]::Copy($ct, 0, $combined, $iv.Length, $ct.Length)
    $calc = $hmac.ComputeHash($combined)
    if (-not (Test-SameBytes $calc $tag)) { throw 'WRONG_PASSPHRASE_OR_TAMPERED' }
    $aes = [System.Security.Cryptography.Aes]::Create()
    $aes.Key = $keys.Enc
    $aes.IV = $iv
    $dec = $aes.CreateDecryptor()
    $plain = $dec.TransformFinalBlock($ct, 0, $ct.Length)
    return ([System.Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json)
  }

  # v1（旧格式）：PBKDF2-SHA1(100k) + AES-256-CBC，无 MAC —— 只读兼容，导入后建议重新导出
  if ($w.enc) {
    if (-not $pass) { throw 'WRONG_PASSPHRASE' }
    $salt = [Convert]::FromBase64String($w.salt)
    $iv = [Convert]::FromBase64String($w.iv)
    $data = [Convert]::FromBase64String($w.data)
    $kdf = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pass, $salt, 100000)
    $aes = [System.Security.Cryptography.Aes]::Create()
    $aes.Key = $kdf.GetBytes(32)
    $aes.IV = $iv
    $dec = $aes.CreateDecryptor()
    try {
      $plain = $dec.TransformFinalBlock($data, 0, $data.Length)
      return ([System.Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json)
    } catch {
      throw 'WRONG_PASSPHRASE'
    }
  }

  throw 'UNSUPPORTED_FORMAT'
}

function Encrypt-Payload([string]$json, [string]$pass) {
  if ([string]::IsNullOrWhiteSpace($pass) -or $pass.Length -lt 12) { throw 'PASSPHRASE_TOO_WEAK' }
  $salt = New-Object byte[] 16
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($salt)
  $iter = 200000
  $keys = New-CredKeyPair $pass $salt $iter
  $aes = [System.Security.Cryptography.Aes]::Create()
  $aes.Key = $keys.Enc
  $aes.GenerateIV()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $ct = $aes.CreateEncryptor().TransformFinalBlock($bytes, 0, $bytes.Length)
  $combined = New-Object byte[] ($aes.IV.Length + $ct.Length)
  [Array]::Copy($aes.IV, 0, $combined, 0, $aes.IV.Length)
  [Array]::Copy($ct, 0, $combined, $aes.IV.Length, $ct.Length)
  $hmac = [System.Security.Cryptography.HMACSHA256]::new($keys.Mac)
  $tag = $hmac.ComputeHash($combined)
  return [ordered]@{
    version = 2
    kdf     = [ordered]@{ alg = 'PBKDF2-SHA256'; iter = $iter; salt = [Convert]::ToBase64String($salt) }
    cipher  = 'AES-256-CBC+HMAC-SHA256'
    iv      = [Convert]::ToBase64String($aes.IV)
    tag     = [Convert]::ToBase64String($tag)
    data    = [Convert]::ToBase64String($ct)
  }
}

function Get-AllCredentials([switch]$WithSecret) {
  $count = 0
  $ptr = [IntPtr]::Zero
  if (-not [CredApi]::CredEnumerate([IntPtr]::Zero, 0, [ref]$count, [ref]$ptr)) { return @() }
  $list = New-Object System.Collections.ArrayList
  try {
    for ($i = 0; $i -lt $count; $i++) {
      $p = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($ptr, $i * [IntPtr]::Size)
      $c = [CredApi]::Get($p)
      if ($c.Type -ne 1 -and $c.Type -ne 2) { continue }
      $lastText = ''
      try { if ($c.LastWritten.dwLowDateTime -ne 0) { $lastText = [DateTime]::FromFileTime(([int64]$c.LastWritten.dwHighDateTime -shl 32) -bor $c.LastWritten.dwLowDateTime).ToString('yyyy-MM-dd HH:mm') } } catch { }
      $item = [ordered]@{
        target = $c.TargetName
        user   = $c.UserName
        comment = [string]$c.Comment
        type   = [int]$c.Type
        persist = [int]$c.Persist
        last   = $lastText
      }
      if ($WithSecret) { $item.secret = [CredApi]::BlobToBase64($c) }
      [void]$list.Add($item)
    }
  } finally {
    [CredApi]::CredFree($ptr)
  }
  return @($list)
}

try {
  switch ($Mode) {
    'verify' {
      # 只解不开写：用于校验导出文件的口令/完整性（也给验收脚本用）
      $raw = Get-Content -LiteralPath $In -Raw -Encoding UTF8
      $d = Decrypt-Payload $raw $Passphrase
      [ordered]@{
        ok = $true
        version = [int]$d.version
        legacyFormat = ([int]$d.version -ne 2)
        count = @($d.items).Count
        computer = [string]$d.computer
        exportedAt = [string]$d.exportedAt
      } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'status' {
      $list = Get-AllCredentials
      [ordered]@{ computer = $env:COMPUTERNAME; items = @($list) } | ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'export' {
      # 强制口令：凭据是敏感数据，不再支持无口令明文导出
      if ([string]::IsNullOrWhiteSpace($Passphrase) -or $Passphrase.Length -lt 12) { throw 'PASSPHRASE_TOO_WEAK' }
      $payload = [ordered]@{ version = 2; exportedAt = (Get-Date).ToString('o'); computer = $env:COMPUTERNAME; items = @(Get-AllCredentials -WithSecret) }
      $json = $payload | ConvertTo-Json -Depth 6 -Compress
      $enc = Encrypt-Payload $json $Passphrase
      $enc | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'import' {
      $raw = Get-Content -LiteralPath $In -Raw -Encoding UTF8
      $d = Decrypt-Payload $raw $Passphrase
      $legacy = ($d.version -ne 2)
      $res = [ordered]@{ ok = $true; written = @(); failed = @(); legacyFormat = $legacy }
      foreach ($it in @($d.items)) {
        if (-not $it.target) { continue }
        $blob = [Convert]::FromBase64String([string]$it.secret)
        $okWrite = [CredApi]::Write($it.target, [string]$it.user, [string]$it.comment, [uint32]$it.type, [uint32]$it.persist, $blob)
        if ($okWrite) { $res.written += $it.target } else { $res.failed += "$($it.target) (错误码 $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
      }
      $res.ok = ($res.failed.Count -eq 0)
      $res | ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'action' {
      $req = Get-Content -LiteralPath $Json -Raw -Encoding UTF8 | ConvertFrom-Json
      $ok = $true; $msg = '已执行'
      switch ($req.action) {
        'add' {
          $blob = [System.Text.Encoding]::Unicode.GetBytes([string]$req.secret)
          $persist = if ($req.persist -eq 'session') { 1 } elseif ($req.persist -eq 'enterprise') { 3 } else { 2 }
          $ok = [CredApi]::Write([string]$req.target, [string]$req.user, [string]$req.comment, 1, [uint32]$persist, $blob)
          $msg = if ($ok) { "已保存凭据 $($req.target)" } else { "写入失败，错误码 $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
        }
        'delete' {
          $t = if ($req.type) { [uint32]$req.type } else { [uint32]1 }
          $ok = [CredApi]::CredDelete([string]$req.target, $t, 0)
          $msg = if ($ok) { "已删除凭据 $($req.target)" } else { "删除失败，错误码 $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
        }
        default { $ok = $false; $msg = "未知操作 $($req.action)" }
      }
      [ordered]@{ ok = $ok; msg = $msg } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    default { throw "未知模式 $Mode" }
  }
} catch {
  [ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress | Out-File -FilePath $Out -Encoding utf8
}
