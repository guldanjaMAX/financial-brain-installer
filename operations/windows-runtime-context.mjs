import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, realpathSync } from "node:fs";
import { win32 } from "node:path";
import { resolveWindowsPowerShellPath } from "./npm-cli-runtime.mjs";

export const WINDOWS_UPDATE_PAGE_GUIDANCE =
  "Claude must start this update from the update page's Windows step, which uses the reviewed helper (support code WINDOWS_UPDATE_PAGE_REQUIRED).";
export const WINDOWS_RUNTIME_CONTEXT_GUIDANCE =
  "Claude must use the reviewed Windows step for this operation (support code WINDOWS_RUNTIME_CONTEXT_REQUIRED).";
export const WINDOWS_DAILY_TOOLS_MISSING =
  "Daily refresh stopped because tools were not found at the scheduled path. Claude should start the update from the update page's Windows step, which uses the reviewed helper (support code WINDOWS_DAILY_TOOLS_MISSING).";
export const WINDOWS_DAILY_TOOLS_MISSING_EXIT = 24;

const PACKAGE_IDENTITY = String.raw`
$ErrorActionPreference = 'Stop'
# Windows PowerShell's C# compiler can fail before reaching the API when
# TEMP contains non-ASCII characters. Bind this signature in memory.
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('FinancialBrainRuntimeContext'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
$type = $assembly.DefineDynamicModule('Native').DefineType('FinancialBrainRuntimeContext', 'Public')
$method = $type.DefinePInvokeMethod('GetPackageFullName', 'kernel32.dll', 'Public, Static, PinvokeImpl',
    [Reflection.CallingConventions]::Standard, [int], [type[]]@([IntPtr], [uint32].MakeByRefType(), [IntPtr]),
    [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
$method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
$native = $type.CreateType()
$node = [Diagnostics.Process]::GetProcessById(NODE_PID)
try {
    [uint32]$length = 0
    $code = $native::GetPackageFullName($node.Handle, [ref]$length, [IntPtr]::Zero)
    if ($code -eq 15700) { exit 0 }
    exit 1
} finally { $node.Dispose() }
`;

const packageStorage = path => /(?:^|[\\/])Packages(?:[\\/]|$)/iu.test(String(path || ""));

// Query the Node writer itself. A PowerShell child can have a different
// package identity from the process that launches it.
export function verifyWindowsRuntime(paths, environment = process.env) {
  try {
    const powershell = resolveWindowsPowerShellPath({ environment });
    const systemRoot = environment.SystemRoot || environment.SYSTEMROOT;
    const script = PACKAGE_IDENTITY.replace("NODE_PID", String(process.pid));
    const result = runLocalCheck(spawnSync, powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ], {
      windowsHide: true, timeout: LOCAL_CHECK_MS, maxBuffer: 16_384,
      env: { SystemRoot: systemRoot, TEMP: environment.TEMP, TMP: environment.TMP },
    });
    if (result.error || result.signal || result.status !== 0 ||
        [environment.LOCALAPPDATA, environment.APPDATA].some(packageStorage)) return "context";
  } catch { return "context"; }
  try {
    for (const path of paths) {
      if (!win32.isAbsolute(path) || packageStorage(path) || packageStorage(realpathSync.native(path))) return "tools";
      const descriptor = openSync(path, "r");
      try { if (!fstatSync(descriptor).isFile()) return "tools"; }
      finally { closeSync(descriptor); }
    }
  } catch { return "tools"; }
  return "verified";
}
