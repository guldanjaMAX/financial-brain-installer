# Windows PowerShell 5.1. Preparation and automatic stage handoff; product approvals stay interactive.
[CmdletBinding()]
param(
    [switch]$Reopen,
    [switch]$SetupConsent,
    [ValidateSet('fable', 'opus')][string]$Model = 'fable',
    [switch]$FunctionsOnly
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$script:Stage = 'preparation'
$script:FailureNext = 'Ask your installer to check this preparation step before trying again.'
$script:FailureMinutes = 'about 5 minutes to review; repair time varies'
$script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
$script:AdvisoryNotes=@()
$script:ProductFailureNotes=@()
$script:StopReasonLines=@()
$script:PasskeyReminderShown=$false
$script:NativeExit = $null
$script:Run = $null
$script:ResumeChecks=0
$script:Payload = @(
    '1-Start-here.cmd',
    '2-Create-my-Brain.cmd',
    '3-Connect-Google.cmd',
    '4-Connect-Claude.cmd',
    'start.ps1',
    'steps.ps1',
    'What each file does.txt',
    'START-HERE.txt',
    'brain-installer-0.4.36.tgz',
    'brain-installer-0.4.36-runtime-identity.json',
    'company-google.mjs',
    'pre-session-check.mjs',
    'google-desktop-client.json'
)
$script:Pins = @{
    'google-desktop-client.json' = 'b3556cddb69d737a3d29416e233eb9f0d92ceb42ae20723caf61cfd5631a6ea9'
    'START-HERE.txt' = '6db6068cf46176c3febd3ac270231ccc29ba67b7b43fea2efe59fbaec5fad486'
    'brain-installer-0.4.36.tgz' = '521503539a90caf8c4e409d1e4466d15ac14b2e84a52bf53db1f370a3638a379'
    'brain-installer-0.4.36-runtime-identity.json' = '95e048b41d0dcec5188a68a183f8b851c39f75ed5b5a5653ad4a657a4e9cfd77'
    'company-google.mjs' = 'e445bf75d83e0b57914cc137b02f6f2b09c4823077b90fbca37ab6c9fdb92e28'
    'pre-session-check.mjs' = '26cbd5f531243ae22c5f2b68b66a65b3b8c1f56ace532b993efd2ebeeee96a74'
}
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
function Set-Step([string]$Id, [string]$Line, [string]$Next) {
    $script:Stage = $Id
    $script:FailureNext = $Next
    if ($Id -ceq 'computer' -and -not $env:BRAIN_SETUP_SESSION) { Write-Host $Line }
}
function Assert-LocalPath([string]$Path,[switch]$AllowCloudDirectories) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path -match '[\r\n]') { throw 'LOCAL_PATH_REQUIRED' }
    $full = [IO.Path]::GetFullPath($Path)
    $parents = [System.Collections.Generic.Stack[string]]::new()
    $cursor = $full
    while ($cursor) {
        $parents.Push($cursor)
        $parent = Split-Path -Path $cursor -Parent
        if ($parent -eq $cursor) { break }
        $cursor = $parent
    }
    foreach ($cursor in $parents) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                if (-not ($AllowCloudDirectories -and $item.PSIsContainer)) { throw 'REPARSE_PATH' }
                Import-SetupWireType
                if (-not [KitSetupFolder]::IsCloudDirectory($cursor)) { throw 'REPARSE_PATH' }
            }
        }
    }
    return $full
}
function Test-SystemFacts($Facts) {
    $reached = New-Object 'System.Collections.Generic.List[string]'
    $issues = New-Object 'System.Collections.Generic.List[object]'
    $checks = @(
        @('windows', ($Facts.WindowsMajor -ge 10), 'Use an x64 Windows 10 or newer PC; see https://www.microsoft.com/windows (preparation time varies).'),
        @('architecture', $Facts.X64, 'Use an x64 Windows PC, not an ARM PC; see https://www.microsoft.com/windows (preparation time varies).'),
        @('elevated', (-not $Facts.Elevated), 'Close this window. Open Financial Brain Setup normally, without Run as administrator (about 1 minute).'),
        @('node', $Facts.NodeReady, 'Run Financial Brain Setup again from financialbrain.ai/install'),
        @('git', $Facts.GitReady, 'Run Financial Brain Setup again from financialbrain.ai/install'),
        @('free-space', ($Facts.FreeBytes -ge 2GB), 'Ask your administrator to free at least 2 GiB on the drive holding your Windows app files, then reopen Financial Brain Setup (time varies).')
    )
    foreach ($check in $checks) {
        $reached.Add([string]$check[0])
        if (-not [bool]$check[1]) { $issues.Add([pscustomobject]@{ Id = $check[0]; Next = $check[2] }) }
    }
    return [pscustomobject]@{ Ready = $issues.Count -eq 0; Reached = @($reached.ToArray()); Issues = @($issues.ToArray()) }
}
function Test-ClientFiles([string]$Folder, [switch]$AllowRunFiles) {
    $null = Assert-LocalPath $Folder
    if (-not $AllowRunFiles) {
        $entries = @(Get-ChildItem -LiteralPath $Folder -Force)
        if ($entries.Count -ne ($script:Payload.Count + 1)) { throw 'CLIENT_FILE_COUNT' }
        foreach ($entry in $entries) {
            if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                (@($script:Payload) + @('SHA256SUMS')) -cnotcontains $entry.Name) { throw 'CLIENT_FILE_TYPE' }
        }
    }
    $checksumPath = Join-Path $Folder 'SHA256SUMS'
    $null = Assert-LocalPath $checksumPath
    $rows = @(Get-Content -LiteralPath $checksumPath)
    if ($rows.Count -ne $script:Payload.Count) { throw 'CHECKSUM_COUNT' }
    # An earlier visual kit that already passed preparation resumes against its original pinned package.
    $legacyPackageHash='b679e35d9224d78973fe629af309c4cf6f6f9424251133d08f27adb1eb05303f'
    $legacyIdentityHash='271416cf23c483fb08a209a640dee96789770018cb4b8a73e29174de9faeaba9'
    $ready=Join-Path $Folder 'START-READY.txt'
    $legacy=$AllowRunFiles -and $env:BRAIN_SETUP_SESSION -and
        $rows -ccontains ($legacyPackageHash+'  brain-installer-0.4.36.tgz') -and
        (Test-Path -LiteralPath $ready -PathType Leaf) -and
        (Assert-LocalPath $ready) -and
        (Get-Content -LiteralPath $ready -Raw) -ceq 'Preparation completed; this is not setup or release acceptance.'
    $pins=$script:Pins.Clone()
    if ($legacy) {
        $pins['brain-installer-0.4.36.tgz']=$legacyPackageHash
        $pins['brain-installer-0.4.36-runtime-identity.json']=$legacyIdentityHash
    }
    $seen = @()
    foreach ($row in $rows) {
        $match = [regex]::Match($row, '^([0-9a-f]{64})  (.+)$')
        if (-not $match.Success) { throw 'CHECKSUM_FORMAT' }
        $name = $match.Groups[2].Value
        if ($script:Payload -cnotcontains $name -or $seen -ccontains $name) { throw 'CHECKSUM_PATH' }
        $file = Join-Path $Folder $name
        if ($AllowRunFiles -and $name -ceq 'google-desktop-client.json') {
            $file = Join-Path $Folder 'kit\google-desktop-client.json'
        }
        $null = Assert-LocalPath $file
        if ($name -ceq 'google-desktop-client.json' -and -not (Test-Path -LiteralPath $file -PathType Leaf)) {
            $script:FailureNext='Ask your installer for the Google file'
            throw 'GOOGLE_FILE_MISSING'
        }
        $entry = Get-Item -LiteralPath $file -Force
        if ($entry.PSIsContainer) { throw 'CHECKSUM_FILE_TYPE' }
        $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($hash -cne $match.Groups[1].Value) { throw 'CHECKSUM_MISMATCH' }
        if ($pins.ContainsKey($name) -and $hash -cne $pins[$name]) {
            # The reviewed round-4 instruction sheet is retained, never overwritten on resume.
            if (-not ($AllowRunFiles -and $name -ceq 'START-HERE.txt' -and
                $hash -ceq '6db6068cf46176c3febd3ac270231ccc29ba67b7b43fea2efe59fbaec5fad486')) { throw 'SOURCE_PIN_MISMATCH' }
        }
        $seen += $name
    }
    $identity = Get-Content -LiteralPath (Join-Path $Folder 'brain-installer-0.4.36-runtime-identity.json') -Raw | ConvertFrom-Json
    $archiveBytes=if ($legacy) { 8577048 } else { 8594194 }
    $sourceTag=if ($legacy) { 'onewin-e-v0.4.36' } else { 'db0eaad6a70c4abbeb03cd584f0c55e1a9644d03' }
    $runtimeHash=if ($legacy) { '1f5e4cb4200684727b0d9e334996f2e7ae52e35d7378b8e6596cf28b725a220f' } else { 'fa901909ec74cec7962914e081f4fe1f66c6ce43b081edfc00dd2f012e2ca964' }
    if ($identity.schema_version -ne 1 -or $identity.artifact_kind -cne 'financial_brain_package_runtime_identity' -or
        $identity.package_version -cne '0.4.36' -or $identity.package_filename -cne 'brain-installer-0.4.36.tgz' -or
        $identity.package_bytes -ne $archiveBytes -or $identity.package_file_count -ne 1013 -or
        $identity.package_sha256 -cne $pins['brain-installer-0.4.36.tgz'] -or
        $identity.source_sha -cne $sourceTag -or
        $identity.identity_scheme -cne 'brain.runtime-payload.sha256.v1' -or
        $identity.runtime_payload_sha256 -cne $runtimeHash) { throw 'IDENTITY_MISMATCH' }
    if ((Get-Item -LiteralPath (Join-Path $Folder 'brain-installer-0.4.36.tgz')).Length -ne $archiveBytes) { throw 'PACKAGE_BYTES' }
}
function Test-PackageArchive([string]$Tar, [string]$Archive) {
    $members = @(& $Tar -tf $Archive 2>$null)
    if ($LASTEXITCODE -ne 0 -or $members.Count -ne 1013) { throw 'ARCHIVE_COUNT' }
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
    foreach ($member in $members) {
        if ($member -cnotmatch '^package/.+' -or $member -match '\\|:|[\x00-\x1f]|[. ](/|$)' -or
            $member -match '(^|/)(\.{1,2}|)(/|$)' -or
            $member -match '(?i)(^|/)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|/|$)' -or
            -not $seen.Add($member)) { throw 'ARCHIVE_PATH' }
    }
    $details = @(& $Tar -tvf $Archive 2>$null)
    if ($LASTEXITCODE -ne 0 -or $details.Count -ne 1013) { throw 'ARCHIVE_DETAILS' }
    if (@($details | Where-Object { $_ -notmatch '^-' }).Count -ne 0) { throw 'ARCHIVE_FILE_TYPE' }
}

# Only this marker or a recognized legacy stop note proves wrapper ownership.
# All kit checksums are additionally compared with trusted incoming/round-4 pins.
function Get-PasskeyLaterText {
    return 'Passkey setup is saved for later. When you are ready, reopen Financial Brain Setup with your installer to create and test your passkey (about 2 minutes); your Cloudflare sign-in remains your backup.'
}
function Get-PasskeyState([string]$Folder) {
    $done = $false; $later = $false
    foreach ($name in @('PASSKEY-DONE.txt', 'PASSKEY-LATER.txt')) {
        $path = Join-Path $Folder $name
        if (-not (Test-Path -LiteralPath $path)) { continue }
        $null = Assert-LocalPath $path
        $expected = if ($name -ceq 'PASSKEY-DONE.txt') {
            'This stage returned exit zero; live acceptance is separate.'
        } else { Get-PasskeyLaterText }
        if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
            (Get-Content -LiteralPath $path -Raw) -cne $expected) { throw 'PASSKEY_STATE_UNRECOGNIZED' }
        if ($name -ceq 'PASSKEY-DONE.txt') { $done = $true } else { $later = $true }
    }
    # Keep the earlier choice as history when the owner later finishes.
    if ($done) { return 'done' }
    if ($later) { return 'later' }
    return 'pending'
}
function Write-PasskeyReminder {
    if (-not $script:PasskeyReminderShown -and (Get-PasskeyState $script:Run) -ceq 'later') {
        if (-not $env:BRAIN_SETUP_SESSION) { Write-Host (Get-PasskeyLaterText) }
        $script:PasskeyReminderShown = $true
    }
}
function Get-RunResume([string]$Folder,[string]$Source) {
    $script:ResumeChecks++
    $null=Assert-LocalPath $Folder
    $owned=$false; $prepareAt='archive'
    $readyMarker=Join-Path $Folder 'START-READY.txt'
    if (Test-Path -LiteralPath $readyMarker -PathType Leaf) {
        $null=Assert-LocalPath $readyMarker
        $owned=(Get-Content -LiteralPath $readyMarker -Raw) -ceq 'Preparation completed; this is not setup or release acceptance.'
    }
    $marker=Join-Path $Folder 'SETUP-OWNED.txt'
    if (Test-Path -LiteralPath $marker -PathType Leaf) {
        $null=Assert-LocalPath $marker
        $owned=(Get-Content -LiteralPath $marker -Raw) -ceq 'Financial Brain Setup 0.4.36'
    }
    foreach ($dir in @(Get-ChildItem -LiteralPath $Folder -Directory -Force | Sort-Object LastWriteTimeUtc)) {
        if ($dir.Name -cnotmatch '^FinancialBrain-Help-[a-f0-9]{32}$') { continue }
        $note=Join-Path $dir.FullName 'SEND-TO-INSTALLER.txt'
        if (-not (Test-Path -LiteralPath $note -PathType Leaf)) { throw 'RUN_FOLDER_EXISTS' }
        $null=Assert-LocalPath $note
        $lines=@(Get-Content -LiteralPath $note)
        if ($lines.Count -gt 0 -and $lines[0] -ceq 'Optional product checks for installer review; nothing for the client to do now.') {
            $knownAdvice=@(
                'Use the numbered files. Do not change Windows security settings.'
                'No earlier Brain command tool was found. That is expected on a first install; keep using these checked files.'
                'An earlier Brain command tool was found. The installer must have it checked against these files before continuing.'
                'No earlier per-user install was found. Keep using these checked setup files.'
                'An existing authorization variable is present but unverified; ask your installer to review it privately.'
                'An earlier sign-in does not prove access. You still need to sign in to the approved account in your browser.'
                'You still need to sign in through the browser and check that it is the approved account.'
                'The current-release lookup was unavailable; this kit stays pinned to version 0.4.36.'
            )
            foreach ($line in @($lines | Select-Object -Skip 1)) {
                if ($knownAdvice -cnotcontains $line) { throw 'RUN_FOLDER_EXISTS' }
            }
            continue
        }
        if ($lines.Count -lt 6 -or $lines[0] -cne 'Financial Brain preparation stopped.' -or
            $lines[2] -cne 'Launcher result: stopped (1)' -or
            $lines[-1] -cne 'Share only this note with your installer if you choose.' -or
            $lines[1] -cnotmatch '^Stage: (archive|early-screen|preflight|claude-sign-in|tools|shortcut|number-[234]|finish-setup)$') { throw 'RUN_FOLDER_EXISTS' }
        $owned=$true
        $prepareAt=$lines[1].Substring(7)
        if ($prepareAt -ceq 'claude-sign-in') { $prepareAt='tools' }
    }
    $resumePath=Get-PreparationResumePath $Folder
    if (Test-Path -LiteralPath $resumePath) {
        $null=Assert-LocalPath $resumePath
        if (-not (Test-Path -LiteralPath $resumePath -PathType Leaf) -or (Get-Item -LiteralPath $resumePath).Length -gt 1024) { throw 'RUN_FOLDER_EXISTS' }
        $record=ConvertFrom-Json ([IO.File]::ReadAllText($resumePath))
        if (@($record.PSObject.Properties).Count -ne 2 -or $record.schema -ne 1 -or
            $record.stage -cnotmatch '^(archive|early-screen|preflight|claude-sign-in|tools|shortcut|number-[234]|finish-setup)$') { throw 'RUN_FOLDER_EXISTS' }
        $owned=$true; $prepareAt=$record.stage
        if ($prepareAt -ceq 'claude-sign-in') { $prepareAt='tools' }
    }
    if (-not $owned) { throw 'RUN_FOLDER_EXISTS' }
    Test-ClientFiles $Folder -AllowRunFiles
    $trusted=@{}
    foreach ($row in @(Get-Content -LiteralPath (Join-Path $Source 'SHA256SUMS'))) {
        if ($row -cnotmatch '^([a-f0-9]{64})  (.+)$') { throw 'RUN_FOLDER_EXISTS' }
        $trusted[$Matches[2]]=$Matches[1]
    }
    $legacy=@{
        # Prior reviewed resume wrappers and the earlier round-4 wrappers.
        'start.ps1'=@('7c980ebf179252c70ced75e8e96265a81cd56165231e016a8f04fd03c5564df7','cbfd9dd02fc7679d77f4527b350ad09bf6df993bc93c1fbca2fcf15551f73d15','968533683c0b80da17a3cb47194c0c1a2a3eea40382c430d81822eaa2996aee0','98de741c4f69656498a94d1a592be40a68afac3e46c70126891079e8ff854a0f','3db86a7290c2af620bc5348ef57eddbfc99e6c257e7fe9589f323846e86d7352','e931fa7992429c91be9386b4b6807626a489b8be3a0717fb1a9d413462258f9f','e5a7e252e9d960a61e1272212d86dbf943957cb509e32d932129f089f5c08c4c','2c03fdc6f0929afbb1eae2ae2c263fba26ef54af794d65d4c77b866b2995f91a','37c953d58015427db4f8182fff109a78ab9c97cc76623e244a08e9e68c1b1db5','f36299add71196a9d02690dcb9a294cffacd903bbf85dd65f0742817c333c702','aeb442c0da6ab6e6e7fce6b50430317ae32719b5e52e6f54eec25117661249bd','b303eb3b92f4c9318a3a0d5d198125f67ff4a2817379d57c6abac03adf92c70e','798d9bebc599bec1cc4730155b8b3c0c70b9fa8efd2de4fc2d3e1510d85735fe','d9de3993bf0f57e3e4852785ba60fb52d3bb6e741dd75cd733a46ee3b34e33de','126a05a893bd54c3c2f58893df6f5d627a339b7d0f7245ceed672f48ca4d89a0')
        'steps.ps1'=@('8ea0f57cf544b83a6ed2b2eec82a5c1398f1cb03eb9ebd90d1945f13a7004572','25bf9f682d2d2644a07fe98b4dff963a4b74ab9c04055221bf6d207ce177b6a6','01423157ea20083b071ee31e0f5f7d7820821830b7b7c9b564f9e8e34c5cb75d','bc8baa4137d6cf39d13dffab54cf6423985f7ed1a7a4647fccfea7b2dc52b3e5','de0342525cbe604a94842d01760c7f85968859b53bf762df0b9aa3998cb00cb8','bc92486ce4ff4432a34560b110fd6012b6ab681ecb5d68f594ec3d5427bb683d','683b920cb686eec671487f98acada06b62e6a56e92f4c0d44f2c224c36905519','dc8a3d2d0fa0e8e5b3a5118cd44e0e24a98a605d9fdc2101d9cf29622e2ecca7','97441bfb29a0963c1b99eefd7abb6ba1eb517ec9fdef4e94e5684f650cb5b555','3e4ff86e1b60c6a48f8d2b0a89792914deafe2682335b63ebc381be4241acc7c','d7d8da51bdf0ad72086dc0d83ee479058fd08d622aaa2b47d39e6e6a08518b8d')
        'START-HERE.txt'='6db6068cf46176c3febd3ac270231ccc29ba67b7b43fea2efe59fbaec5fad486'
    }
    if ($env:BRAIN_SETUP_SESSION -and (Test-Path -LiteralPath $readyMarker -PathType Leaf)) {
        $legacy['brain-installer-0.4.36.tgz']=@('b679e35d9224d78973fe629af309c4cf6f6f9424251133d08f27adb1eb05303f')
        $legacy['brain-installer-0.4.36-runtime-identity.json']=@('271416cf23c483fb08a209a640dee96789770018cb4b8a73e29174de9faeaba9')
    }
    foreach ($row in @(Get-Content -LiteralPath (Join-Path $Folder 'SHA256SUMS'))) {
        $null=$row -cmatch '^([a-f0-9]{64})  (.+)$'; $hash=$Matches[1]; $name=$Matches[2]
        if (-not $trusted.ContainsKey($name) -or
            ($hash -cne $trusted[$name] -and (-not $legacy.ContainsKey($name) -or $legacy[$name] -cnotcontains $hash))) { throw 'RUN_FOLDER_EXISTS' }
    }
    $prepared=Test-Path -LiteralPath (Join-Path $Folder 'START-READY.txt') -PathType Leaf
    if ((Test-Path -LiteralPath (Join-Path $Folder 'START-READY.txt')) -and -not $prepared) { throw 'RUN_FOLDER_EXISTS' }
    $first=2
    $previous=$prepared
    foreach ($name in @('NUMBER-2-DONE.txt','GOOGLE-CONNECTED.txt','CLAUDE-CONNECTED.txt')) {
        $path=Join-Path $Folder $name
        $present=Test-Path -LiteralPath $path
        if ($present) {
            $null=Assert-LocalPath $path
            $allowGooglePending=$env:BRAIN_SETUP_SESSION -and $name -ceq 'CLAUDE-CONNECTED.txt' -and
                (Test-Path -LiteralPath (Join-Path $Folder 'NUMBER-2-DONE.txt') -PathType Leaf)
            if ((-not $previous -and -not $allowGooglePending) -or -not (Test-Path -LiteralPath $path -PathType Leaf) -or
                (Get-Content -LiteralPath $path -Raw) -cne 'This stage returned exit zero; live acceptance is separate.') { throw 'RUN_FOLDER_EXISTS' }
            $first++
        }
        $previous=$present
    }
    $last=$prepared
    foreach ($name in @('CREATE-DONE.txt','SMOKE-DONE.txt')) {
        $path=Join-Path $Folder $name
        $present=Test-Path -LiteralPath $path
        if ($present) {
            $null=Assert-LocalPath $path
            if (-not $last -or -not (Test-Path -LiteralPath $path -PathType Leaf) -or
                (Get-Content -LiteralPath $path -Raw) -cne 'This stage returned exit zero; live acceptance is separate.') { throw 'RUN_FOLDER_EXISTS' }
        }
        $last=$present
    }
    $passkeyState = Get-PasskeyState $Folder
    if ($passkeyState -cne 'pending' -and -not $last) { throw 'RUN_FOLDER_EXISTS' }
    $last = $passkeyState -cne 'pending'
    $answerChoice = Join-Path $Folder 'ANSWER-CHOICE-DONE.txt'
    if (Test-Path -LiteralPath $answerChoice) {
        $null = Assert-LocalPath $answerChoice
        if (-not $last -or -not (Test-Path -LiteralPath $answerChoice -PathType Leaf) -or
            (Get-Content -LiteralPath $answerChoice -Raw) -cne 'This stage returned exit zero; live acceptance is separate.') { throw 'RUN_FOLDER_EXISTS' }
    }
    if ($prepared) {
        $path=Join-Path $Folder 'START-READY.txt'; $null=Assert-LocalPath $path
        if ((Get-Content -LiteralPath $path -Raw) -cne 'Preparation completed; this is not setup or release acceptance.') { throw 'RUN_FOLDER_EXISTS' }
    } elseif ($prepareAt -match '^(number-|finish-setup)' -or
        (Test-Path -LiteralPath (Join-Path $Folder 'brain.manifest.json')) -or
        (Test-Path -LiteralPath (Join-Path $Folder 'CREATE-STARTED.json'))) { throw 'RUN_FOLDER_EXISTS' }
    return [pscustomobject]@{Prepared=$prepared;First=$first;PrepareAt=$prepareAt}
}
function Test-ExpandedPackage([string]$Tar,[string]$Archive,[string]$Folder) {
    # Compare every executable/runtime file with a fresh extraction of the pinned archive.
    # Keep the verification copy for review; never replace or delete the earlier package.
    Test-PackageArchive $Tar $Archive
    $check=Join-Path $env:TEMP ('FinancialBrainVerify-'+[Guid]::NewGuid().ToString('N'))
    $null=Assert-LocalPath $check
    $null=New-Item -ItemType Directory -Path $check
    & $Tar -xf $Archive -C $check
    if ($LASTEXITCODE -ne 0) { throw 'EXTRACTION_FAILED' }
    $null=Assert-LocalPath (Join-Path $Folder 'package')
    $expected=@(Get-ChildItem -LiteralPath (Join-Path $check 'package') -Recurse -File)
    $actual=@(Get-ChildItem -LiteralPath (Join-Path $Folder 'package') -Recurse -Force)
    if (@($actual | Where-Object { -not $_.PSIsContainer }).Count -ne $expected.Count) { throw 'PACKAGE_INCOMPLETE' }
    foreach ($item in $actual) { $null=Assert-LocalPath $item.FullName }
    foreach ($item in $expected) {
        $relative=$item.FullName.Substring($check.Length+1)
        $path=Join-Path $Folder $relative
        $null=Assert-LocalPath $path
        if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne
            (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash) { throw 'CHECKSUM_MISMATCH' }
    }
}
function Resume-Preparation([string]$Folder,[string]$Source,[scriptblock]$Continue) {
    $resume=Get-RunResume $Folder $Source
    $script:NativeExit=$null; $script:AdvisoryNotes=@()
    $script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
    Write-Host 'Picking up where Setup stopped.'
    & $Continue $resume
}

function Find-Claude {
    $native = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (Test-Path -LiteralPath $native -PathType Leaf) { return [IO.Path]::GetFullPath($native) }
    if ($env:HOME) {
        $homeNative=Join-Path $env:HOME '.local\bin\claude.exe'
        if (Test-Path -LiteralPath $homeNative -PathType Leaf) { return [IO.Path]::GetFullPath($homeNative) }
    }
    $found = Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found -and [IO.Path]::IsPathRooted($found.Source)) { return $found.Source }
    return $null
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
        } catch { Set-StopReason $_.Exception.Message; throw 'CLAUDE_SIGN_IN_STOPPED' }
        if ((Invoke-ClaudeAuthStatus $Claude) -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
    }
    $script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
}
function Get-PreparationResumePath([string]$Folder) {
    $full=Assert-LocalPath $Folder
    $hash=[Security.Cryptography.SHA256]::Create()
    try { $digest=([BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($full)))).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
    return (Join-Path (Join-Path $env:LOCALAPPDATA 'FinancialBrain\help') ('kit-resume-'+$digest+'.json'))
}
function Get-StartMenuFolder {
    $folder=Join-Path ([Environment]::GetFolderPath('Programs')) 'Financial Brain'
    $null=Assert-LocalPath $folder
    $null=[IO.Directory]::CreateDirectory($folder)
    return $folder
}
function Get-OwnerFilesFolder {
    $folder=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Financial Brain'
    $null=Assert-LocalPath $folder -AllowCloudDirectories
    $null=[IO.Directory]::CreateDirectory($folder)
    return $folder
}
function Write-SetupShortcut([string]$ClaudeModel) {
    $shortcutPath = Join-Path (Get-StartMenuFolder) 'Financial Brain - open in Claude.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $existing=$null
    if (Test-Path -LiteralPath $shortcutPath) {
        $old=$shell.CreateShortcut($shortcutPath)
        $existing=@($old.TargetPath,$old.Arguments,$old.WorkingDirectory)
    }
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $script:PowerShell
    $launcher = Join-Path $script:Run 'start.ps1'
    $shortcut.Arguments = '-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "' + $launcher + '" -Reopen -Model ' + $ClaudeModel
    $shortcut.WorkingDirectory = $script:Run
    $shortcut.Description = 'Open Claude in Default (Claude asks before each change; not automatic).'
    if (Test-Path -LiteralPath $shortcutPath) {
        if ($existing[0] -cne $shortcut.TargetPath -or $existing[1] -cne $shortcut.Arguments -or
            $existing[2] -cne $shortcut.WorkingDirectory) { throw 'SHORTCUT_EXISTS' }
        return
    }
    $shortcut.Save()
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
            $null = Assert-LocalPath $destination
            $null = [IO.Directory]::CreateDirectory($destination)
            $path = Join-Path $destination 'Financial Brain help note.txt'
            $null = Assert-LocalPath $path
            if (Test-Path -LiteralPath $path) {
                if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
                # Five fixed history slots. Never enumerate or remove Desktop items.
                for ($slot=5; $slot -ge 1; $slot--) {
                    $backup=Join-Path $destination ('Financial Brain help note.previous-'+$slot+'.txt')
                    $previous=if ($slot -eq 1) { $path } else {
                        Join-Path $destination ('Financial Brain help note.previous-'+($slot-1)+'.txt')
                    }
                    $null = Assert-LocalPath $backup
                    $null = Assert-LocalPath $previous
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
function Save-InstallerNote([string[]]$Lines) {
    $visible = Save-VisibleHelpNote $Lines
    # Resume metadata is not a second copy of the help note. Bind it to this run.
    if ($script:Run -and (Test-Path -LiteralPath $script:Run -PathType Container)) {
        try {
            $resume=Get-PreparationResumePath $script:Run
            $null=Assert-LocalPath $resume
            $null=[IO.Directory]::CreateDirectory((Split-Path -Parent $resume))
            if ($script:Stage -cmatch '^(archive|early-screen|preflight|claude-sign-in|tools|shortcut|number-[234]|finish-setup)$') {
                [IO.File]::WriteAllText($resume,(@{schema=1;stage=$script:Stage} | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
            }
        } catch { }
    }
    return $visible
}
function Set-StopReason([string]$Message) {
    $script:StopReasonLines = @($Message -split "`r`n|`r|`n" | Select-Object -First 8 | ForEach-Object {
        $line = [regex]::Replace([string]$_, '\x1b\[[0-?]*[ -/]*[@-~]', '')
        $line = [regex]::Replace($line, '[\x00-\x1f\x7f-\x9f]', '')
        if ($line -and $line -notmatch 'token|secret|password|authorization|bearer') { $line }
    })
    if ($Message -ceq 'FIRST_FILES_FOLDER_TOO_BROAD') { $script:StopReasonLines = @('Please pick the one folder with your business files') }
}
function Stop-Launch([string]$Next) {
    if ($env:BRAIN_SETUP_SESSION) { Show-VisualStop; return }
    foreach ($line in $script:StopReasonLines) { Write-Host $line }
    Write-Host $script:ClientStopMessage
    $said = if ($script:StopReasonLines.Count -gt 0) { @('What it said:') + @($script:StopReasonLines) } else { @() }
    # Product reasons have already passed the eight-line and sensitive-word filter.
    $passkeyReminder = @()
    if ($script:Run) {
        try {
            if ((Get-PasskeyState $script:Run) -ceq 'later') { $passkeyReminder = @(Get-PasskeyLaterText) }
        } catch { # An invalid local marker must not prevent the existing help note.
        }
    }
    $note=@('Financial Brain preparation stopped.',('Stage: '+$script:Stage),'Launcher result: stopped (1)',
        ('Last captured child exit: '+$(if ($null -eq $script:NativeExit) {'not available'} else {[string]$script:NativeExit})),
        ('Next: '+$Next))+@($said)+@($passkeyReminder)+@($script:AdvisoryNotes)+@($script:ProductFailureNotes)+@('Share only this note with your installer if you choose.')
    $path=Save-InstallerNote $note
    if ($path) { Write-Host ('Installer note: '+$path); Open-HelpNote $path }
    else { Write-Host 'Installer note: Financial Brain help note.txt could not be saved.' }
}
function Write-PreflightAdvisories([object[]]$Preflight) {
    $script:AdvisoryNotes=@()
    $warnings = @($preflight | Where-Object { [string]$_ -match '^\s*WARN\s' })
    foreach ($warning in $warnings) {
        $advice = $null
        switch -Regex ([string]$warning) {
            'blocked .ps1 shims' { $advice = 'Use the numbered files. Do not change Windows security settings.'; break }
            'no installed Brain CLI was found' { $advice = 'No earlier Brain command tool was found. That is expected on a first install; keep using these checked files.'; break }
            'not on PATH, but the installed CLI' { $advice = 'An earlier Brain command tool was found. The installer must have it checked against these files before continuing.'; break }
            'install with --prefix' { $advice = 'No earlier per-user install was found. Keep using these checked setup files.'; break }
            'CLOUDFLARE_API_TOKEN is present' { $advice = 'An existing authorization variable is present but unverified; ask your installer to review it privately.'; break }
            'default.enc|no legacy wrangler session' { $advice = 'An earlier sign-in does not prove access. You still need to sign in to the approved account in your browser.'; break }
            'Cloudflare authorization is not proven' { $advice = 'You still need to sign in through the browser and check that it is the approved account.'; break }
            'could not read the current release' { $advice = 'The current-release lookup was unavailable; this kit stays pinned to version 0.4.36.'; break }
        }
        if (-not $advice) { throw 'PREFLIGHT_ADVISORY_REVIEW' }
        $script:AdvisoryNotes+=@($advice)
    }
    if ($script:AdvisoryNotes.Count -gt 0) {
        $path=Save-InstallerNote (@('Optional product checks for installer review; nothing for the client to do now.')+@($script:AdvisoryNotes))
        if (-not $path) { throw 'INSTALLER_NOTE_NOT_SAVED' }
        Write-Host 'A few optional checks to note; nothing to do now.'
    }
}
function Invoke-ToolsCommand([string]$Node,[string]$Brain,[string]$Manifest) {
    # REQUIRED: inherit stdin AND stdout. Capturing this output makes require-doctor fail.
    if ($env:BRAIN_SETUP_SESSION) {
        $adapter=Get-Command Invoke-InstallerDoctor -CommandType Function -ErrorAction SilentlyContinue
        if (-not $adapter) { throw 'DOCTOR_ADAPTER_REQUIRED' }
        & $adapter $Node $Brain $Manifest
        return
    }
    $global:LASTEXITCODE=$null
    & $Node $Brain tools $Manifest --intent first_brain --require-doctor
    $script:NativeExit=$global:LASTEXITCODE
    if ($script:NativeExit -ne 0) { throw 'TOOLS_FAILED' }
}
function Invoke-ProductTools([string]$Claude,[string]$Node,[string]$Brain,[string]$Manifest) {
    Ensure-ClaudeSignedIn $Claude
    $script:Stage='tools'
    $script:FailureNext='Installer only: review the tools check with technical help before retrying; do not bypass it.'
    Invoke-ToolsCommand $Node $Brain $Manifest
}
function Invoke-CheckedNumberedSteps([string]$Source,[int]$First,[string]$ClaudeModel) {
    $path=Join-Path $Source 'steps.ps1'
    $global:LASTEXITCODE=$null
    if ($env:BRAIN_SETUP_SESSION) {
        & (Get-VisualEngineScript $path) -Step $First -ClaudeModel $ClaudeModel
    } else {
        & $path -Step $First -ClaudeModel $ClaudeModel
    }
}
function Test-ClaudeConnection([string]$Folder) {
    $reached=New-Object 'System.Collections.Generic.List[string]'
    $ready=$true
    foreach ($name in @('NUMBER-2-DONE.txt','GOOGLE-CONNECTED.txt','CLAUDE-CONNECTED.txt')) {
        $reached.Add($name)
        if (-not (Test-Path -LiteralPath (Join-Path $Folder $name) -PathType Leaf)) { $ready=$false }
    }
    return [pscustomobject]@{Ready=$ready;Reached=@($reached.ToArray())}
}
function Open-Claude([string]$Claude, [string]$ClaudeModel) {
    if ($env:BRAIN_SETUP_SESSION) { throw 'SETUP_JOURNEY_REQUIRED' }
    # Interactive session with initial prompt, never print mode or permission bypass.
    $prompt='Read INSTALL-STEPS.md, then connect my approved sources.'
    Confirm-Private 'Client: handle only Claude browser sign-in, account choice or codes privately. Installer: answer nonsecret product questions in this window.'
    $process=Start-Process -FilePath $Claude -ArgumentList ('--model '+$ClaudeModel+' --permission-mode default "'+$prompt+'"') -WorkingDirectory $script:Run -NoNewWindow -PassThru
    Write-Host 'All set. Claude is open and connecting your sources.'
    $process.WaitForExit()
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -ne 0) {
        $script:FailureNext='Ask your installer to check Claude sign-in and model availability; use Opus only for a confirmed Fable limit.'
        throw 'CLAUDE_EXIT'
    }
}
function Confirm-PreparationConsent {
    if ($env:BRAIN_SETUP_SESSION) {
        $context=@{scopeDigest=(Get-SetupScopeDigest 'welcome')}
        if (-not (Confirm-SetupAction 'setup.welcome' $context 1 (Get-SetupBinding $context))) { throw 'PREPARATION_NOT_APPROVED' }
        return
    }
    if (-not (Show-YesNo 'This will install Node, Git and Claude Code and set up Financial Brain on this computer, including its local skill, bootstrap and PATH settings. This is your first Brain here, with no existing or interrupted setup. OK?')) { throw 'PREPARATION_NOT_APPROVED' }
}

function Show-YesNo([string]$Text) {
    if ($env:BRAIN_SETUP_SESSION) { throw 'SETUP_UNMAPPED_PROMPT' }
    Add-Type -AssemblyName System.Windows.Forms
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.StartPosition = 'CenterScreen'
    try {
        return ([System.Windows.Forms.MessageBox]::Show($owner, $Text, 'Financial Brain',
            [System.Windows.Forms.MessageBoxButtons]::YesNo,
            [System.Windows.Forms.MessageBoxIcon]::Question,
            [System.Windows.Forms.MessageBoxDefaultButton]::Button2) -eq [System.Windows.Forms.DialogResult]::Yes)
    } finally { $owner.Dispose() }
}
function Set-ReadableConsole {
    if ($env:BRAIN_SETUP_SESSION) { return }
    $Host.UI.RawUI.WindowTitle = 'Financial Brain - number 1'
    try {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BrainConsole {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    public struct FontInfo {
        public uint Size; public uint Index; public short X; public short Y;
        public int Family; public int Weight;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string Face;
    }
    [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    public static extern bool SetCurrentConsoleFontEx(IntPtr h, bool max, ref FontInfo f);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    public static void Readable() {
        var f = new FontInfo(); f.Size=(uint)Marshal.SizeOf(f); f.Y=20; f.Weight=400; f.Face="Consolas";
        SetCurrentConsoleFontEx(GetStdHandle(-11), false, ref f);
        var w=GetConsoleWindow(); ShowWindow(w, 9); SetForegroundWindow(w);
    }
}
'@
        [BrainConsole]::Readable()
    } catch { Write-Host 'If needed, maximize this window and use Ctrl+plus to enlarge the text (about 10 seconds).' }
}
function Confirm-Private([string]$Action) {
    if ($env:BRAIN_SETUP_SESSION) { return }
    Write-Host 'Installer: give control back to your client now.'
    Write-Host 'Client: stop sharing and recording. Keep remote control off for this private step.'
    Write-Host $Action

}
function Save-OwnerSetupFiles {
    $source=Assert-LocalPath $PSScriptRoot
    # Copy only the checked distribution, never the private app-data runtime.
    Test-ClientFiles $source
    $folder=Get-OwnerFilesFolder
    if ((Split-Path -Parent $source) -ieq $folder) { return }
    $digest=(Get-FileHash -LiteralPath (Join-Path $source 'SHA256SUMS') -Algorithm SHA256).Hash.ToLowerInvariant()
    $destination=Join-Path $folder ('kit-'+$digest)
    $null=Assert-LocalPath $destination
    if (-not (Test-Path -LiteralPath $destination)) {
        $null=New-Item -ItemType Directory -Path $destination
        foreach ($name in (@($script:Payload) + @('SHA256SUMS'))) {
            Copy-Item -LiteralPath (Join-Path $source $name) -Destination (Join-Path $destination $name)
        }
    }
    Test-ClientFiles $destination
}
function Write-FolderShortcut {
    Save-OwnerSetupFiles
    $path = Join-Path (Get-StartMenuFolder) 'Financial Brain - files.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $existing=$null
    if (Test-Path -LiteralPath $path) {
        $old=$shell.CreateShortcut($path)
        $existing=@($old.TargetPath,$old.Arguments,$old.WorkingDirectory)
    }
    $shortcut = $shell.CreateShortcut($path)
    $shortcut.TargetPath = Join-Path $env:SystemRoot 'explorer.exe'
    $shortcut.Arguments = '"' + (Get-OwnerFilesFolder) + '"'
    $shortcut.WorkingDirectory = $script:Run
    $shortcut.Description = 'Open your numbered Financial Brain setup files.'
    if ($existing) {
        if ($existing[0] -cne $shortcut.TargetPath -or $existing[1] -cne $shortcut.Arguments -or
            $existing[2] -cne $shortcut.WorkingDirectory) { throw 'FOLDER_SHORTCUT_EXISTS' }
        return
    }
    $shortcut.Save()
}
if ($FunctionsOnly) { return }
Set-ReadableConsole

try {
    Set-Step 'computer' 'Number 1: checking this computer and preparing your files (about 5 to 10 minutes).' 'Ask your installer to check Windows, free space and the required tools.'
    if ($env:OS -ne 'Windows_NT') { throw 'WINDOWS_REQUIRED' }
    Initialize-SetupProxy
    if (-not $Reopen -and -not $SetupConsent) { Confirm-PreparationConsent }
    $script:PowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    $os = Get-CimInstance -ClassName Win32_OperatingSystem
    $processors = @(Get-CimInstance -ClassName Win32_Processor)
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($elevated) {
        $script:FailureNext = 'Close this window. Open Financial Brain Setup normally, without Run as administrator.'
        throw 'ELEVATED'
    }
    $local = Assert-LocalPath $env:LOCALAPPDATA
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($local))
    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodeReady = $false
    if ($nodeCommand) {
        $node = [IO.Path]::GetFullPath($nodeCommand.Source)
        Assert-SetupProxyNode $node
        $info = @(& $node -p 'JSON.stringify({version:process.versions.node,arch:process.arch,platform:process.platform})' 2>$null)
        if ($LASTEXITCODE -eq 0 -and $info.Count -eq 1) {
            $nodeInfo = $info[0] | ConvertFrom-Json
            $nodeReady = $nodeInfo.arch -ceq 'x64' -and $nodeInfo.platform -ceq 'win32' -and [int]($nodeInfo.version.Split('.')[0]) -ge 22
        }
    }
    $gitCommand = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $gitReady = $false
    if ($gitCommand) {
        $gitInfo = @(& $gitCommand.Source --version 2>$null)
        $gitReady = $LASTEXITCODE -eq 0 -and $gitInfo.Count -eq 1 -and $gitInfo[0] -match '^git version '
    }
    $facts = [pscustomobject]@{
        WindowsMajor = [int](([string]$os.Version).Split('.')[0])
        X64 = [IntPtr]::Size -eq 8 -and $processors.Count -gt 0 -and @($processors | Where-Object { $_.Architecture -ne 9 }).Count -eq 0
        Elevated = $elevated; NodeReady = $nodeReady; GitReady = $gitReady
        FreeBytes = $(if ($drive.IsReady) { $drive.AvailableFreeSpace } else { 0 })
    }
    $assessment = Test-SystemFacts $facts
    if (-not $assessment.Ready) { $script:FailureNext = $assessment.Issues[0].Next; throw 'COMPUTER_PREREQUISITE' }
    if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) {
        $script:FailureNext = 'Pause here. Ask your administrator to restore the Windows file-unpacking tool before reopening Financial Brain Setup.'
        throw 'TAR_MISSING'
    }
    $claude = Find-Claude
    if (-not $claude) {
        $script:FailureNext = 'Run Financial Brain Setup again from financialbrain.ai/install'
        throw 'CLAUDE_MISSING'
    }
    Ensure-ClaudeSignedIn $claude
    $source = Assert-LocalPath $PSScriptRoot
    Set-Step 'files' 'Step 2 of 6: checking the files (about 10 seconds).' 'Run Financial Brain Setup again from financialbrain.ai/install'
    if ($Reopen) {
        $script:Run = Assert-LocalPath $source
        if ($source -cne (Join-Path $local 'FinancialBrainClient\0436')) { throw 'REOPEN_FOLDER' }
        Test-ClientFiles $source -AllowRunFiles
        if (-not (Test-Path -LiteralPath (Join-Path $source 'START-READY.txt') -PathType Leaf)) { throw 'PREPARATION_INCOMPLETE' }
        if ($env:BRAIN_SETUP_SESSION) {
            Test-ExpandedPackage $tar (Join-Path $source 'brain-installer-0.4.36.tgz') $source
            Invoke-CheckedNumberedSteps $source 2 $Model
            if ($global:LASTEXITCODE -ne 0) { throw 'NUMBERED_FLOW_STOPPED' }
            exit 0
        }
        if (-not (Test-ClaudeConnection $source).Ready) {
            $script:FailureNext='Open Financial Brain - files; use the numbered resume file only after technical review of the unfinished stage.'
            throw 'CONNECTION_INCOMPLETE'
        }
        Set-Location -LiteralPath $source
        Write-Host 'Opening Claude: Default (Claude asks before each change; not automatic) (about 1 minute).'
        Open-Claude $claude $Model
        exit 0
    }
    Test-ClientFiles $source
    # Only checksum-verified top-level files are unblocked; never a recursive user folder.
    foreach ($name in (@($script:Payload) + @('SHA256SUMS'))) {
        Unblock-File -LiteralPath (Join-Path $source $name)
    }
    $script:Run = Join-Path $local 'FinancialBrainClient\0436'
    $null = Assert-LocalPath $script:Run
    $resume=$null
    if (Test-Path -LiteralPath $script:Run) {
        $script:FailureNext='Use Financial Brain - open in Claude if preparation finished; otherwise ask your installer to preserve and review the earlier folder.'
        Resume-Preparation $script:Run $source { param($State) $script:ResumeState=$State }
        $resume=$script:ResumeState
        if ($resume.Prepared) {
            Test-ExpandedPackage $tar (Join-Path $script:Run 'brain-installer-0.4.36.tgz') $script:Run
            Invoke-CheckedNumberedSteps $source ([Math]::Min($resume.First,4)) $Model
            if ($global:LASTEXITCODE -ne 0) { throw 'NUMBERED_FLOW_STOPPED' }
            exit 0
        }
    } else {
        New-Item -ItemType Directory -Path $script:Run | Out-Null
        [IO.File]::WriteAllText((Join-Path $script:Run 'SETUP-OWNED.txt'),'Financial Brain Setup 0.4.36',[Text.UTF8Encoding]::new($false))
        $null=New-Item -ItemType Directory -Path (Join-Path $script:Run 'kit')
        foreach ($name in (@($script:Payload) + @('SHA256SUMS'))) {
            $destination=Join-Path $script:Run $name
            if ($name -ceq 'google-desktop-client.json') { $destination=Join-Path $script:Run 'kit\google-desktop-client.json' }
            Copy-Item -LiteralPath (Join-Path $source $name) -Destination $destination
        }
        Test-ClientFiles $script:Run -AllowRunFiles
    }
    Set-Location -LiteralPath $script:Run
    Set-Step 'archive' 'Step 3 of 6: unpacking the verified kit (about 20 seconds).' 'Keep this folder. Ask your installer to have the downloaded files checked before retrying.'
    $archive = Join-Path $script:Run 'brain-installer-0.4.36.tgz'
    Test-PackageArchive $tar $archive
    if (Test-Path -LiteralPath (Join-Path $script:Run 'package')) {
        if (-not $resume) { throw 'PACKAGE_EXISTS' }
        Test-ExpandedPackage $tar $archive $script:Run
    } else {
        & $tar -xf $archive -C $script:Run
        if ($LASTEXITCODE -ne 0) { $script:NativeExit = $LASTEXITCODE; throw 'EXTRACTION_FAILED' }
    }
    foreach ($required in @('package\brain.mjs', 'package\skills\financial-brain-technician\SKILL.md', 'package\node_modules', 'package\tools\preflight.ps1')) {
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run $required))) { throw 'PACKAGE_INCOMPLETE' }
    }
    Get-ChildItem -LiteralPath (Join-Path $script:Run 'package') -Recurse -File | ForEach-Object { Unblock-File -LiteralPath $_.FullName }
    $brain = Join-Path $script:Run 'package\brain.mjs'
    $version = @(& $node $brain --version 2>$null)
    if ($LASTEXITCODE -ne 0 -or ($version -join "`n").Trim() -cne '0.4.36') { throw 'VERSION_MISMATCH' }
    if (-not $resume -or $resume.PrepareAt -notin @('preflight','tools','shortcut')) {
    Set-Step 'early-screen' 'Step 4 of 6: checking setup readiness (about 10 seconds).' 'Ask your installer to check the computer-readiness result before setup.'
    $screen = @(& $node (Join-Path $script:Run 'pre-session-check.mjs') 2>&1)
    $screenExit = $LASTEXITCODE
    $before = @($screen | Where-Object { [string]$_ -match '^Before setup:' })
    if ($screenExit -ne 0 -or $before.Count -gt 0) {
        $script:NativeExit = $screenExit
        # Keep helper repair guidance only in the installer note, never on screen.
        $next = @($screen | Where-Object { [string]$_ -match '^Next: ' })
        if ($next.Count -gt 0) { $script:FailureNext = ([string]$next[0]).Substring(6) }
        throw 'EARLY_SCREEN'
    }
    }
    if (-not $resume -or $resume.PrepareAt -notin @('tools','shortcut')) {
    Set-Step 'preflight' 'Step 5 of 6: running the product checks (about 2 to 5 minutes).' 'Keep this window open. Ask your installer to review the computer check with technical help before setup.'
    $preflight = @(& $script:PowerShell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $script:Run 'package\tools\preflight.ps1') 2>&1)
    $script:NativeExit = $LASTEXITCODE
    if ($LASTEXITCODE -ne 0 -or @($preflight | Where-Object { [string]$_ -match '^\s*STOP\s' }).Count -gt 0) { throw 'PREFLIGHT_STOP' }
    Write-PreflightAdvisories $preflight
    }
    if (-not $resume -or $resume.PrepareAt -cne 'shortcut') {
    Invoke-ProductTools $claude $node $brain (Join-Path $script:Run 'brain.manifest.json')
    $plan = @(& $node $brain technician (Join-Path $script:Run 'brain.manifest.json') --intent first_brain --json 2>&1)
    $script:NativeExit = $LASTEXITCODE
    if ($LASTEXITCODE -ne 0) { throw 'PLAN_FAILED' }
    $null = ($plan -join "`n") | ConvertFrom-Json

    }
    $callGuide = @'
# Installation call routing
Read the canonical CLAUDE.md created by setup for owner answer rules. Keep it intact.
Read package/skills/financial-brain-technician/SKILL.md from this verified folder.
This is an owner-approved install; no bank setup. Practice uses synthetic files only
and an explicitly approved practice account. Never record private screens.
Number 1 ran tools with first_brain and require-doctor in the interactive console.
Number 2 owns the direct setup with cloudflare-callback, smoke, passkey and verify.
Number 3 connects the supplied one-app Google route; it does not load sources.
Number 4 previews/applies the local Claude connection, then opens a NEW interactive
Claude session here with its first message already supplied. Keep
Default (Claude asks before each change; not automatic).
Use the exact brain.manifest.json beside this note. Never discover a different Brain.
After setup use technician intent existing_this_computer, never first_brain.
For an interrupted setup use number 2's retained choices; do not substitute the
technician Cloudflare run step, which lacks this kit's browser callback flag.
"Connect my approved sources" means explain and review ONLY owner-approved sources.
Check GOOGLE-CONNECTED.txt before proceeding; that local marker is not load proof.
Do not run technician --run google or create another Google app. Number 3 already
used company-google.mjs with the supplied app. Never read google-desktop-client.json,
copy its values, display it, attach it, or ask for its contents in a conversation.
Use the installed skill's normal review/approval gates to enable only the approved
Drive, Gmail and Calendar scopes and roots in this exact manifest. Preserve all other
sources and exclusions. Preview Drive with ingest --from drive --dry-run --json,
Gmail with ingest --from gmail --dry-run, and Calendar with ingest --from calendar
--dry-run, using this package's absolute brain.mjs and the exact manifest each time.
Review each preview and get approval before its real load without preview flags.
Compare a known item from each source with actual accepted/stored/indexed/cited proof.
A connection, exit zero or one loaded source never proves all three sources loaded.
Keep pending sources explicit. No automatic bank connection or source expansion.
Always answer with the best supported figure and all five answer parts: figure and
period; coverage; gaps or double counting; likely estimates and why; how to check.
Keep confidence data-derived; Claude may only lower it. Preserve the canonical
answer guide and explain every sub-100% gap in words and what is missing. A refusal or wrong figure at High blocks acceptance.
The installer keeps control of the number 2 window and answers nonsecret product
questions. For browser sign-in, password, code, account choice, passkey and payment,
announce: "Installer: give control back to your client now." Stop sharing/recording.
The client completes only that private moment, hides it, then allows control back.
Keep all product approval and safety questions. Never answer them automatically.
Never collect credentials, raw logs or private links in chat. Do not raise confidence.
After a later optional answer-model change use number 4 and fully quit/reopen again.
Wait one minute after the final reopen before the first known-answer check.
"check my Brain" and "Help with my Brain" mean the installed skill's read-only
checks first, with explanations and separately approved repairs, no automatic update.
If PASSKEY-LATER.txt is present and PASSKEY-DONE.txt is absent, mention once that
passkey setup is saved for later. Offer to reopen Financial Brain Setup with the
installer when the owner is ready (about 2 minutes). Do not open a private link or
start a device prompt automatically. A deferred passkey is not a failed answer or
load check. Browser owner sign-in and actions needing it remain pending.
'@
    if (-not $env:BRAIN_SETUP_SESSION -and -not (Test-Path -LiteralPath (Join-Path $script:Run 'INSTALL-STEPS.md'))) {
        [IO.File]::WriteAllText((Join-Path $script:Run 'INSTALL-STEPS.md'), $callGuide, [Text.UTF8Encoding]::new($false))
    }
    # Setup writes the canonical answer guide. Do not preempt it with a local CLAUDE.md.
    Set-Step 'shortcut' 'Step 6 of 6: preparing your Start menu shortcuts (about 1 minute).' 'Ask your installer to check both Start menu shortcuts before continuing.'
    Write-FolderShortcut
    Write-SetupShortcut $Model
    [IO.File]::WriteAllText((Join-Path $script:Run 'START-READY.txt'), 'Preparation completed; this is not setup or release acceptance.', [Text.UTF8Encoding]::new($false))
    Invoke-CheckedNumberedSteps $source 2 $Model
    if ($global:LASTEXITCODE -ne 0) { throw 'NUMBERED_FLOW_STOPPED' }
    exit 0
} catch {
    if ($_.Exception.Message -ne 'NUMBERED_FLOW_STOPPED') {
        if ($script:StopReasonLines.Count -eq 0) { Set-StopReason $_.Exception.Message }
        Stop-Launch $script:FailureNext
    }
    exit 1
}
