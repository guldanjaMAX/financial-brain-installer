# Offline Windows PowerShell 5.1. Synthetic proxy settings and a loopback proxy only.
# No browser, Brain command, vendor request, Windows credentials or system proxy mutation.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$scratch=[IO.Directory]::CreateDirectory((Join-Path $Output 'home')).FullName
$env:HOME=$scratch;$env:USERPROFILE=$scratch;$env:LOCALAPPDATA=$scratch;$env:APPDATA=$scratch
$env:TEMP=$scratch;$env:TMP=$scratch;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
. (Join-Path $source 'engine/setup.ps1') -FunctionsOnly
Import-SetupProxy
$script:passed=0
function Check([bool]$Value,[string]$Name) { if (-not $Value) { throw ('PROXY_TEST_'+$Name) };$script:passed++;Write-Output ('PASS '+$Name) }
$none=[BrainWindowsProxy]::WindowsPlan($null,$null)
Check (-not $none.Configured) 'no-proxy-decision'
$manual=[BrainWindowsProxy]::WindowsPlan('proxy.fixture.invalid:8181','*.example.invalid;exact.invalid')
Check ($manual.Http -ceq 'http://proxy.fixture.invalid:8181' -and $manual.Https -ceq $manual.Http) 'wininet-manual'
Check ($manual.Bypass -ceq 'localhost,127.0.0.1,[::1],*.example.invalid,exact.invalid') 'bypass-and-callbacks'
$split=[BrainWindowsProxy]::WindowsPlan('http=http.fixture.invalid:8080;https=https.fixture.invalid:8181',$null)
Check ($split.Http -ceq 'http://http.fixture.invalid:8080' -and $split.Https -ceq 'http://https.fixture.invalid:8181') 'protocol-specific-proxies'
$script:resolutions=0
$direct=[Func[Uri,Uri]] { param($target) $script:resolutions++;return $target }
$win=[BrainWindowsProxy]::Select($null,$null,$null,$false,'winhttp.fixture.invalid:8181',$null,$direct)
Check ($win.Https -ceq 'http://winhttp.fixture.invalid:8181' -and $script:resolutions -eq 0) 'winhttp-fallback-real-selector'
$noWpad=[BrainWindowsProxy]::Select($null,$null,$null,$true,$null,$null,$direct)
Check (-not $noWpad.Configured -and $script:resolutions -eq 7) 'default-wpad-direct-control'
$script:resolutions=0
$automatic=[Func[Uri,Uri]] { param($target) $script:resolutions++;return [Uri]'http://automatic.fixture.invalid:8181' }
$caught=$null
try { $null=[BrainWindowsProxy]::Select($null,$null,$null,$true,$null,$null,$automatic) } catch { $caught=[BrainWindowsProxy]::Code($_.Exception) }
Check ($caught -ceq 'PROXY_AUTOMATIC' -and $script:resolutions -eq 1) 'wpad-route-reached-and-specific-stop'
$caught=$null
try { $null=[BrainWindowsProxy]::Select($null,$null,'https://pac.fixture.invalid/proxy.pac',$false,$null,$null,$direct) } catch { $caught=[BrainWindowsProxy]::Code($_.Exception) }
Check ($caught -ceq 'PROXY_AUTOMATIC') 'explicit-pac-specific-stop'
foreach ($case in @(@('http://user:password@proxy.fixture.invalid:8181','PROXY_AUTH_REQUIRED'),@('socks://proxy.fixture.invalid:8181','PROXY_CONFIGURATION'),@('http://proxy.fixture.invalid/private','PROXY_CONFIGURATION'))) {
    $caught=$null
    try { $null=[BrainWindowsProxy]::Plan($case[0],$case[0],$null) } catch { $caught=[BrainWindowsProxy]::Code($_.Exception) }
    Check ($caught -ceq $case[1]) ('sanitized-rejection-'+$script:passed)
}
$caught=$null
try { $null=[BrainWindowsProxy]::WindowsPlan('proxy.fixture.invalid:8181','<local>') } catch { $caught=[BrainWindowsProxy]::Code($_.Exception) }
Check ($caught -ceq 'PROXY_CONFIGURATION') 'unrepresentable-bypass-specific-stop'
$fixture=@'
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
public sealed class OfflineProxyFixture : IDisposable {
    private readonly TcpListener listener;
    private readonly Thread worker;
    public int Requests;
    public bool ConnectReached, CredentialHeader;
    public readonly int Port;
    public OfflineProxyFixture() {
        listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
        Port = ((IPEndPoint)listener.LocalEndpoint).Port;
        worker = new Thread(Run); worker.IsBackground = true; worker.Start();
    }
    private void Run() {
        try {
            for (int i = 0; i < 2; i++) using (TcpClient client = listener.AcceptTcpClient()) {
                client.ReceiveTimeout = 5000;
                using (NetworkStream stream = client.GetStream()) {
                    var header = new StringBuilder();
                    while (header.Length < 32768 && !header.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal)) {
                        int next = stream.ReadByte(); if (next < 0) break; header.Append((char)next);
                    }
                    Interlocked.Increment(ref Requests);
                    ConnectReached |= header.ToString().StartsWith("CONNECT ", StringComparison.Ordinal);
                    CredentialHeader |= header.ToString().IndexOf("Proxy-Authorization:", StringComparison.OrdinalIgnoreCase) >= 0;
                    string reply = i == 0 ? "HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nfixture" :
                        "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Negotiate\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    byte[] bytes = Encoding.ASCII.GetBytes(reply); stream.Write(bytes, 0, bytes.Length);
                }
            }
        } catch (SocketException) { } catch (IOException) { }
    }
    public void Dispose() { listener.Stop(); if (!worker.Join(6000)) throw new Exception("FIXTURE_THREAD_DID_NOT_STOP"); }
}
'@
$null=Add-Type -TypeDefinition $fixture
$proxy=[OfflineProxyFixture]::new()
try {
    $address='http://127.0.0.1:'+$proxy.Port
    $env:BRAIN_SETUP_PROXY='v1';$env:HTTP_PROXY=$address;$env:HTTPS_PROXY=$address;$env:NO_PROXY='localhost,127.0.0.1,[::1],.example.invalid'
    Initialize-SetupProxy
    Check ($env:NODE_USE_ENV_PROXY -ceq '1' -and $env:npm_config_https_proxy -ceq $address) 'prepared-node-npm-child-environment'
    $request=[Net.HttpWebRequest]::Create('http://target.fixture.invalid/fixture')
    [BrainWindowsProxy]::Apply($request);$request.KeepAlive=$false;$request.Timeout=5000
    $response=$request.GetResponse()
    try { $reader=[IO.StreamReader]::new($response.GetResponseStream());try { $text=$reader.ReadToEnd() } finally { $reader.Dispose() } } finally { $response.Close() }
    Check ($text -ceq 'fixture' -and $proxy.Requests -eq 1) 'native-http-actually-used-fake-proxy'
    $local=[Uri]'http://localhost:8976/callback';$bypass=[Uri]'https://child.example.invalid/fixture'
    Check ($request.Proxy.GetProxy($local) -eq $local -and $request.Proxy.GetProxy($bypass) -eq $bypass) 'native-proxy-bypass-decision'
    $file=Join-Path $Output 'must-not-exist.bin';$caught=$null
    try { Save-Https 'https://nodejs.org/fixture' $file @('nodejs.org') } catch { $caught=$_.Exception.Message }
    Check ($caught -ceq 'PROXY_AUTH_REQUIRED' -and $proxy.Requests -eq 2 -and $proxy.ConnectReached -and -not (Test-Path -LiteralPath $file)) 'real-download-407-decision-no-file'
    Check (-not $proxy.CredentialHeader -and $null -eq $request.Proxy.Credentials) 'never-used-windows-proxy-credentials'
    Check ($script:Next.Contains('NTLM/Kerberos') -and -not $script:Next.Contains($address)) 'specific-sanitized-it-action'
} finally { $proxy.Dispose() }
Write-Output ('SUMMARY '+$script:passed+'/'+$script:passed+' passed')
