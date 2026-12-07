# Metadata only: GetFileAttributesW and FindFirstFileW never open the data fork.
# Keep paths on stdin and emit only attributes/tags, including on failure.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BrainCloudMetadata {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct FindData {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint SizeHigh, SizeLow, Tag, Reserved;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=14)] public string Alternate;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr FindFirstFileW(string path, out FindData data);
  [DllImport("kernel32.dll")] public static extern bool FindClose(IntPtr handle);
}
'@
  # Windows PowerShell emits a parsed JSON array as one pipeline object.
  # Keep that array so foreach sees each path instead of a nested array.
  $paths = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  $rows = @()
  foreach ($path in $paths) {
    $native = [string]$path
    if (-not $native.StartsWith('\\?\')) {
      if ($native.StartsWith('\\')) { $native = '\\?\UNC\' + $native.Substring(2) }
      else { $native = '\\?\' + $native }
    }
    $attributes = [BrainCloudMetadata]::GetFileAttributesW($native)
    if ($attributes -eq [uint32]::MaxValue) { $rows += $null; continue }
    $tag = [uint32]0
    if (($attributes -band 0x400) -ne 0) {
      $data = New-Object BrainCloudMetadata+FindData
      $handle = [BrainCloudMetadata]::FindFirstFileW($native, [ref]$data)
      if ($handle -eq [IntPtr](-1)) { $rows += $null; continue }
      try { $tag = $data.Tag } finally { [void][BrainCloudMetadata]::FindClose($handle) }
    }
    $rows += @{ attributes = $attributes; reparseTag = $tag }
  }
  [Console]::Out.Write((ConvertTo-Json -InputObject @($rows) -Compress))
} catch {
  [Console]::Error.Write('cloud metadata unavailable')
  exit 1
}
