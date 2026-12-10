# Windows PowerShell 5.1. Offline fault injection through the production stop and native UI paths.
[CmdletBinding()]
param([string]$Root = '', [Parameter(Mandatory=$true)][string]$Output)

Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.ToString() -notlike '5.1.*') { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
if (!$Root) { $Root=Split-Path $PSScriptRoot -Parent }
$source=Join-Path $Root 'source/setup-exe'
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Path $Output
$env:BRAIN_SETUP_SESSION=$Output
$env:LOCALAPPDATA=Join-Path $Output 'Local'
$env:BRAIN_SETUP_EXE=Join-Path $Output 'FinancialBrainSetup.exe'
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA
$code=@'
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

public static class StopCauseTest
{
    public static string[] EngineArguments(string path, string policy) { return EngineSession.ScriptArguments(path, policy); }
    public static string EarlyFolderDenial(string local, string exe)
    {
        var stop = SetupStorage.Check("launcher", Path.Combine(local, "temp"), local, exe, folder => long.MaxValue,
            folder => { if (folder == Path.Combine(local, "FinancialBrainSetup")) throw new UnauthorizedAccessException(); },
            folder => "volume");
        return stop.WireDiagnostic;
    }
    public static string Defender(string step, string local, string exe, string path, string writer, int id)
    {
        string xml = "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><EventID>" + id +
            "</EventID></System><EventData><Data Name='Path'>" + SecurityElement.Escape(path) +
            "</Data><Data Name='Process Name'>" + SecurityElement.Escape(writer) + "</Data></EventData></Event>";
        var stop = SetupStorage.MatchDefenderBlock(step, Path.Combine(local, "FinancialBrainSetup"), exe,
            EngineSession.SystemPowerShell, xml);
        return stop == null ? null : stop.WireDiagnostic;
    }
    public static void CheckScreen(string diagnostic, string reason, string code, string headline, string body,
        string copyText, string additionalBody = "")
    {
        var tail = new EngineOutputTail();
        var text = (diagnostic.TrimEnd() + "\n").ToCharArray();
        tail.Append(text, text.Length);
        tail.Complete(1);
        Check(tail.Stop, reason, code, headline, body, copyText, additionalBody);
    }
    private static void Check(SetupStop stop, string reason, string code, string headline, string body,
        string copyText, string additionalBody)
    {
        if (stop == null || stop.Step + "/" + stop.Check != code) throw new Exception("Stop code was not " + code);
        using (var window = new Form()) {
            var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(window, reason, null, "fixture", false, false,
                stop: stop, retry: () => {});
            if (panel.Headline.Text != headline || !panel.Instruction.Text.Contains(body) ||
                !panel.Instruction.Text.Contains(additionalBody) || panel.Primary.Text != "Try again" ||
                !panel.RetryAvailable || (copyText != "" &&
                (panel.CopyItRequest.Text != "Copy request for IT" || panel.ItRequest.Text.IndexOf(copyText, StringComparison.OrdinalIgnoreCase) < 0)))
                throw new Exception("Wrong recovery copy for " + code + ": " + panel.Headline.Text + " / " + panel.Instruction.Text);
        }
    }
    public static void CheckPort(int pid)
    {
        string owner;
        using (var process = Process.GetProcessById(pid)) owner = process.ProcessName + " (PID " + pid + ")";
        // Hold the socket at the actual authorized browser-open boundary. The
        // operation must stop before the provider window can hand off to Wrangler.
        var window = new BrowserFixture();
        var surface = new ProviderSurface(window, () => DateTimeOffset.UtcNow);
        string id = new string('a', 32), binding = new string('b', 64);
        var request = new ProviderOperation(ControlJson.Obj("v", 2, "type", "operation-open", "run", id,
            "lease", id, "seq", 1, "request", id, "operation", id, "binding", binding,
            "provider", "cloudflare", "mode", "browser"));
        surface.Register(new ProviderCapability(id, "cloudflare", binding, "browser", new Uri("https://dash.cloudflare.com/"),
            null, DateTimeOffset.UtcNow.AddSeconds(5),
            (operation, token) => Task.FromResult(new VerifiedOperationResult(request, "verified", "none"))));
        SetupStop stop = null;
        surface.CloudflareCallbackReady = () => { stop = CloudflareCallback.Check(); return stop == null; };
        var verification = surface.OpenAsync(request);
        if (!surface.Authorize(id)) throw new Exception("Cloudflare authorization fixture was not reached");
        try { surface.StartAsync(request).GetAwaiter().GetResult(); }
        catch (InvalidOperationException error) { if (error.Message != "CLOUDFLARE_CALLBACK_UNAVAILABLE") throw; }
        if (!verification.Wait(5000) || verification.Result.Result != "failed" || window.BrowserOpened)
            throw new Exception("Port denial did not stop browser handoff");
        Check(stop, "control-lost", "create/cloudflare-port-in-use", "Port 8976 is already in use",
            "Cloudflare sign-in needs this port", "", owner);
    }
    private sealed class BrowserFixture : IProviderWindow {
        internal bool BrowserOpened;
        public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken token) {
            BrowserOpened = true;
            return Task.FromResult(0);
        }
        public void Finish(bool verified) {}
    }

    public static bool PortAvailable() { return CloudflareCallback.Check() == null; }

    public sealed class Proxy : IDisposable
    {
        private readonly TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
        private readonly Thread thread;
        public readonly int Port;
        public int Connects;
        public Proxy() {
            listener.Start();
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            thread = new Thread(Run) { IsBackground = true };
            thread.Start();
        }
        private void Run() {
            try {
                for (int count = 0; count < 2; count++) using (var client = listener.AcceptTcpClient()) {
                    client.ReceiveTimeout = 4000;
                    using (var stream = client.GetStream()) {
                        var header = new StringBuilder();
                        while (header.Length < 8192 && !header.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal)) {
                            int next = stream.ReadByte();
                            if (next < 0) break;
                            header.Append((char)next);
                        }
                        if (header.ToString().StartsWith("CONNECT ", StringComparison.Ordinal) &&
                            header.ToString().IndexOf("Proxy-Authorization:", StringComparison.OrdinalIgnoreCase) < 0)
                            Interlocked.Increment(ref Connects);
                        byte[] response = Encoding.ASCII.GetBytes("HTTP/1.1 407 Proxy Authentication Required\r\n" +
                            "Proxy-Authenticate: Negotiate\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        stream.Write(response, 0, response.Length);
                    }
                }
            } catch (SocketException) { } catch (IOException) { }
        }
        public void Dispose() { listener.Stop(); if (!thread.Join(5000)) throw new Exception("PROXY_FIXTURE_TIMEOUT"); }
    }
}
'@
$harness=Join-Path $Output 'StopCauseTest.cs'
$dll=Join-Path $Output 'StopCauseTest.dll'
[IO.File]::WriteAllText($harness,$code)
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$files=@('SetupHelp.cs','NativeRecovery.cs','ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs') |
    ForEach-Object { Join-Path $source $_ }
& $csc /nologo /nowarn:0649 /target:library /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll ("/out:"+$dll) $harness @files
if ($LASTEXITCODE -ne 0) { throw 'STOP_CAUSE_COMPILE_FAILED' }
$null=[Reflection.Assembly]::LoadFrom($dll)
$script:Passed=0
function Pass([string]$Name) { $script:Passed++; Write-Output ('PASS '+$Name) }
function Check([bool]$Value,[string]$Name) { if (!$Value) { throw $Name }; Pass $Name }

$folder=Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup'
$writer=Join-Path $PSHOME 'powershell.exe'
$case=[StopCauseTest]::EarlyFolderDenial($env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE)
[StopCauseTest]::CheckScreen($case,'sdk-load-failed','launcher/folder-blocked',
    'Windows denied Setup access to its working folder','Controlled Folder Access',$env:BRAIN_SETUP_EXE,$folder)
Pass 'cfaearly write denial shows the Setup folder and IT request'
$case=[StopCauseTest]::Defender('launcher',$env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE,$folder,$env:BRAIN_SETUP_EXE,1123)
[StopCauseTest]::CheckScreen($case,'proxy-settings','launcher/folder-blocked',
    'Controlled Folder Access blocked Setup','event 1123',$env:BRAIN_SETUP_EXE,$folder)
Pass 'cfaearly event 1123 overrides a stale proxy reason'
$case=[StopCauseTest]::Defender('prepare',$env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE,(Join-Path $folder 'attempt-test\file'),$writer,1123)
[StopCauseTest]::CheckScreen($case,'control-lost','prepare/folder-blocked',
    'Controlled Folder Access blocked Setup','event 1123',$writer,$folder)
Pass 'cfalate event 1123 identifies the blocked child and folder'
Check ($null -eq [StopCauseTest]::Defender('prepare',$env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE,($folder+'Other\file'),$writer,1123) -and
    $null -eq [StopCauseTest]::Defender('prepare',$env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE,$folder,$writer,1124) -and
    $null -eq [StopCauseTest]::Defender('prepare',$env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE,$folder,$env:BRAIN_SETUP_EXE+'other.exe',1123)) 'neighbor folder, audit event and unrelated writer do not match'

# The policy only applies to the fixture child. Run the exact launcher command adapter
# with an unsigned file and an apostrophe in its path.
$fixture=Join-Path $Output "unsigned's script.ps1"
[IO.File]::WriteAllText($fixture,"[Console]::WriteLine('fixture reached')"+[Environment]::NewLine+'exit 0')
function Invoke-PolicyFixture([string]$Policy) {
    $info=[Diagnostics.ProcessStartInfo]::new($writer,([StopCauseTest]::EngineArguments($fixture,$Policy) -join ' '))
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.RedirectStandardOutput=$true
    $info.RedirectStandardError=$true
    $child=[Diagnostics.Process]::Start($info)
    try {
        if (!$child.WaitForExit(15000)) { $child.Kill(); throw 'POLICY_FIXTURE_TIMEOUT' }
        return @{ Exit=$child.ExitCode; Text=$child.StandardOutput.ReadToEnd().Trim(); Error=$child.StandardError.ReadToEnd() }
    } finally { $child.Dispose() }
}
$result=Invoke-PolicyFixture 'AllSigned'
if ($result.Exit -ne 1 -or $result.Text -match 'fixture reached') { throw 'UNSIGNED_SCRIPT_RAN' }
[StopCauseTest]::CheckScreen($result.Text,'engine-exited','launcher/powershell-policy',
    'PowerShell execution policy blocked Setup','required Setup script',$writer)
Pass 'pshpolicy unsigned script refused by actual AllSigned policy'
$result=Invoke-PolicyFixture 'Bypass'
Check ($result.Exit -eq 0 -and $result.Text -ceq 'fixture reached') 'policy control reaches the same unsigned fixture'

# Deny changes to the _npx child only, the denied location recorded by BREAK20.
# Use npm's real config resolution without fetching packages.
. (Join-Path $source 'visual-bridge.ps1')
. (Join-Path $source 'engine-observer.ps1')
$cache=Join-Path $Output 'npm-cache'
$npx=Join-Path $cache '_npx'
$null=New-Item -ItemType Directory -Path $npx -Force
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$previous=Get-Acl -LiteralPath $npx
$denied=Get-Acl -LiteralPath $npx
$denied.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'CreateFiles, CreateDirectories','Deny'))
$env:npm_config_cache=$cache
$script:Captured=[Collections.Generic.List[string]]::new()
function Write-Host { param($Object) $script:Captured.Add([string]$Object) }
try {
    Set-Acl -LiteralPath $npx -AclObject $denied
    $caught=''
    try { Assert-VisualNpmCache } catch { $caught=$_.Exception.Message }
    if ($caught -cne 'VISUAL_STORAGE_STOP' -or $script:Captured.Count -ne 1) { throw 'NPM_CACHE_STOP_MISSING' }
    [StopCauseTest]::CheckScreen($script:Captured[0],'control-lost','tools/npm-cache-blocked',
        'Windows blocked the npm cache','prepare Wrangler',$npx,$npx)
    Pass 'npmcache real _npx ACL denial shows the npm path and request for IT'
} finally { Set-Acl -LiteralPath $npx -AclObject $previous }
$script:Captured.Clear()
Assert-VisualNpmCache
Check ($script:Captured.Count -eq 0) 'npmcache retry after ACL restore'

foreach ($address in @([Net.IPAddress]::Loopback,[Net.IPAddress]::IPv6Loopback)) {
    $listener=[Net.Sockets.TcpListener]::new($address,8976)
    try {
        $listener.ExclusiveAddressUse=$true
        $listener.Start()
        [StopCauseTest]::CheckPort($PID)
        Pass ('loopback '+$address.AddressFamily+' names port 8976, listener and Try again')
    } finally { $listener.Stop() }
}
Check ([StopCauseTest]::PortAvailable()) 'loopback retry after releasing both listeners'

$env:BRAIN_SETUP_PROXY=$null
Copy-Item (Join-Path $source 'engine-hooks.json') (Join-Path $Output 'engine-hooks.json')
. (Get-VisualEngineScript (Join-Path $source 'engine/setup.ps1')) -FunctionsOnly
$script:VisualDiagnosticStage='prepare'
function Import-VisualClaudeProcess { } # The compiled production types are already loaded.
$script:Captured.Clear()
$null=New-Item -ItemType Directory -Path $folder -Force
$previous=Get-Acl -LiteralPath $folder
$denied=Get-Acl -LiteralPath $folder
$denied.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'CreateDirectories','Deny'))
try {
    Set-Acl -LiteralPath $folder -AclObject $denied
    $caught=''
    try { $null=Get-WorkFolder } catch { $caught=$_.Exception.Message }
    if ($caught -cne 'VISUAL_STORAGE_STOP' -or $script:Captured.Count -ne 1) { throw 'SETUP_FOLDER_STOP_MISSING' }
    [StopCauseTest]::CheckScreen($script:Captured[0],'control-lost','prepare/folder-blocked',
        'Windows denied Setup access to its working folder','Controlled Folder Access',$env:BRAIN_SETUP_EXE,$folder)
    Pass 'cfalate access denied at the real attempt directory write reaches the named stop'
} finally { Set-Acl -LiteralPath $folder -AclObject $previous }
$proxy=[StopCauseTest+Proxy]::new()
try {
    $env:BRAIN_SETUP_PROXY='v1'; $env:HTTP_PROXY='http://127.0.0.1:'+$proxy.Port; $env:HTTPS_PROXY=$env:HTTP_PROXY
    $env:NO_PROXY='localhost,127.0.0.1,[::1]'
    Initialize-SetupProxy
    $script:Captured.Clear()
    try { Save-Https 'https://nodejs.org/fixture' (Join-Path $Output 'must-not-exist') @('nodejs.org') }
    catch { Write-VisualEngineFailure $_ }
    $direct=$script:Captured[0]
    [StopCauseTest]::CheckScreen($direct,'control-lost','prepare/proxy-auth',
        'Your proxy asks for sign-in','HTTP 407','Node, npm and Claude','NTLM/Kerberos')
    Pass 'proxy407 real CONNECT response in the prepare downloader'
    $script:Captured.Clear()
    try { throw 'CLAUDE_INSTALL' } catch { Write-VisualEngineFailure $_ }
    [StopCauseTest]::CheckScreen($script:Captured[0],'claude-sign-in-failed','prepare/proxy-auth',
        'Your proxy asks for sign-in','HTTP 407','Node, npm and Claude','NTLM/Kerberos')
    Check ($script:Captured[0] -ceq $direct -and $proxy.Connects -eq 2) 'proxy407 generic Claude runtime failure rechecks route and gives the same screen'
} finally { $proxy.Dispose() }
$script:Captured.Clear()
$env:BRAIN_SETUP_PROXY='direct'
try { throw 'CLAUDE_INSTALL' } catch { Write-VisualEngineFailure $_ }
[StopCauseTest]::CheckScreen($script:Captured[0],'control-lost','prepare/claude-runtime',
    "Something didn't go as planned",'Setup paused','','')
Pass 'unrelated Claude failure retains its own stop code'
Write-Output ('SUMMARY '+$script:Passed+'/'+$script:Passed+' passed')
