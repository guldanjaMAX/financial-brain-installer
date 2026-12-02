# Best-effort startup update. No engine or credential commands. Errors keep the current Setup.
[CmdletBinding()]
param([switch]$FunctionsOnly,[string]$CurrentVersion,[string]$WorkRoot,[string]$ResultPath)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
function Assert-SetupUpdatePointer($Pointer) {
    if ($Pointer.version -cnotmatch '^\d{1,5}\.\d{1,5}\.\d{1,5}\.\d{1,5}$' -or
        $Pointer.sha256 -cnotmatch '^[0-9a-f]{64}$' -or (-not ($Pointer.size -is [int] -or $Pointer.size -is [long])) -or
        [long]$Pointer.size -lt 1 -or [long]$Pointer.size -gt 134217728) { throw 'UPDATE_POINTER_INVALID' }
    $version=[Version]$Pointer.version
    $url=[Uri]$Pointer.exe_url
    $expected='/download/FinancialBrainSetup-'+$Pointer.version+'-'+$Pointer.sha256.Substring(0,16)+'.exe'
    if (-not $url.IsAbsoluteUri -or $url.Scheme -cne 'https' -or $url.Host -cne 'financialbrain.ai' -or
        $url.UserInfo -or $url.Port -ne 443 -or $url.Query -or $url.Fragment -or $url.AbsolutePath -cne $expected) { throw 'UPDATE_URL_INVALID' }
}
function Save-SetupUpdate([string]$Url,[string]$Destination,[long]$MaximumBytes) {
    if (-not (Get-Command Initialize-SetupProxy -CommandType Function -ErrorAction SilentlyContinue)) { . (Join-Path $PSScriptRoot 'engine\setup.ps1') -FunctionsOnly }
    Initialize-SetupProxy
    [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
    $uri=[Uri]$Url
    if ($uri.Scheme -cne 'https' -or $uri.Host -cne 'financialbrain.ai' -or $uri.UserInfo -or $uri.Port -ne 443 -or $uri.Query -or $uri.Fragment) { throw 'UPDATE_HOST_INVALID' }
    $request=[Net.HttpWebRequest]::Create($uri)
    [BrainWindowsProxy]::Apply($request)
    $request.AllowAutoRedirect=$false;$request.Timeout=8000;$request.ReadWriteTimeout=8000
    $response=$request.GetResponse()
    try {
        if ([int]$response.StatusCode -ne 200 -or $response.ContentLength -gt $MaximumBytes) { throw 'UPDATE_DOWNLOAD_INVALID' }
        $input=$response.GetResponseStream()
        $output=[IO.File]::Open($Destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try {
            $buffer=New-Object byte[] 65536;[long]$total=0
            $deadline=[Diagnostics.Stopwatch]::StartNew()
            while (($read=$input.Read($buffer,0,$buffer.Length)) -gt 0) {
                $total+=$read
                if ($total -gt $MaximumBytes -or $deadline.Elapsed.TotalSeconds -gt 120) { throw 'UPDATE_DOWNLOAD_LIMIT' }
                $output.Write($buffer,0,$read)
            }
        } finally { $output.Dispose();$input.Dispose() }
    } finally { $response.Close() }
}
function Get-LatestSetupPointer {
    $folder=Join-Path $WorkRoot ('pointer-'+[Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path $folder
    $path=Join-Path $folder 'latest.json'
    Save-SetupUpdate 'https://financialbrain.ai/download/setup-latest.json' $path 16384
    return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
}
function Get-SetupSignatureFacts([string]$Exe) {
    $signature=Get-AuthenticodeSignature -LiteralPath $Exe
    $publisher=''
    if ($signature.SignerCertificate) { $publisher=$signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) }
    return @{status=[string]$signature.Status;publisher=$publisher;timestamp=[bool]$signature.TimeStamperCertificate;
        version=[Diagnostics.FileVersionInfo]::GetVersionInfo($Exe).FileVersion}
}
function Assert-SetupSignatureFacts($Facts,[string]$ExpectedVersion) {
    if ($Facts.status -cne 'Valid' -or $Facts.publisher -cne 'Financial Brain LLC' -or
        -not $Facts.timestamp -or $Facts.version -cne $ExpectedVersion) { throw 'UPDATE_SIGNATURE_INVALID' }
}
function Start-SetupUpdate([string]$Exe) {
    $info=New-Object Diagnostics.ProcessStartInfo
    $info.FileName=$Exe;$info.Arguments='--skip-update';$info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $process=[Diagnostics.Process]::Start($info)
    if ($null -eq $process) { throw 'UPDATE_RELAUNCH_FAILED' }
    $process.Dispose()
    return $true
}
function Invoke-SetupUpdate([string]$CurrentVersion,[string]$DestinationRoot) {
    try {
        $pointer=Get-LatestSetupPointer
        Assert-SetupUpdatePointer $pointer
        if ([Version]$pointer.version -le [Version]$CurrentVersion) { return $false }
        $folder=Join-Path $DestinationRoot ('update-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Directory -Path $folder
        $exe=Join-Path $folder 'Setup.exe'
        Save-SetupUpdate $pointer.exe_url $exe ([long]$pointer.size)
        # Keep a read handle open through verification and process creation to deny substitution.
        $lock=[IO.File]::Open($exe,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        try {
            if ($lock.Length -ne [long]$pointer.size) { throw 'UPDATE_SIZE_INVALID' }
            $sha=[Security.Cryptography.SHA256]::Create()
            try { $hash=([BitConverter]::ToString($sha.ComputeHash($lock))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
            if ($hash -cne $pointer.sha256) { throw 'UPDATE_HASH_INVALID' }
            Assert-SetupSignatureFacts (Get-SetupSignatureFacts $exe) $pointer.version
            return (Start-SetupUpdate $exe)
        } finally { $lock.Dispose() }
    } catch { return $false }
}
if ($FunctionsOnly) { return }
$started=Invoke-SetupUpdate $CurrentVersion $WorkRoot
if ($started) { [IO.File]::WriteAllText($ResultPath,'started',[Text.UTF8Encoding]::new($false)) }
exit 0
