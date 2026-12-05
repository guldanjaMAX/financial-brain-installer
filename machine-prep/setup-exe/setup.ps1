# Windows PowerShell 5.1. Only prerequisite preparation and verified kit handoff.
[CmdletBinding()]
param([switch]$FunctionsOnly,[switch]$PrepareClaudeOnly)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$script:NodeVersion = '24.22.3'
$script:NodeUrl = 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-x64.msi'
$script:NodeSha256 = '4a1ab5bdec5434bae58efae6c3e5077a011f6f1e76d2b47b7b10af043f7db545'
# Offline source proves this version's ZIP only. MAIN must verify the MSI row at:
# https://nodejs.org/dist/v24.22.3/SHASUMS256.txt and confirm current v24 LTS.
$script:ClaudeUrl = 'https://claude.ai/install.ps1'
$script:BundleUrl = 'https://financialbrain.ai/download/financial-brain-0.4.36-e2596377645ff17d.zip'
$script:BundleSha256 = 'e2596377645ff17d14d7159b2954371ea1a297f93396504c2b306131fb86a2a5'
$script:BundleBytes = 8641295
$script:BundleIsFixture = $false
$script:RuntimePackageFilename = 'brain-installer-0.4.36.tgz'
$script:RuntimePackageSha256 = '47415a02f696bc33f6abf934f539471abdfbe600ccf0ff3b1c74a464b475ca69'
$script:RuntimePackageBytes = 8603023
$script:RuntimeBuildTag = 'integ2-1203'
$script:BundleFiles = @('1-Start-here.cmd','2-Create-my-Brain.cmd','3-Connect-Google.cmd','4-Connect-Claude.cmd','SHA256SUMS','START-HERE.txt','What each file does.txt','brain-installer-0.4.36-runtime-identity.json','brain-installer-0.4.36.tgz','company-google.mjs','pre-session-check.mjs','start.ps1','steps.ps1','google-desktop-client.json')
$script:Stage = 'computer-check'
$script:Next = 'Keep this window open and ask your installer to review this step before trying again.'
$script:NativeExit = $null
$script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
$script:Work = $null
$script:GitLocation = 'verified location'
# BEGIN shared Windows proxy support (see SetupHelp.cs; no secrets or user-level settings).
function Import-SetupProxy {
    if (-not ('BrainWindowsProxy' -as [type])) {
        Add-Type -TypeDefinition @'
// Process-only settings. Never persist or print a proxy address or use Windows credentials.
using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;

public sealed class BrainProxyPlan
{
    public string Http, Https, Bypass;
    public bool Configured { get { return Http != null || Https != null; } }
}

public static class BrainWindowsProxy
{
    private static bool initialized;
    private static IWebProxy prepared;
    private static readonly string[] ProbeAddresses = {
        "https://nodejs.org", "https://github.com", "https://release-assets.githubusercontent.com",
        "https://claude.ai", "https://financialbrain.ai", "https://registry.npmjs.org", "https://api.cloudflare.com"
    };
    [StructLayout(LayoutKind.Sequential)] private struct IeConfig {
        [MarshalAs(UnmanagedType.Bool)] public bool AutoDetect;
        public IntPtr AutoConfigUrl, Proxy, Bypass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct HttpConfig {
        public uint AccessType;
        public IntPtr Proxy, Bypass;
    }
    [DllImport("winhttp.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpGetIEProxyConfigForCurrentUser(out IeConfig config);
    [DllImport("winhttp.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpGetDefaultProxyConfiguration(out HttpConfig config);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr memory);
    private static string Text(IntPtr p) { return p == IntPtr.Zero ? null : Marshal.PtrToStringUni(p); }
    private static void Free(IntPtr p) { if (p != IntPtr.Zero) GlobalFree(p); }
    private static string Env(string name) { return Environment.GetEnvironmentVariable(name); }
    private static Exception Stop(string code) { return new InvalidOperationException(code); }

    // Public for offline fixture injection. No OS, network, credentials or environment mutation.
    public static BrainProxyPlan Plan(string http, string https, string bypass)
    {
        var plan = new BrainProxyPlan { Http = Address(http), Https = Address(https) };
        if (!plan.Configured) return plan;
        // Some clients fall back from HTTPS_PROXY to HTTP_PROXY. A one-scheme Windows
        // proxy cannot be exported faithfully, so ask IT instead of routing it wrongly.
        if (plan.Http == null || plan.Https == null) throw Stop("PROXY_CONFIGURATION");
        var tokens = new List<string> { "localhost", "127.0.0.1", "[::1]" };
        foreach (string raw in (bypass ?? "").Split(new[] { ';', ',' }, StringSplitOptions.RemoveEmptyEntries)) {
            string token = raw.Trim();
            IPAddress ip;
            if (token.IndexOf(':') != token.LastIndexOf(':') && !token.StartsWith("[", StringComparison.Ordinal) &&
                IPAddress.TryParse(token, out ip)) token = "[" + ip.ToString() + "]";
            if (token == "<local>" || token.IndexOf('/') >= 0 || token.IndexOf('\\') >= 0 ||
                token.IndexOf('@') >= 0 || token.IndexOf('<') >= 0 || token.IndexOf('>') >= 0)
                throw Stop("PROXY_CONFIGURATION");
            foreach (char c in token) if (c > 127 || !(Char.IsLetterOrDigit(c) || ".-_:*[]".IndexOf(c) >= 0)) throw Stop("PROXY_CONFIGURATION");
            if (token.Contains("*") && token != "*" && !(token.StartsWith("*.", StringComparison.Ordinal) && token.IndexOf('*', 1) < 0))
                throw Stop("PROXY_CONFIGURATION");
            if (!tokens.Contains(token)) tokens.Add(token);
        }
        plan.Bypass = String.Join(",", tokens.ToArray());
        if (plan.Bypass.Length > 16384) throw Stop("PROXY_CONFIGURATION");
        return plan;
    }
    private static string Address(string value)
    {
        if (String.IsNullOrEmpty(value)) return null;
        foreach (char c in value) if (Char.IsWhiteSpace(c) || Char.IsControl(c)) throw Stop("PROXY_CONFIGURATION");
        Uri uri;
        if (!Uri.TryCreate(value.Contains("://") ? value : "http://" + value, UriKind.Absolute, out uri) ||
            uri.Scheme != "http" || String.IsNullOrEmpty(uri.Host) || uri.AbsolutePath != "/" ||
            !String.IsNullOrEmpty(uri.Query) || !String.IsNullOrEmpty(uri.Fragment)) throw Stop("PROXY_CONFIGURATION");
        if (!String.IsNullOrEmpty(uri.UserInfo)) throw Stop("PROXY_AUTH_REQUIRED");
        return uri.GetLeftPart(UriPartial.Authority);
    }
    public static BrainProxyPlan WindowsPlan(string proxy, string bypass)
    {
        if (String.IsNullOrWhiteSpace(proxy)) return Plan(null, null, null);
        if (!proxy.Contains("=")) return Plan(proxy, proxy, bypass);
        string http = null, https = null;
        foreach (string entry in proxy.Split(';')) {
            string[] pair = entry.Trim().Split(new[] { '=' }, 2);
            if (pair.Length != 2) throw Stop("PROXY_CONFIGURATION");
            if (pair[0].Equals("http", StringComparison.OrdinalIgnoreCase)) http = pair[1];
            if (pair[0].Equals("https", StringComparison.OrdinalIgnoreCase)) https = pair[1];
        }
        if (http == null && https == null) throw Stop("PROXY_CONFIGURATION");
        return Plan(http, https, bypass);
    }
    // Selection is separate from the Win32 snapshot so offline tests exercise the real decision.
    public static BrainProxyPlan Select(string inetProxy, string inetBypass, string pacUrl, bool autoDetect,
        string winProxy, string winBypass, Func<Uri, Uri> resolveAutomatic)
    {
        if (!String.IsNullOrEmpty(pacUrl)) throw Stop("PROXY_AUTOMATIC");
        BrainProxyPlan manual = WindowsPlan(inetProxy, inetBypass);
        if (autoDetect) {
            IWebProxy expected = manual.Configured ? new RoutedProxy(manual) : null;
            foreach (string address in ProbeAddresses) {
                var target = new Uri(address);
                Uri route = resolveAutomatic(target) ?? target;
                Uri fallback = expected == null ? target : expected.GetProxy(target);
                if (route != fallback) throw Stop("PROXY_AUTOMATIC");
            }
        }
        return manual.Configured ? manual : WindowsPlan(winProxy, winBypass);
    }
    private static BrainProxyPlan Discover()
    {
        // Existing explicit environment settings take precedence, as npm/Wrangler expect.
        string http = Env("HTTP_PROXY"), https = Env("HTTPS_PROXY");
        if (!String.IsNullOrEmpty(http) || !String.IsNullOrEmpty(https))
            return Plan(String.IsNullOrEmpty(http) ? https : http, String.IsNullOrEmpty(https) ? http : https, Env("NO_PROXY"));
        IeConfig ie = new IeConfig();
        HttpConfig win = new HttpConfig();
        try {
            // A fresh profile can have no WinINET key; still check machine WinHTTP.
            if (!WinHttpGetIEProxyConfigForCurrentUser(out ie) && Marshal.GetLastWin32Error() != 2)
                throw Stop("PROXY_CONFIGURATION");
            if (!WinHttpGetDefaultProxyConfiguration(out win)) throw Stop("PROXY_CONFIGURATION");
            // Resolve only if WPAD is enabled. Never request Windows credentials.
            IWebProxy automatic = ie.AutoDetect ? WebRequest.GetSystemWebProxy() : null;
            return Select(Text(ie.Proxy), Text(ie.Bypass), Text(ie.AutoConfigUrl), ie.AutoDetect,
                win.AccessType == 3 ? Text(win.Proxy) : null, Text(win.Bypass),
                target => automatic == null ? target : automatic.GetProxy(target));
        } finally {
            Free(ie.AutoConfigUrl); Free(ie.Proxy); Free(ie.Bypass); Free(win.Proxy); Free(win.Bypass);
        }
    }
    public static void Initialize()
    {
        if (initialized) return;
        try {
            BrainProxyPlan plan;
            if (Env("BRAIN_SETUP_PROXY") == "direct") { initialized = true; return; }
            if (Env("BRAIN_SETUP_PROXY") == "v1") plan = Plan(Env("HTTP_PROXY"), Env("HTTPS_PROXY"), Env("NO_PROXY"));
            else plan = Discover();
            if (plan.Configured) {
                Environment.SetEnvironmentVariable("HTTP_PROXY", plan.Http);
                Environment.SetEnvironmentVariable("HTTPS_PROXY", plan.Https);
                Environment.SetEnvironmentVariable("NO_PROXY", plan.Bypass);
                Environment.SetEnvironmentVariable("npm_config_proxy", plan.Http);
                Environment.SetEnvironmentVariable("npm_config_https_proxy", plan.Https);
                Environment.SetEnvironmentVariable("npm_config_noproxy", plan.Bypass);
                Environment.SetEnvironmentVariable("NODE_USE_ENV_PROXY", "1");
                Environment.SetEnvironmentVariable("BRAIN_SETUP_PROXY", "v1");
                prepared = new RoutedProxy(plan);
                WebRequest.DefaultWebProxy = prepared;
            } else Environment.SetEnvironmentVariable("BRAIN_SETUP_PROXY", "direct");
            initialized = true;
        } catch (Exception error) { throw Stop(Code(error)); }
    }
    public static void Apply(HttpWebRequest request)
    {
        Initialize();
        if (prepared != null) request.Proxy = prepared;
    }
    public static bool IsProxyAuth(Exception error)
    {
        for (Exception cause = error; cause != null; cause = cause.InnerException) {
            var web = cause as WebException;
            var response = web == null ? null : web.Response as HttpWebResponse;
            if (response != null && (int)response.StatusCode == 407) return true;
        }
        return false;
    }
    public static string Code(Exception error)
    {
        for (Exception cause = error; cause != null; cause = cause.InnerException)
            if (cause.Message == "PROXY_AUTOMATIC" || cause.Message == "PROXY_CONFIGURATION" || cause.Message == "PROXY_AUTH_REQUIRED")
                return cause.Message;
        return IsProxyAuth(error) ? "PROXY_AUTH_REQUIRED" : "PROXY_CONFIGURATION";
    }
    private sealed class RoutedProxy : IWebProxy
    {
        private readonly BrainProxyPlan plan;
        internal RoutedProxy(BrainProxyPlan value) { plan = value; }
        public ICredentials Credentials { get; set; }
        public Uri GetProxy(Uri destination) {
            if (IsBypassed(destination)) return destination;
            return new Uri(destination.Scheme == "https" ? plan.Https : plan.Http);
        }
        public bool IsBypassed(Uri destination) {
            string host = destination.Host.Trim('[', ']').ToLowerInvariant();
            foreach (string entry in plan.Bypass.Split(',')) {
                string token = entry.ToLowerInvariant(), name = token;
                if (token == "*") return true;
                int colon = token.LastIndexOf(':');
                if (token.StartsWith("[", StringComparison.Ordinal)) {
                    int close = token.IndexOf(']');
                    if (close < 0) continue;
                    name = token.Substring(1, close - 1);
                    if (close + 1 < token.Length) {
                        int port;
                        if (token[close + 1] != ':' || !Int32.TryParse(token.Substring(close + 2), out port) || port != destination.Port) continue;
                    }
                } else if (colon > 0 && token.IndexOf(':') == colon) {
                    int port;
                    if (!Int32.TryParse(token.Substring(colon + 1), out port) || port != destination.Port) continue;
                    name = token.Substring(0, colon);
                }
                name = name.Trim('[', ']');
                if (name.StartsWith("*.", StringComparison.Ordinal)) name = name.Substring(1);
                if (name.StartsWith(".", StringComparison.Ordinal)) {
                    if (host.EndsWith(name, StringComparison.Ordinal)) return true;
                } else if (host == name) return true;
            }
            return false;
        }
    }
}
'@
    }
}
function Stop-SetupProxy([string]$Code) {
    $script:ClientStopMessage='Your office network needs an IT check before Setup can continue.'
    $script:Next=switch ($Code) {
        'PROXY_AUTH_REQUIRED' { 'Ask IT for an approved proxy route that does not require Windows integrated sign-in (NTLM/Kerberos) for Node, npm and Claude. Do not share a password with Setup. Reopen Setup after IT changes the route.' }
        'PROXY_AUTOMATIC' { 'Ask IT for explicit HTTP and HTTPS proxy addresses and an explicit bypass list for this PC. Setup cannot export PAC or WPAD routing to Node safely. Reopen Setup after IT changes the Windows proxy settings.' }
        'PROXY_NODE_RUNTIME' { 'Ask IT to install the reviewed Node 24 runtime with --use-env-proxy support, then reopen Setup.' }
        default { 'Ask IT to check the Windows proxy address and bypass list. Setup supports HTTP forward proxies for both HTTP and HTTPS, with explicit host bypasses. It cannot export <local>, CIDR or other wildcard rules safely. Reopen Setup after IT reviews the settings.' }
    }
    $script:FailureNext=$script:Next
    throw $Code
}
function Initialize-SetupProxy {
    Import-SetupProxy
    try { [BrainWindowsProxy]::Initialize() } catch { Stop-SetupProxy ([BrainWindowsProxy]::Code($_.Exception)) }
}
function Assert-SetupProxyNode([string]$Node) {
    if ($env:BRAIN_SETUP_PROXY -cne 'v1') { return }
    $supported=@(& $Node -p "process.allowedNodeEnvironmentFlags.has('--use-env-proxy')" 2>$null)
    if ($LASTEXITCODE -ne 0 -or $supported.Count -ne 1 -or $supported[0] -cne 'true') { Stop-SetupProxy 'PROXY_NODE_RUNTIME' }
}
# END shared Windows proxy support.
function Write-Step([int]$Number,[string]$Stage,[string]$Line,[string]$Next) {
    $script:Stage=$Stage; $script:Next=$Next
    Write-Host $Line
}
function Assert-Pin([string]$Url,[string]$Hash,[string[]]$Hosts) {
    if ($Url -match 'PIN_ME_' -or $Hash -cnotmatch '^[0-9a-f]{64}$') { throw 'PIN_REQUIRED' }
    $uri=[Uri]$Url
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -cne 'https' -or $Hosts -cnotcontains $uri.Host -or $uri.UserInfo -or $uri.Port -ne 443) { throw 'PIN_HOST' }
}
function Assert-SetupPins {
    if ($script:BundleIsFixture) { throw 'BUNDLE_FIXTURE_NOT_RELEASE' }
    Assert-Pin $script:NodeUrl $script:NodeSha256 @('nodejs.org')
    Assert-Pin $script:BundleUrl $script:BundleSha256 @('financialbrain.ai')
    if ($script:NodeVersion -cnotmatch '^24\.\d+\.\d+$' -or $script:NodeUrl -cne ('https://nodejs.org/dist/v'+$script:NodeVersion+'/node-v'+$script:NodeVersion+'-x64.msi')) { throw 'NODE_PIN_VERSION' }
}
function Assert-PlainPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path -match '[";\r\n]') { throw 'LOCAL_PATH_REQUIRED' }
    $cursor=[IO.Path]::GetFullPath($Path)
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            if ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'REPARSE_PATH' }
        }
        $parent=Split-Path -Path $cursor -Parent
        if ($parent -eq $cursor) { break }; $cursor=$parent
    }
}
function Assert-Platform {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -cne 'AMD64') { throw 'WINDOWS_X64_REQUIRED' }
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    try { $principal=New-Object Security.Principal.WindowsPrincipal($identity); if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'STANDARD_USER_REQUIRED' } } finally { $identity.Dispose() }
    Assert-PlainPath $env:LOCALAPPDATA; Assert-PlainPath $env:USERPROFILE
}
function Refresh-Path {
    $parts=@([Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User'),$env:Path,(Join-Path $env:USERPROFILE '.local\bin'),(Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd'),(Join-Path $env:ProgramFiles 'Git\cmd'))
    $env:Path=($parts | Where-Object { $_ }) -join ';'
}
function Get-NodeState {
    $command=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { return @{Present=$false; Ready=$false; Major=0; Arch=''} }
    $value=@(& $command.Source -p 'JSON.stringify({major:Number(process.versions.node.split(String.fromCharCode(46))[0]),arch:process.arch})' 2>$null)
    if ($LASTEXITCODE -ne 0 -or $value.Count -ne 1) { throw 'NODE_UNREADABLE' }
    $facts=$value[0] | ConvertFrom-Json
    return @{Present=$true;Ready=([int]$facts.major -ge 22 -and $facts.arch -ceq 'x64');Major=[int]$facts.major;Arch=[string]$facts.arch}
}
function Get-GitCandidates {
    @(@{Path=(Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe'); Location='per-user folder'},
      @{Path=(Join-Path $env:ProgramFiles 'Git\cmd\git.exe'); Location='Program Files'})
    $command=Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { @{Path=$command.Source; Location='Windows PATH'} }
}
function Get-GitProbeProcessSnapshot([ref]$Started) {
    # Tool Help provides parent PIDs even when the local WMI provider is unavailable.
    if (-not ('GitProbeProcessSnapshot' -as [type])) {
        Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class GitProbeProcessSnapshot {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct Entry {
        public uint Size, Usage, ProcessId;
        public UIntPtr HeapId;
        public uint ModuleId, Threads, ParentProcessId;
        public int BasePriority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string Image;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(SafeFileHandle snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(SafeFileHandle snapshot, ref Entry entry);

    public static List<Entry> Read() {
        const uint ProcessSnapshot = 2;
        const int NoMoreFiles = 18;
        var entries = new List<Entry>();
        using (var snapshot = CreateToolhelp32Snapshot(ProcessSnapshot, 0)) {
            if (snapshot.IsInvalid) throw new Win32Exception();
            var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (!Process32First(snapshot, ref entry)) throw new Win32Exception();
            do { entries.Add(entry); } while (Process32Next(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != NoMoreFiles) throw new Win32Exception();
        }
        return entries;
    }
}
'@
    }
    $Started.Value=[DateTime]::UtcNow
    [GitProbeProcessSnapshot]::Read()
}
function Add-GitProbeDescendants($Tree,$Seen,$Rows,[DateTime]$SnapshotStarted,$Clock,[int]$BudgetMs,[switch]$Cim) {
    if (-not $Rows) { return }
    $byParent=$Rows | Group-Object -Property ParentProcessId -AsHashTable -AsString
    # Appending descendants after their parents permits one reverse-order cleanup.
    for ($i=0; $i -lt $Tree.Count -and $Clock.ElapsedMilliseconds -lt $BudgetMs; $i++) {
        $parent=$Tree[$i]
        $parentStarted=$parent.StartTime.ToUniversalTime()
        $children=$byParent[[string]$parent.Id]
        if (-not $children) { continue }
        foreach ($row in $children) {
            if ($Clock.ElapsedMilliseconds -ge $BudgetMs) { return }
            $childId=[int]$row.ProcessId
            if ($childId -le 0 -or $Seen.Contains($childId)) { continue }
            $child=$null
            try {
                $child=[Diagnostics.Process]::GetProcessById($childId)
                # Hold the actual process handle through Stop-Process so it cannot target a recycled PID.
                $null=$child.Handle
                $started=$child.StartTime.ToUniversalTime()
                # A stale parent PID cannot identify a child created before that parent.
                if ($child.HasExited -or $started -lt $parentStarted -or $started -gt $SnapshotStarted) { continue }
                if ($Cim -and ($null -eq $row.CreationDate -or
                    [Math]::Abs(($started - $row.CreationDate.ToUniversalTime()).Ticks) -ge 10)) { continue }
                $Tree.Add($child)
                $null=$Seen.Add($childId)
                $child=$null
            } catch { } finally {
                if ($child) { $child.Dispose() }
            }
        }
    }
}
function Stop-GitProbeTree($Process) {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $budgetMs=2400
    $tree=[Collections.Generic.List[Diagnostics.Process]]::new()
    $seen=[Collections.Generic.HashSet[int]]::new()
    $tree.Add($Process)
    $null=$seen.Add($Process.Id)
    $killer=$null
    $reason='taskkill-not-run'
    $stopped=$false
    $snapshotStarted=$null; $rows=@()
    try {
        # Keep identities before taskkill in case it stops an intermediate parent only.
        try {
            $rows=@(Get-GitProbeProcessSnapshot ([ref]$snapshotStarted))
            Add-GitProbeDescendants $tree $seen $rows $snapshotStarted $clock $budgetMs
        } catch { }
        try {
            $waitMs=[Math]::Min(750,$budgetMs - [int]$clock.ElapsedMilliseconds - 1000)
            if ($waitMs -gt 0 -and -not $Process.HasExited) {
                $kill=New-Object Diagnostics.ProcessStartInfo((Join-Path $env:SystemRoot 'System32\taskkill.exe'),('/T /F /PID '+$Process.Id))
                $kill.UseShellExecute=$false; $kill.CreateNoWindow=$true
                $kill.RedirectStandardOutput=$true; $kill.RedirectStandardError=$true
                $killer=[Diagnostics.Process]::Start($kill)
                $null=$killer.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
                $null=$killer.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
                $reason='taskkill-timeout'
                if ($killer.WaitForExit($waitMs)) {
                    $stopped=$killer.ExitCode -eq 0
                    $reason='taskkill-nonzero-exit'
                }
            }
        } catch {
            $reason='taskkill-unavailable'
        } finally {
            if ($killer) {
                try { if (-not $killer.HasExited) { $killer.Kill() } } catch { }
                $killer.Dispose()
            }
        }
        if ($stopped) { return }

        Write-Host ('Git probe cleanup fallback ('+$reason+').')
        try {
            if (-not $rows -and $clock.ElapsedMilliseconds -le ($budgetMs - 1000)) {
                $snapshotStarted=[DateTime]::UtcNow
                $rows=@(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate -OperationTimeoutSec 1 -ErrorAction Stop)
                Add-GitProbeDescendants $tree $seen $rows $snapshotStarted $clock $budgetMs -Cim
            }
        } catch {
            Write-Host 'Git probe cleanup could not query Win32_Process.'
        }
        if ($clock.ElapsedMilliseconds -lt $budgetMs) {
            # Refresh native ancestry for children started after the first snapshot.
            $rows=@(Get-GitProbeProcessSnapshot ([ref]$snapshotStarted))
            Add-GitProbeDescendants $tree $seen $rows $snapshotStarted $clock $budgetMs
        }
    } catch {
        Write-Host 'Git probe cleanup could not complete process discovery.'
    } finally {
        $incomplete=$false
        for ($i=$tree.Count-1; $i -ge 0; $i--) {
            $target=$tree[$i]
            try {
                if (-not $stopped -and -not $target.HasExited) {
                    Stop-Process -InputObject $target -Force -ErrorAction Stop
                }
            } catch { $incomplete=$true } finally {
                if ($i -gt 0) { $target.Dispose() }
            }
        }
        if ($incomplete) { Write-Host 'Git probe cleanup could not stop every verified process.' }
    }
}
function Invoke-GitVersion([string]$Path,[int]$TimeoutMs=10000) {
    # Optional Git: the deadline is absolute. No output pipes are redirected (the probe gets a
    # hidden console of its own), so a child that keeps output open cannot hold Setup. A
    # timeout stops the whole tree. Timeout, launch failure or nonzero exit = "no usable Git".
    $info=New-Object Diagnostics.ProcessStartInfo($Path,'--version')
    $info.UseShellExecute=$false; $info.CreateNoWindow=$true
    $process=[Diagnostics.Process]::Start($info)
    try {
        if (-not $process.WaitForExit($TimeoutMs)) { Stop-GitProbeTree $process; throw 'GIT_UNREADABLE' }
        if ($process.ExitCode -ne 0) { throw 'GIT_UNREADABLE' }
    } finally { $process.Dispose() }
}
function Test-Git {
    foreach ($candidate in @(Get-GitCandidates)) {
        if (-not (Test-Path -LiteralPath $candidate.Path -PathType Leaf)) { continue }
        Invoke-GitVersion $candidate.Path
        $script:GitLocation=$candidate.Location
        return $true
    }
    return $false
}
function Use-ExistingGit {
    # Git is optional. Keep any working installation available on PATH, and
    # continue through PowerShell when Git is missing, unreadable or blocked.
    try { if (-not (Test-Git)) { return } } catch { return }
    Write-Host ('Git found: '+$script:GitLocation+'.')
}
function Show-YesNo([string]$Text) {
    if ($env:BRAIN_SETUP_SESSION) { throw 'SETUP_UNMAPPED_PROMPT' }
    Add-Type -AssemblyName System.Windows.Forms
    $owner=New-Object System.Windows.Forms.Form
    $owner.TopMost=$true; $owner.StartPosition='CenterScreen'
    try {
        return ([System.Windows.Forms.MessageBox]::Show($owner,$Text,'Financial Brain',
            [System.Windows.Forms.MessageBoxButtons]::YesNo,
            [System.Windows.Forms.MessageBoxIcon]::Question,
            [System.Windows.Forms.MessageBoxDefaultButton]::Button2) -eq [System.Windows.Forms.DialogResult]::Yes)
    } finally { $owner.Dispose() }
}
function Test-SetupPublisher([string]$Path) {
    $signature=Get-AuthenticodeSignature -LiteralPath $Path
    return $signature.Status -eq 'Valid' -and $null -ne $signature.SignerCertificate
}
function Confirm-WindowsReady([string]$Tool,[string]$Installer) {
    if ($env:BRAIN_SETUP_SESSION) {
        $context=@{tool=$Tool;publisherVerified=(Test-SetupPublisher $Installer)}
        $approval=Confirm-SetupAction 'windows.ready' $context 1 (Get-SetupBinding $context)
        $ready=$context.publisherVerified -and $approval
    } else {
        Write-Host 'Client: Windows will ask for approval. Only you can click Yes; remote control cannot.'
        Write-Host 'Installer: give control back to your client now.'
        Write-Host 'Client: before any administrator sign-in, stop sharing and recording. You or your administrator signs in privately.'
        $ready=Show-YesNo 'Ready? Your client will now see a Windows prompt and click Yes.'
    }
    if (-not $ready) {
        $script:Next='Run Financial Brain Setup again from financialbrain.ai/install'
        throw 'WINDOWS_NOT_READY'
    }
}
function Find-Claude {
    $native=Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (Test-Path -LiteralPath $native -PathType Leaf) { return $native }
    if ($env:HOME) {
        $homeNative=Join-Path $env:HOME '.local\bin\claude.exe'
        if (Test-Path -LiteralPath $homeNative -PathType Leaf) { return $homeNative }
    }
    $found=Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }; return $null
}
function Add-ClaudeUserPath {
    # Claude's official installer leaves %USERPROFILE%\.local\bin off the user PATH, so a
    # later window or brain doctor could not find claude. Add only that missing folder,
    # keep every existing entry (.NET API, never setx), and never stop Setup over it.
    try {
        $bin=[IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.local\bin'))
        if (-not (Test-Path -LiteralPath (Join-Path $bin 'claude.exe') -PathType Leaf)) { return }
        $parts=@([string][Environment]::GetEnvironmentVariable('Path','User') -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if (@($parts | Where-Object { [string]::Equals($_.TrimEnd('\'),$bin.TrimEnd('\'),[StringComparison]::OrdinalIgnoreCase) }).Count -gt 0) { return }
        [Environment]::SetEnvironmentVariable('Path',(@($parts+$bin) -join ';'),'User')
    } catch { }
}
function Confirm-Private([string]$Action) {
    if ($env:BRAIN_SETUP_SESSION) { return }
    Write-Host 'Installer: give control back to your client now.'
    Write-Host 'Client: stop sharing and recording. Keep remote control off for this private step.'
    Write-Host $Action
}
# Official CLI reference checked 2026-11-28 (no page publication date supplied):
# https://code.claude.com/docs/en/cli-reference
# auth status: exit 0 signed in, 1 signed out. Never retain or replay status JSON.
function Invoke-ClaudeAuthStatus([string]$Claude) {
    $oldPreference=$ErrorActionPreference
    try {
        $ErrorActionPreference='Continue'
        $global:LASTEXITCODE=$null
        $null=& $Claude auth status 2>$null
        if ($null -eq $LASTEXITCODE) { throw 'CLAUDE_AUTH_STATUS_FAILED' }
        return [int]$LASTEXITCODE
    } finally { $ErrorActionPreference=$oldPreference }
}
function Ensure-ClaudeSignedIn([string]$Claude) {
    $script:Stage='claude-sign-in'
    $script:FailureNext='Installer only: run claude auth status in this console; if signed out, run claude auth login, then reopen Financial Brain Setup. Do not bypass the tools check.'
    $script:Next=$script:FailureNext
    $script:ClientStopMessage='Claude sign-in did not finish; keep this window open while your installer reviews the support note.'
    $status=Invoke-ClaudeAuthStatus $Claude
    if ($status -ne 0 -and $status -ne 1) { throw 'CLAUDE_AUTH_STATUS_FAILED' }
    if ($status -eq 1) {
        if ($env:BRAIN_SETUP_SESSION) {
            Invoke-VisualClaudeLogin $Claude
            if ((Invoke-ClaudeAuthStatus $Claude) -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
            return
        }
        Confirm-Private 'Sign in to Claude in the browser window that just opened, then come back here.'
        try {
            # Inherit console input/output; never capture sign-in URLs, codes or prompts.
            $process=Start-Process -FilePath $Claude -ArgumentList 'auth login' -NoNewWindow -Wait -PassThru
            $script:NativeExit=$process.ExitCode
            if ($process.ExitCode -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
        } catch { throw 'CLAUDE_SIGN_IN_STOPPED' }
        if ((Invoke-ClaudeAuthStatus $Claude) -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
    }
    $script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
}
function Save-Https([string]$Url,[string]$Destination,[string[]]$AllowedHosts) {
    Initialize-SetupProxy
    [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
    $current=[Uri]$Url
    for ($redirect=0; $redirect -le 5; $redirect++) {
        if ($current.Scheme -cne 'https' -or $AllowedHosts -cnotcontains $current.Host -or $current.UserInfo -or $current.Port -ne 443) { throw 'DOWNLOAD_HOST' }
        $request=[Net.HttpWebRequest]::Create($current)
        [BrainWindowsProxy]::Apply($request)
        $request.AllowAutoRedirect=$false; $request.Timeout=120000; $request.ReadWriteTimeout=120000
        try { $response=$request.GetResponse() } catch {
            if ([BrainWindowsProxy]::IsProxyAuth($_.Exception)) { Stop-SetupProxy 'PROXY_AUTH_REQUIRED' }
            throw
        }
        try {
            $status=[int]$response.StatusCode
            if ($status -in @(301,302,303,307,308)) { $current=New-Object Uri($current,$response.Headers['Location']); continue }
            if ($status -ne 200) { throw 'DOWNLOAD_STATUS' }
            $inputStream=$response.GetResponseStream()
            $outputStream=[IO.File]::Open($Destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose(); $inputStream.Dispose() }
            return
        } finally { $response.Close() }
    }
    throw 'DOWNLOAD_REDIRECTS'
}
function Get-VerifiedDownload([string]$Url,[string]$Destination,[string]$Hash,[long]$Bytes,[string[]]$Hosts) {
    Assert-Pin $Url $Hash $Hosts
    Save-Https $Url $Destination $Hosts
    if ($Bytes -gt 0 -and (Get-Item -LiteralPath $Destination).Length -ne $Bytes) { throw 'DOWNLOAD_SIZE' }
    if ((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Hash) { throw 'DOWNLOAD_HASH' }
}
function Get-WorkFolder {
    if (-not $script:Work) {
        $base=Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup'
        Assert-PlainPath $base
        $null=New-Item -ItemType Directory -Path $base -Force
        $script:Work=Join-Path $base ('attempt-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Directory -Path $script:Work
    }
    return $script:Work
}
function Install-Node {
    $msi=Join-Path (Get-WorkFolder) 'node.msi'
    Get-VerifiedDownload $script:NodeUrl $msi $script:NodeSha256 0 @('nodejs.org')
    Confirm-WindowsReady 'node' $msi
    $process=Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList ('/i "'+$msi+'" /passive /norestart') -Verb RunAs -Wait -PassThru
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -eq 3010 -or $process.ExitCode -eq 1641) { return $true }
    if ($process.ExitCode -ne 0) { throw 'NODE_INSTALL' }
    Refresh-Path; return $false
}
function Test-SetupProxyAuthentication([string]$Url) {
    # A vendor bootstrap can handle its own HTTP error and return only a generic
    # exit. Recheck the same approved route before calling it a Claude failure.
    try {
        $request=[Net.HttpWebRequest][Net.WebRequest]::Create($Url)
        [BrainWindowsProxy]::Apply($request)
        $request.Method='HEAD'
        $request.Timeout=4000
        $response=$request.GetResponse()
        $response.Dispose()
    } catch { return [BrainWindowsProxy]::IsProxyAuth($_.Exception) }
    return $false
}
function Invoke-ClaudeBootstrap {
    Import-SetupProxy
    $ErrorActionPreference='Stop'
    [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
    $Error.Clear()
    try {
        Initialize-SetupProxy
        Invoke-RestMethod $script:ClaudeUrl | Invoke-Expression
    } catch {
        $code=if ([BrainWindowsProxy]::IsProxyAuth($_.Exception) -or $_.Exception.Message -ceq 'PROXY_AUTH_REQUIRED') { 47 } else { 1 }
        exit $code
    } finally {
        # The bootstrap is isolated and can catch HTTP errors or exit on its own.
        foreach ($failure in $Error) {
            if ([BrainWindowsProxy]::IsProxyAuth($failure.Exception)) { exit 47 }
        }
    }
}
function Install-Claude {
    # Official native PowerShell bootstrap, isolated so its exit cannot skip our checks.
    # https://code.claude.com/docs/en/setup#install-claude-code (not fetched in this lane).
    $powershell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $proxyScript=$PSCommandPath.Replace("'","''")
    $command='& { . '''+$proxyScript+''' -FunctionsOnly; Invoke-ClaudeBootstrap }'
    $process=Start-Process -FilePath $powershell -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -Command "'+$command+'"') -NoNewWindow -Wait -PassThru
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -eq 47) { Stop-SetupProxy 'PROXY_AUTH_REQUIRED' }
    if ($process.ExitCode -ne 0) { throw 'CLAUDE_INSTALL' }; Refresh-Path
}
function Get-ClaudeInstallMutexName {
    # Same user, including another Windows session or the serial text launcher.
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    try { return ('Global\FinancialBrainSetup-Claude-'+$identity.User.Value) }
    finally { $identity.Dispose() }
}
function Ensure-ClaudeInstalled([switch]$Early) {
    $result=$env:BRAIN_SETUP_CLAUDE_PREPARE
    if ($Early -and -not $result) { throw 'CLAUDE_INSTALL' }
    if ($result) { Assert-PlainPath $result }
    $earlyVerified=$null
    $verified=$null
    if (-not $Early -and $result -and $env:BRAIN_SETUP_CLAUDE_JOIN) {
        # The helper can die and abandon its mutex while a bootstrap child lives.
        # Only the host can release this join after observing the whole job empty.
        $joined=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_CLAUDE_JOIN)
        try {
            while (-not $joined.WaitOne(250)) {
                if ($env:BRAIN_SETUP_SESSION) { Assert-SetupControlLive }
            }
            $verified=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_CLAUDE_JOIN+'-ready')
            $earlyVerified=$verified.WaitOne(0)
        } finally { $joined.Dispose() }
    }
    $mutex=New-Object Threading.Mutex($false,(Get-ClaudeInstallMutexName))
    $held=$false
    try {
        try { $held=$mutex.WaitOne() }
        catch [Threading.AbandonedMutexException] { $held=$true }
        # The lock is also the join: never use an executable while its installer runs.
        Refresh-Path
        $ready=$result -and (Test-Path -LiteralPath $result -PathType Leaf) -and
            ([IO.File]::ReadAllText($result) -ceq 'ready')
        if ($null -ne $earlyVerified) { $ready=$earlyVerified }
        # A failed early attempt may have left an executable behind. Run today's
        # full serial install in that case, rather than trusting the partial file.
        $force=-not $Early -and $result -and -not $ready
        if ($force -or -not (Find-Claude)) {
            Install-Claude; if (-not (Find-Claude)) { throw 'CLAUDE_NOT_READY' }
        }
        if ($result) { [IO.File]::WriteAllText($result,'ready') }
        if ($verified) { $null=$verified.Set() }
    } catch {
        if ($verified) { $null=$verified.Reset() }
        if ($result) { try { [IO.File]::WriteAllText($result,'serial') } catch { } }
        throw
    } finally {
        if ($held) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
        if ($verified) { $verified.Dispose() }
    }
}
function Assert-ClientTree([string]$Expected,[string]$Actual) {
    Assert-PlainPath $Actual
    $entries=@(Get-ChildItem -LiteralPath $Actual -Force)
    if ($entries.Count -ne $script:BundleFiles.Count) { throw 'EXISTING_KIT_CHANGED' }
    foreach ($file in $entries) {
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $script:BundleFiles -cnotcontains $file.Name) { throw 'EXISTING_KIT_CHANGED' }
        $other=Join-Path $Expected $file.Name
        if ($file.Length -ne (Get-Item -LiteralPath $other).Length -or (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $other -Algorithm SHA256).Hash) { throw 'EXISTING_KIT_CHANGED' }
    }
}
function Assert-SetupRuntimeArchive([string]$Folder) {
    $package=Join-Path $Folder $script:RuntimePackageFilename
    if (-not (Test-Path -LiteralPath $package -PathType Leaf)) { throw 'RUNTIME_PACKAGE_MISSING' }
    if ((Get-Item -LiteralPath $package).Length -ne $script:RuntimePackageBytes) { throw 'RUNTIME_PACKAGE_SIZE' }
    if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash.ToLowerInvariant() -cne $script:RuntimePackageSha256) { throw 'RUNTIME_PACKAGE_HASH' }
}
function Get-ClientBundle {
    $work=Get-WorkFolder
    $zip=Join-Path $work 'client.zip'
    Get-VerifiedDownload $script:BundleUrl $zip $script:BundleSha256 $script:BundleBytes @('financialbrain.ai')
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[IO.Compression.ZipFile]::OpenRead($zip)
    try {
        $seen=New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
        if ($archive.Entries.Count -ne $script:BundleFiles.Count) { throw 'ZIP_COUNT' }
        foreach ($entry in $archive.Entries) {
            if ($script:BundleFiles -cnotcontains $entry.FullName -or -not $seen.Add($entry.FullName)) { throw 'ZIP_PATH' }
        }
    } finally { $archive.Dispose() }
    $fresh=Join-Path $work 'verified-kit'
    [IO.Compression.ZipFile]::ExtractToDirectory($zip,$fresh)
    Assert-SetupRuntimeArchive $fresh
    $root=Join-Path $env:LOCALAPPDATA 'FinancialBrain'
    Assert-PlainPath $root
    $null=New-Item -ItemType Directory -Path $root -Force
    $kit=Join-Path $root ('kit-'+$script:BundleSha256)
    if (Test-Path -LiteralPath $kit) {
        try { Assert-ClientTree $fresh $kit }
        catch {
            if ($_.Exception.Message -cne 'EXISTING_KIT_CHANGED') { throw }
            # Only this exact digest folder is ours. Keep its old contents without
            # following or recursively deleting anything (including nested links).
            Assert-PlainPath $kit
            Move-Item -LiteralPath $kit -Destination (Join-Path $work 'previous-kit')
        }
    }
    if (-not (Test-Path -LiteralPath $kit)) {
        Copy-Item -LiteralPath $fresh -Destination $kit -Recurse
        Assert-ClientTree $fresh $kit
    }
    # Reverify against a freshly extracted pinned ZIP before changing zone marks.
    # Reverify the copied files too; never reuse an unverified partial kit.
    foreach ($name in $script:BundleFiles) { Unblock-File -LiteralPath (Join-Path $kit $name) }
    return $kit
}
function Open-NumberOne([string]$kit) {
    $launcher=Join-Path $kit 'start.ps1'
    if ($env:BRAIN_SETUP_SESSION) {
        $global:LASTEXITCODE=$null
        & (Get-VisualEngineScript $launcher) -SetupConsent
        if ($global:LASTEXITCODE -ne 0) { throw 'NUMBER_ONE_STOPPED' }
        return
    }
    $powershell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $command=Get-LocalKitLauncherCommand $launcher
    $process=Start-Process -FilePath $powershell -ArgumentList ('-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -EncodedCommand '+$command) -WorkingDirectory $kit -NoNewWindow -Wait -PassThru
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -ne 0) { throw 'NUMBER_ONE_STOPPED' }
}
function Get-LocalKitLauncherCommand([string]$Launcher) {
    Assert-PlainPath $Launcher
    # Same reviewed substitutions as engine-hooks.json. Never rewrite the verified kit.
    # JSON is UTF-8 source data, not evaluated PowerShell; ParseInput retains PSScriptRoot.
    $command=@'
$launcher='__KIT_START__'
$text=[IO.File]::ReadAllText($launcher).Replace("`r`n","`n")
$changes=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('W3siYW5jaG9yIjoiICAgICRmb2xkZXI9Sm9pbi1QYXRoIChbRW52aXJvbm1lbnRdOjpHZXRGb2xkZXJQYXRoKCdNeURvY3VtZW50cycpKSAnRmluYW5jaWFsIEJyYWluJ1xuICAgICRudWxsPUFzc2VydC1Mb2NhbFBhdGggJGZvbGRlciAtQWxsb3dDbG91ZERpcmVjdG9yaWVzXG4gICAgJG51bGw9W0lPLkRpcmVjdG9yeV06OkNyZWF0ZURpcmVjdG9yeSgkZm9sZGVyKSIsImNvZGUiOiIgICAgdHJ5IHtcbiAgICAgICAgJGZvbGRlcj1Kb2luLVBhdGggKFtFbnZpcm9ubWVudF06OkdldEZvbGRlclBhdGgoJ015RG9jdW1lbnRzJykpICdGaW5hbmNpYWwgQnJhaW4nXG4gICAgICAgICRudWxsPUFzc2VydC1Mb2NhbFBhdGggJGZvbGRlciAtQWxsb3dDbG91ZERpcmVjdG9yaWVzXG4gICAgICAgICRudWxsPVtJTy5EaXJlY3RvcnldOjpDcmVhdGVEaXJlY3RvcnkoJGZvbGRlcilcbiAgICB9IGNhdGNoIHtcbiAgICAgICAgIyBLZWVwIHRoZSBvd25lcidzIG51bWJlcmVkIGZpbGVzIHZpc2libGUgd2hlbiBEb2N1bWVudHMgcmVkaXJlY3RzIHRocm91Z2ggYSBsaW5rLlxuICAgICAgICAkZm9sZGVyPUpvaW4tUGF0aCAkZW52OlVTRVJQUk9GSUxFICdGaW5hbmNpYWwgQnJhaW4nXG4gICAgICAgICRudWxsPUFzc2VydC1Mb2NhbFBhdGggJGZvbGRlclxuICAgICAgICAkbnVsbD1bSU8uRGlyZWN0b3J5XTo6Q3JlYXRlRGlyZWN0b3J5KCRmb2xkZXIpXG4gICAgfSJ9LHsiYW5jaG9yIjoiZnVuY3Rpb24gVGVzdC1DbGllbnRGaWxlcyhbc3RyaW5nXSRGb2xkZXIsIFtzd2l0Y2hdJEFsbG93UnVuRmlsZXMpIHtcbiAgICAkbnVsbCA9IEFzc2VydC1Mb2NhbFBhdGggJEZvbGRlciIsImNvZGUiOiJmdW5jdGlvbiBUZXN0LUNsaWVudEZpbGVzKFtzdHJpbmddJEZvbGRlciwgW3N3aXRjaF0kQWxsb3dSdW5GaWxlcywgW3N3aXRjaF0kQWxsb3dDbG91ZERpcmVjdG9yaWVzKSB7XG4gICAgJG51bGwgPSBBc3NlcnQtTG9jYWxQYXRoICRGb2xkZXIgLUFsbG93Q2xvdWREaXJlY3RvcmllczokQWxsb3dDbG91ZERpcmVjdG9yaWVzIn0seyJhbmNob3IiOiIgICAgJG51bGwgPSBBc3NlcnQtTG9jYWxQYXRoICRjaGVja3N1bVBhdGgiLCJjb2RlIjoiICAgICRudWxsID0gQXNzZXJ0LUxvY2FsUGF0aCAkY2hlY2tzdW1QYXRoIC1BbGxvd0Nsb3VkRGlyZWN0b3JpZXM6JEFsbG93Q2xvdWREaXJlY3RvcmllcyJ9LHsiYW5jaG9yIjoiICAgICAgICAkbnVsbCA9IEFzc2VydC1Mb2NhbFBhdGggJGZpbGUiLCJjb2RlIjoiICAgICAgICAkbnVsbCA9IEFzc2VydC1Mb2NhbFBhdGggJGZpbGUgLUFsbG93Q2xvdWREaXJlY3RvcmllczokQWxsb3dDbG91ZERpcmVjdG9yaWVzIn0seyJhbmNob3IiOiIgICAgJG51bGw9QXNzZXJ0LUxvY2FsUGF0aCAkZGVzdGluYXRpb24iLCJjb2RlIjoiICAgICRudWxsPUFzc2VydC1Mb2NhbFBhdGggJGRlc3RpbmF0aW9uIC1BbGxvd0Nsb3VkRGlyZWN0b3JpZXMifSx7ImFuY2hvciI6IiAgICBUZXN0LUNsaWVudEZpbGVzICRkZXN0aW5hdGlvbiIsImNvZGUiOiIgICAgVGVzdC1DbGllbnRGaWxlcyAkZGVzdGluYXRpb24gLUFsbG93Q2xvdWREaXJlY3RvcmllcyJ9LHsiYW5jaG9yIjoiZnVuY3Rpb24gV3JpdGUtRm9sZGVyU2hvcnRjdXQge1xuICAgIFNhdmUtT3duZXJTZXR1cEZpbGVzXG4gICAgJHBhdGggPSBKb2luLVBhdGggKEdldC1TdGFydE1lbnVGb2xkZXIpICdGaW5hbmNpYWwgQnJhaW4gLSBmaWxlcy5sbmsnXG4gICAgJHNoZWxsID0gTmV3LU9iamVjdCAtQ29tT2JqZWN0IFdTY3JpcHQuU2hlbGxcbiAgICAkZXhpc3Rpbmc9JG51bGxcbiAgICBpZiAoVGVzdC1QYXRoIC1MaXRlcmFsUGF0aCAkcGF0aCkge1xuICAgICAgICAkb2xkPSRzaGVsbC5DcmVhdGVTaG9ydGN1dCgkcGF0aClcbiAgICAgICAgJGV4aXN0aW5nPUAoJG9sZC5UYXJnZXRQYXRoLCRvbGQuQXJndW1lbnRzLCRvbGQuV29ya2luZ0RpcmVjdG9yeSlcbiAgICB9XG4gICAgJHNob3J0Y3V0ID0gJHNoZWxsLkNyZWF0ZVNob3J0Y3V0KCRwYXRoKVxuICAgICRzaG9ydGN1dC5UYXJnZXRQYXRoID0gSm9pbi1QYXRoICRlbnY6U3lzdGVtUm9vdCAnZXhwbG9yZXIuZXhlJ1xuICAgICRzaG9ydGN1dC5Bcmd1bWVudHMgPSAnXCInICsgKEdldC1Pd25lckZpbGVzRm9sZGVyKSArICdcIidcbiAgICAkc2hvcnRjdXQuV29ya2luZ0RpcmVjdG9yeSA9ICRzY3JpcHQ6UnVuXG4gICAgJHNob3J0Y3V0LkRlc2NyaXB0aW9uID0gJ09wZW4geW91ciBudW1iZXJlZCBGaW5hbmNpYWwgQnJhaW4gc2V0dXAgZmlsZXMuJ1xuICAgIGlmICgkZXhpc3RpbmcpIHtcbiAgICAgICAgaWYgKCRleGlzdGluZ1swXSAtY25lICRzaG9ydGN1dC5UYXJnZXRQYXRoIC1vciAkZXhpc3RpbmdbMV0gLWNuZSAkc2hvcnRjdXQuQXJndW1lbnRzIC1vclxuICAgICAgICAgICAgJGV4aXN0aW5nWzJdIC1jbmUgJHNob3J0Y3V0LldvcmtpbmdEaXJlY3RvcnkpIHsgdGhyb3cgJ0ZPTERFUl9TSE9SVENVVF9FWElTVFMnIH1cbiAgICAgICAgcmV0dXJuXG4gICAgfVxuICAgICRzaG9ydGN1dC5TYXZlKClcbn0iLCJjb2RlIjoiZnVuY3Rpb24gV3JpdGUtRm9sZGVyU2hvcnRjdXQge1xuICAgIFNhdmUtT3duZXJTZXR1cEZpbGVzXG4gICAgJHBhdGggPSBKb2luLVBhdGggKEdldC1TdGFydE1lbnVGb2xkZXIpICdGaW5hbmNpYWwgQnJhaW4gLSBmaWxlcy5sbmsnXG4gICAgJHNoZWxsID0gTmV3LU9iamVjdCAtQ29tT2JqZWN0IFdTY3JpcHQuU2hlbGxcbiAgICAkZXhpc3Rpbmc9JG51bGxcbiAgICBpZiAoVGVzdC1QYXRoIC1MaXRlcmFsUGF0aCAkcGF0aCkge1xuICAgICAgICAkbnVsbD1Bc3NlcnQtTG9jYWxQYXRoICRwYXRoXG4gICAgICAgICRvbGQ9JHNoZWxsLkNyZWF0ZVNob3J0Y3V0KCRwYXRoKVxuICAgICAgICAkZXhpc3Rpbmc9QCgkb2xkLlRhcmdldFBhdGgsJG9sZC5Bcmd1bWVudHMsJG9sZC5Xb3JraW5nRGlyZWN0b3J5KVxuICAgIH1cbiAgICAkc2hvcnRjdXQgPSAkc2hlbGwuQ3JlYXRlU2hvcnRjdXQoJHBhdGgpXG4gICAgJG93bmVyRm9sZGVyPUdldC1Pd25lckZpbGVzRm9sZGVyXG4gICAgJHNob3J0Y3V0LlRhcmdldFBhdGggPSBKb2luLVBhdGggJGVudjpTeXN0ZW1Sb290ICdleHBsb3Jlci5leGUnXG4gICAgJHNob3J0Y3V0LkFyZ3VtZW50cyA9ICdcIicgKyAkb3duZXJGb2xkZXIgKyAnXCInXG4gICAgJHNob3J0Y3V0LldvcmtpbmdEaXJlY3RvcnkgPSAkc2NyaXB0OlJ1blxuICAgICRzaG9ydGN1dC5EZXNjcmlwdGlvbiA9ICdPcGVuIHlvdXIgbnVtYmVyZWQgRmluYW5jaWFsIEJyYWluIHNldHVwIGZpbGVzLidcbiAgICBpZiAoJGV4aXN0aW5nKSB7XG4gICAgICAgICMgVGhlIGRlc3RpbmF0aW9uIGRlZmluZXMgcmV1c2UuIEEgcHJldmlvdXMgcnVudGltZSB3b3JraW5nIGRpcmVjdG9yeSBpcyBoYXJtbGVzcy5cbiAgICAgICAgJHNhbWVGb2xkZXI9JGZhbHNlXG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICAkdGFyZ2V0PVtJTy5QYXRoXTo6R2V0RnVsbFBhdGgoJGV4aXN0aW5nWzBdKS5UcmltRW5kKCdcXCcsJy8nKVxuICAgICAgICAgICAgJGFyZ3VtZW50PWlmIChbc3RyaW5nXTo6SXNOdWxsT3JFbXB0eSgkZXhpc3RpbmdbMV0pKSB7ICcnIH0gZWxzZSB7IFtJTy5QYXRoXTo6R2V0RnVsbFBhdGgoJGV4aXN0aW5nWzFdLlRyaW0oJ1wiJykpLlRyaW1FbmQoJ1xcJywnLycpIH1cbiAgICAgICAgICAgICRvd25lcj1bSU8uUGF0aF06OkdldEZ1bGxQYXRoKCRvd25lckZvbGRlcikuVHJpbUVuZCgnXFwnLCcvJylcbiAgICAgICAgICAgICRzYW1lRm9sZGVyPSgkdGFyZ2V0IC1pZXEgJHNob3J0Y3V0LlRhcmdldFBhdGggLWFuZCAkYXJndW1lbnQgLWllcSAkb3duZXIpIC1vclxuICAgICAgICAgICAgICAgICgkdGFyZ2V0IC1pZXEgJG93bmVyIC1hbmQgW3N0cmluZ106OklzTnVsbE9yRW1wdHkoJGV4aXN0aW5nWzFdKSlcbiAgICAgICAgfSBjYXRjaCB7ICRzYW1lRm9sZGVyPSRmYWxzZSB9XG4gICAgICAgIGlmICgkc2FtZUZvbGRlcikge1xuICAgICAgICAgICAgV3JpdGUtSG9zdCAnUmV1c2luZyB0aGUgRmluYW5jaWFsIEJyYWluIGZpbGVzIHNob3J0Y3V0LidcbiAgICAgICAgICAgIHJldHVyblxuICAgICAgICB9XG4gICAgICAgICRiYWNrdXA9Sm9pbi1QYXRoIChHZXQtU3RhcnRNZW51Rm9sZGVyKSAnRmluYW5jaWFsIEJyYWluIC0gZmlsZXMgKG9sZCkubG5rJ1xuICAgICAgICAkc2xvdD0yXG4gICAgICAgIHdoaWxlIChUZXN0LVBhdGggLUxpdGVyYWxQYXRoICRiYWNrdXApIHtcbiAgICAgICAgICAgICRiYWNrdXA9Sm9pbi1QYXRoIChHZXQtU3RhcnRNZW51Rm9sZGVyKSAoJ0ZpbmFuY2lhbCBCcmFpbiAtIGZpbGVzIChvbGQgJyskc2xvdCsnKS5sbmsnKVxuICAgICAgICAgICAgJHNsb3QrK1xuICAgICAgICB9XG4gICAgICAgIE1vdmUtSXRlbSAtTGl0ZXJhbFBhdGggJHBhdGggLURlc3RpbmF0aW9uICRiYWNrdXBcbiAgICAgICAgV3JpdGUtSG9zdCAnU2F2ZWQgdGhlIHByZXZpb3VzIEZpbmFuY2lhbCBCcmFpbiBmaWxlcyBzaG9ydGN1dCBhcyBhbiBvbGQgc2hvcnRjdXQuJ1xuICAgIH1cbiAgICAkc2hvcnRjdXQuU2F2ZSgpXG59In1d')))
foreach ($change in $changes) {
    if (([regex]::Matches($text,[regex]::Escape($change.anchor))).Count -ne 1) { throw 'VISUAL_ENGINE_ANCHOR_CHANGED' }
    $text=$text.Replace($change.anchor,$change.code)
}
$tokens=$null; $errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($text,$launcher,[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'VISUAL_ENGINE_PARSE_FAILED' }
& ($ast.GetScriptBlock()) -SetupConsent
'@
    return [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command.Replace('__KIT_START__',$Launcher.Replace("'","''"))))
}
function Invoke-Setup {
    Assert-Platform; Assert-SetupPins; Refresh-Path
    Initialize-SetupProxy
    $script:Stage='consent'
    if ($env:BRAIN_SETUP_SESSION) {
        $context=@{scopeDigest=(Get-SetupScopeDigest 'welcome')}
        $binding=Get-SetupBinding $context
        if ($env:BRAIN_SETUP_APPROVED_WELCOME) {
            Assert-SetupControlLive
            $approved=$env:BRAIN_SETUP_APPROVED_WELCOME -ceq $binding
        } else {
            $approved=Confirm-SetupAction 'setup.welcome' $context 1 $binding
        }
    } else {
        $approved=Show-YesNo 'This will install Node and Claude Code and set up Financial Brain on this computer, including its local skill, bootstrap and PATH settings. This is your first Brain here, with no existing or interrupted setup. OK?'
    }
    if (-not $approved) { throw 'PREPARATION_NOT_APPROVED' }
    Write-Step 1 'node' 'preparing a required tool: Node.js (about 2 minutes if needed)' 'Run Financial Brain Setup again from financialbrain.ai/install'
    $node=Get-NodeState
    if (-not $node.Ready) {
        if ($node.Present -and $node.Major -ge 24) { throw 'NODE_INCOMPATIBLE' }
        if (Install-Node) { $script:Next='Restart Windows before continuing, then reopen Financial Brain Setup (about 5 minutes).'; throw 'REBOOT_REQUIRED' }
        if (-not (Get-NodeState).Ready) { throw 'NODE_NOT_READY' }
    }
    if ($env:BRAIN_SETUP_PROXY -ceq 'v1') { Assert-SetupProxyNode (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
    Use-ExistingGit
    Write-Step 3 'claude' 'preparing Claude Code (about 2 minutes if needed)' 'Run Financial Brain Setup again from financialbrain.ai/install'
    Ensure-ClaudeInstalled
    Add-ClaudeUserPath
    Ensure-ClaudeSignedIn (Find-Claude)
    Write-Step 4 'kit' 'downloading and checking your setup files (about 1 minute)' 'Keep the setup folder and ask your installer to review the download before retrying (about 5 minutes).'
    $kit=Get-ClientBundle
    $script:Stage='handoff'
    Open-NumberOne $kit
}
function Get-HelpNoteFolders {
    return @(Join-Path $env:LOCALAPPDATA 'FinancialBrain\help')
}
function Open-HelpNote([string]$Path) {
    if ($env:BRAIN_SETUP_SESSION) { return }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    try {
        $notepad = Join-Path $env:SystemRoot 'System32\notepad.exe'
        $null = Start-Process -FilePath $notepad -ArgumentList ('"'+$Path+'"') -PassThru
    } catch { Write-Host 'Open the help note at the visible path printed here.' }
}
function Save-VisibleHelpNote([string[]]$Lines) {
    foreach ($destination in @(Get-HelpNoteFolders)) {
        if (-not $destination) { continue }
        try {
            $null = Assert-PlainPath $destination
            $null = [IO.Directory]::CreateDirectory($destination)
            $path = Join-Path $destination 'Financial Brain help note.txt'
            $null = Assert-PlainPath $path
            if (Test-Path -LiteralPath $path) {
                if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
                # Five fixed history slots. Never enumerate or remove Desktop items.
                for ($slot=5; $slot -ge 1; $slot--) {
                    $backup=Join-Path $destination ('Financial Brain help note.previous-'+$slot+'.txt')
                    $previous=if ($slot -eq 1) { $path } else {
                        Join-Path $destination ('Financial Brain help note.previous-'+($slot-1)+'.txt')
                    }
                    $null = Assert-PlainPath $backup
                    $null = Assert-PlainPath $previous
                    if (Test-Path -LiteralPath $previous -PathType Leaf) { [IO.File]::Copy($previous,$backup,$true) }
                }
            }
            $file=[IO.File]::Open($path,[IO.FileMode]::Create,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try {
                $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($Lines -join [Environment]::NewLine)+[Environment]::NewLine)
                $file.Write($bytes,0,$bytes.Length)
            } finally { $file.Dispose() }
            return $path
        } catch { }
    }
    return $null
}
function Save-SetupStopNote([string[]]$Lines) {
    return (Save-VisibleHelpNote $Lines)
}
function Write-StopNote {
    if ($env:BRAIN_SETUP_SESSION) { Show-VisualStop; return }
    Write-Host $script:ClientStopMessage
    $lines=@('Financial Brain setup stopped.',('Stage: '+$script:Stage),'Launcher result: stopped (1)',('Last captured child exit: '+$(if ($null -eq $script:NativeExit) {'not available'} else {[string]$script:NativeExit})),('Next: '+$script:Next),'Share only this note with your installer if you choose.')
    $path=Save-SetupStopNote $lines
    if ($path) { Write-Host ('Installer note: '+$path); Open-HelpNote $path }
    else { Write-Host 'Installer note: Financial Brain help note.txt could not be saved.' }
}
if ($FunctionsOnly) { return }
try {
    if ($PrepareClaudeOnly) {
        # Tool preparation only: no welcome approval, account, sign-in or kit work.
        Assert-Platform; Assert-SetupPins; Refresh-Path
        Ensure-ClaudeInstalled -Early
        exit 0
    }
    if (-not $env:BRAIN_SETUP_SESSION) { $Host.UI.RawUI.WindowTitle='Financial Brain Setup' }
    Invoke-Setup
    exit 0
} catch {
    if ($PrepareClaudeOnly) {
        exit 1
    }
    if ($_.Exception.Message -ne 'NUMBER_ONE_STOPPED') { Write-StopNote }
    if (-not $env:BRAIN_SETUP_SESSION) { $null=Read-Host 'Press Enter when your installer has read this window' }
    exit 1
}
