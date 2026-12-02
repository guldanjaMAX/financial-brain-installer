# Windows-only real AuthProcess launch with a local fixture child; never starts a browser, CLI or provider.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
if (Test-Path -LiteralPath $Output) { throw 'HIDDEN_PROCESS_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$harness=@'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
internal static class HiddenProcessHarness {
    static int checks;
    static void Check(bool pass) { checks++; if (!pass) throw new Exception("HIDDEN_CHECK_" + checks); }
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--fixture-child") {
            IntPtr console = GetConsoleWindow();
            if (console != IntPtr.Zero && IsWindowVisible(console)) return 41;
            if (!Console.IsOutputRedirected || !Console.IsErrorRedirected) return 42;
            for (int n=0;n<4096;n++) { Console.Out.WriteLine(new string('o',256)); Console.Error.WriteLine(new string('e',256)); }
            return 0;
        }
        try {
            Type type = typeof(SetupClaudeProcess).GetNestedType("AuthProcess",BindingFlags.NonPublic);
            object child = Activator.CreateInstance(type,BindingFlags.Instance|BindingFlags.NonPublic,null,
                new object[] { Assembly.GetExecutingAssembly().Location,"--fixture-child",CancellationToken.None },null);
            using ((IDisposable)child) {
                var process = (Process)type.GetField("Process",BindingFlags.Instance|BindingFlags.NonPublic).GetValue(child);
                Check(process.Id > 0); // Assert the real process dispatch was reached before any negative outcome.
                Check(process.StartInfo.CreateNoWindow && process.StartInfo.WindowStyle == ProcessWindowStyle.Hidden);
                Check(!process.StartInfo.UseShellExecute && process.StartInfo.RedirectStandardInput &&
                    process.StartInfo.RedirectStandardOutput && process.StartInfo.RedirectStandardError);
                Check(process.WaitForExit(15000) && process.ExitCode == 0);
                var output = (Task)type.GetField("output",BindingFlags.Instance|BindingFlags.NonPublic).GetValue(child);
                var error = (Task)type.GetField("error",BindingFlags.Instance|BindingFlags.NonPublic).GetValue(child);
                Check(Task.WaitAll(new[] { output,error },5000) && !output.IsFaulted && !error.IsFaulted);
            }
            Console.WriteLine("PASS " + checks + "/" + checks + " real hidden process / stream checks"); return 0;
        } catch (Exception error) { Console.WriteLine("FAIL " + error.GetBaseException().Message); return 1; }
    }
}
'@
$fixture=Join-Path $Output 'hidden-process.cs'
$exe=Join-Path $Output 'hidden-process.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$sources=@('SetupClaudeProcess.cs','ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixture @sources
if ($LASTEXITCODE -ne 0) { throw 'HIDDEN_PROCESS_COMPILE' }
& $exe
if ($LASTEXITCODE -ne 0) { throw 'HIDDEN_PROCESS_FAILED' }
