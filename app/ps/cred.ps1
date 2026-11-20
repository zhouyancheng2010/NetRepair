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

function Decrypt-Payload([string]$json, [string]$pass) {
  $w = $json | ConvertFrom-Json
  if (-not $w.enc) { return $w }
  $salt = [Convert]::FromBase64String($w.salt)
  $iv = [Convert]::FromBase64String($w.iv)
  $data = [Convert]::FromBase64String($w.data)
  $kdf = New-Object System.Security.Cryptography.Rfc2898DeriveBytes($pass, $salt, 100000)
  $aes = [System.Security.Cryptography.Aes]::Create()
  $aes.Key = $kdf.GetBytes(32)
  $aes.IV = $iv
  $dec = $aes.CreateDecryptor()
  $plain = $dec.TransformFinalBlock($data, 0, $data.Length)
  return ([System.Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json)
}

function Encrypt-Payload([string]$json, [string]$pass) {
  $salt = New-Object byte[] 16
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($salt)
  $kdf = New-Object System.Security.Cryptography.Rfc2898DeriveBytes($pass, $salt, 100000)
  $aes = [System.Security.Cryptography.Aes]::Create()
  $aes.Key = $kdf.GetBytes(32)
  $aes.GenerateIV()
  $enc = $aes.CreateEncryptor()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $ct = $enc.TransformFinalBlock($bytes, 0, $bytes.Length)
  return [ordered]@{ enc = $true; salt = [Convert]::ToBase64String($salt); iv = [Convert]::ToBase64String($aes.IV); data = [Convert]::ToBase64String($ct) }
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
    'status' {
      $list = Get-AllCredentials
      [ordered]@{ computer = $env:COMPUTERNAME; items = @($list) } | ConvertTo-Json -Depth 5 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'export' {
      $payload = [ordered]@{ version = 1; exportedAt = (Get-Date).ToString('o'); computer = $env:COMPUTERNAME; items = @(Get-AllCredentials -WithSecret) }
      $json = $payload | ConvertTo-Json -Depth 6 -Compress
      $outObj = if ($Passphrase) { Encrypt-Payload $json $Passphrase } else { $payload }
      $outObj | ConvertTo-Json -Depth 6 -Compress | Out-File -FilePath $Out -Encoding utf8
    }
    'import' {
      $raw = Get-Content -LiteralPath $In -Raw -Encoding UTF8
      $d = Decrypt-Payload $raw $Passphrase
      $res = [ordered]@{ ok = $true; written = @(); failed = @() }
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
