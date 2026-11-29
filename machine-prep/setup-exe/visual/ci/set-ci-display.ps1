# CI runner only. Hosted Windows runners start at 1024x768, and Windows caps a window at the
# screen size plus a small margin, so the 1280x800 and 1920x1080 captures cannot fit. Switch the
# runner's display to the largest mode it offers (at least 1920x1080 when available). Best effort:
# the render stage itself still fails if a viewport cannot be reached; this never relaxes a check.
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CiDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
    public int dmFields; public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency; public int dmICMMethod; public int dmICMIntent;
    public int dmMediaType; public int dmDitherType; public int dmReserved1; public int dmReserved2;
    public int dmPanningWidth; public int dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE dm);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int ChangeDisplaySettings(ref DEVMODE dm, int flags);
  public static DEVMODE MakeMode() { DEVMODE d = new DEVMODE(); d.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE)); return d; }
}
'@
$best=$null
for($i=0;;$i++){
  $mode=[CiDisplay]::MakeMode()
  if(-not [CiDisplay]::EnumDisplaySettings($null,$i,[ref]$mode)){break}
  if($null -eq $best -or ($mode.dmPelsWidth*$mode.dmPelsHeight) -gt ($best.dmPelsWidth*$best.dmPelsHeight)){$best=$mode}
}
if($null -eq $best){Write-Host 'CI_DISPLAY no modes listed; keeping the current display';exit 0}
$best.dmFields=0x00080000 -bor 0x00100000
$result=[CiDisplay]::ChangeDisplaySettings([ref]$best,0)
Add-Type -AssemblyName System.Windows.Forms
Write-Host ('CI_DISPLAY requested '+$best.dmPelsWidth+'x'+$best.dmPelsHeight+' result='+$result+' now='+[System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Size)
exit 0
