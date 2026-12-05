# Windows PowerShell 5.1. Use the pinned client kit and real Windows tar.
[CmdletBinding()]param(
    [Parameter(Mandatory=$true)][string]$Kit,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$EngineRoot='',
    [string]$Plan='',
    [switch]$Baseline,
    [string]$Child=''
)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (-not $EngineRoot) { $EngineRoot=Join-Path $PSScriptRoot '../source/setup-exe' }

if ($Child) {
    . (Join-Path $EngineRoot 'engine-observer.ps1')
    $env:LOCALAPPDATA=Join-Path $Output 'local'
    $env:USERPROFILE=$Output
    $env:APPDATA=$env:LOCALAPPDATA
    $env:TEMP=[IO.File]::ReadAllText((Join-Path $Output 'temp-path.txt'))
    $env:TMP=$env:TEMP
    $env:BRAIN_SETUP_SESSION=$Output
    $env:BRAIN_NO_WRANGLER_LOGIN='1'
    $script:VisualDiagnosticStage='prepare'
    $windowsTar=Join-Path $env:SystemRoot 'System32/tar.exe'
    function Wait-FixtureKill([string]$Stage) {
        [IO.File]::WriteAllText((Join-Path $Output ($Stage+'.ready')),'ready')
        Start-Sleep -Seconds 120
        throw 'FIXTURE_ENGINE_NOT_KILLED'
    }
    function Invoke-FixtureTar {
        if ($Child -ceq 'kill-extract' -and $args[0] -ceq '-xf') {
            & $windowsTar @args 'package/brain.mjs'
            if ($LASTEXITCODE -ne 0) { throw 'FIXTURE_PARTIAL_EXTRACT_FAILED' }
            Wait-FixtureKill 'extract'
        }
        & $windowsTar @args
    }
    function Invoke-FixturePasskey {
        $checkpoint=Join-Path $script:Run 'fixture-passkey-checkpoint.txt'
        if ($Child -ceq 'kill-passkey') {
            [IO.File]::WriteAllText($checkpoint,'fixture verified enrollment')
            Wait-FixtureKill 'passkey'
        }
        if ($Child -ceq 'resume-passkey' -and [IO.File]::ReadAllText($checkpoint) -cne 'fixture verified enrollment') {
            throw 'FIXTURE_CHECKPOINT_LOST'
        }
        Write-Host 'Fixture reached passkey'
    }
    function Write-VisualEvent($Stage) {}
    function Write-VisualWorkEvent($Stage) {}
    function Invoke-VisualInstalledBrainPreflight {}
    function Invoke-VisualClaudeReadiness {}
    function Show-VisualStop {}
    function Close-SetupControl {}
    & (Get-VisualEngineScript (Join-Path $Kit 'start.ps1')) -SetupConsent
    exit $LASTEXITCODE
}

$Kit=[IO.Path]::GetFullPath($Kit)
$EngineRoot=[IO.Path]::GetFullPath($EngineRoot)
$Output=[IO.Path]::GetFullPath($Output)
if (-not $Plan) { $Plan=Join-Path $EngineRoot 'engine-hooks.json' }
$null=New-Item -ItemType Directory -Path $Output
$fixtureKit=Join-Path $Output 'kit'
Copy-Item -LiteralPath $Kit -Destination $fixtureKit -Recurse
$planObject=Get-Content -LiteralPath $Plan -Raw -Encoding UTF8 | ConvertFrom-Json
$start=$planObject.files.'start.ps1'
function Add-FixtureHook([string]$Kind,[string]$Anchor,[string]$Code) {
    $start.hooks+=@{ id='fixture-offline'; kind=$Kind; anchor=$Anchor; code=$Code; count=1 }
}
Add-FixtureHook after 'function Set-ReadableConsole {' '    return'
Add-FixtureHook forward 'function Initialize-SetupProxy {' 'function Initialize-SetupProxy { return'
Add-FixtureHook forward '    Assert-SetupProxyNode $node' '    # Fixture uses local Node without provider access.'
Add-FixtureHook forward '    $os = Get-CimInstance -ClassName Win32_OperatingSystem' '    $os = @{Version="10.0"}'
Add-FixtureHook forward '    $processors = @(Get-CimInstance -ClassName Win32_Processor)' '    $processors = @(@{Architecture=9})'
Add-FixtureHook forward '    $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)' '    $elevated=$false'
Add-FixtureHook after 'function Find-Claude {' '    return "fixture-claude.exe"'
Add-FixtureHook after '    Ensure-ClaudeSignedIn $claude' '    $tar="Invoke-FixtureTar"'
Add-FixtureHook forward '    $screen = @(& $node (Join-Path $script:Run ''pre-session-check.mjs'') 2>&1)' '    $screen=@(); $global:LASTEXITCODE=0'
Add-FixtureHook forward '    $preflight = @(& $script:PowerShell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $script:Run ''package\tools\preflight.ps1'') 2>&1)' '    $preflight=@(); $global:LASTEXITCODE=0'
Add-FixtureHook forward '    Invoke-ProductTools $claude $node $brain (Join-Path $script:Run ''brain.manifest.json'')' '    # Offline fixture skips installer doctor.'
Add-FixtureHook forward '    $plan = @(& $node $brain technician (Join-Path $script:Run ''brain.manifest.json'') --intent first_brain --json 2>&1)' '    $plan=@("{}"); $global:LASTEXITCODE=0'
Add-FixtureHook forward ('    Write-FolderShortcut'+"`n"+'    Write-SetupShortcut $Model') '    # Offline fixture never writes shortcuts.'
Add-FixtureHook after 'function Invoke-CheckedNumberedSteps([string]$Source,[int]$First,[string]$ClaudeModel) {' '    Invoke-FixturePasskey; $global:LASTEXITCODE=0; return'
Add-FixtureHook after 'function Stop-Launch([string]$Next) {' '    return'

function New-Fixture([string]$Name,[switch]$AliasTemp) {
    $folder=Join-Path $Output $Name
    $temp=Join-Path $folder 'Verification Temp Directory'
    $null=New-Item -ItemType Directory -Path $temp
    $null=New-Item -ItemType Directory -Path (Join-Path $folder 'local')
    if ($AliasTemp) {
        $alias=(New-Object -ComObject Scripting.FileSystemObject).GetFolder($temp).ShortPath
        if ($alias -ieq $temp) { $alias=Join-Path $temp '..\Verification Temp Directory' }
        $temp=$alias
    }
    [IO.File]::WriteAllText((Join-Path $folder 'temp-path.txt'),$temp)
    [IO.File]::WriteAllText((Join-Path $folder 'engine-hooks.json'),($planObject | ConvertTo-Json -Depth 8))
    return $folder
}
function Invoke-Fixture([string]$Folder,[string]$Mode,[string]$KillStage='') {
    $log=Join-Path $Folder ($Mode+'.log')
    $err=Join-Path $Folder ($Mode+'.err')
    $arguments=@('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
        $PSCommandPath,'-Kit',$fixtureKit,'-Output',$Folder,'-EngineRoot',$EngineRoot,'-Child',$Mode)
    $quoted=($arguments | ForEach-Object { '"'+$_+'"' }) -join ' '
    $engine=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $quoted -WindowStyle Hidden -PassThru -RedirectStandardOutput $log -RedirectStandardError $err
    try {
        $null=$engine.Handle
        if ($KillStage) {
            $marker=Join-Path $Folder ($KillStage+'.ready')
            $timer=[Diagnostics.Stopwatch]::StartNew()
            while (-not (Test-Path -LiteralPath $marker) -and -not $engine.HasExited -and $timer.Elapsed.TotalSeconds -lt 90) {
                Start-Sleep -Milliseconds 50
            }
            if (-not (Test-Path -LiteralPath $marker) -or $engine.HasExited) {
                throw "Engine did not reach the $KillStage kill point. See $log and $err."
            }
            $engine.Kill()
        }
        if (-not $engine.WaitForExit(90000)) { throw "Engine timed out. See $log and $err." }
        return @{ Exit=$engine.ExitCode; Log=[IO.File]::ReadAllText($log) }
    } finally {
        if (-not $engine.HasExited) { $engine.Kill(); $engine.WaitForExit() }
        $engine.Dispose()
    }
}
function Assert-Retry($Result,[string]$Name,[string]$Red) {
    if ($Baseline) {
        if ($Result.Exit -ne 1 -or $Result.Log -cnotmatch $Red) { throw "Wrong baseline result for ${Name}. Exit $($Result.Exit). $($Result.Log)" }
        Write-Host ("REPRO $Name " + $Matches[0])
    } else {
        if ($Result.Exit -ne 0 -or $Result.Log -cnotmatch 'Fixture reached passkey' -or $Result.Log -match 'bundle-integrity') {
            throw "Retry failed for $Name"
        }
        Write-Host "PASS $Name"
    }
}
$extract=New-Fixture 'extract'
$null=Invoke-Fixture $extract 'kill-extract' 'extract'
if ($Baseline) {
    Assert-Retry (Invoke-Fixture $extract 'retry-extract') 'engine kill during extraction' 'PACKAGE_INCOMPLETE'
} else {
    $parent=Join-Path $extract 'local/FinancialBrainClient'
    $stages=@(Get-ChildItem -LiteralPath $parent -Directory -Filter 'stage-*')
    if ($stages.Count -ne 1 -or (Test-Path -LiteralPath (Join-Path $parent '0436/package'))) { throw 'Interrupted extraction was published' }
    $partial=Join-Path $stages[0].FullName 'package/brain.mjs'
    $lock=[IO.File]::Open($partial,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)
    try { Assert-Retry (Invoke-Fixture $extract 'retry-extract') 'engine kill during extraction with a locked leftover' 'PACKAGE_INCOMPLETE' }
    finally { $lock.Dispose() }
}

$passkey=New-Fixture 'passkey' -AliasTemp
$null=Invoke-Fixture $passkey 'kill-passkey' 'passkey'
Assert-Retry (Invoke-Fixture $passkey 'resume-passkey') 'engine kill at passkey with aliased TEMP' 'Engine error start\.ps1:584 CHECKSUM_MISMATCH'

$tamper=New-Fixture 'tamper'
$control=Invoke-Fixture $tamper 'clean'
if ($control.Exit -ne 0 -or $control.Log -cnotmatch 'Fixture reached passkey') { throw 'Tamper control did not prepare' }
$package=Join-Path $tamper 'local/FinancialBrainClient/0436/package/brain.mjs'
$original=[IO.File]::ReadAllBytes($package)
[IO.File]::AppendAllText($package,'// synthetic tamper')
$result=Invoke-Fixture $tamper 'tampered-package'
if ($result.Exit -ne 1 -or $result.Log -cnotmatch 'CHECKSUM_MISMATCH' -or $result.Log -match 'Fixture reached passkey') { throw 'Tampered runtime was accepted' }
Write-Host 'PASS changed expanded runtime is rejected'
[IO.File]::WriteAllBytes($package,$original)
$archivePath=Join-Path $tamper 'local/FinancialBrainClient/0436/brain-installer-0.4.36.tgz'
[IO.File]::AppendAllText($archivePath,'tamper')
$result=Invoke-Fixture $tamper 'tampered-archive'
if ($result.Exit -ne 1 -or $result.Log -cnotmatch 'CHECKSUM_MISMATCH' -or $result.Log -match 'Fixture reached passkey') { throw 'Tampered kit archive was accepted' }
Write-Host 'PASS changed saved kit archive is rejected'

if (-not $Baseline) {
    function New-LegacyPartial([string]$Name,[switch]$Changed) {
        $folder=New-Fixture $Name
        $parent=Join-Path $folder 'local/FinancialBrainClient'
        $null=New-Item -ItemType Directory -Path $parent
        $run=Join-Path $parent '0436'
        Copy-Item -LiteralPath $fixtureKit -Destination $run -Recurse
        [IO.File]::WriteAllText((Join-Path $run 'SETUP-OWNED.txt'),'Financial Brain Setup 0.4.36')
        $null=New-Item -ItemType Directory -Path (Join-Path $run 'kit')
        Move-Item -LiteralPath (Join-Path $run 'google-desktop-client.json') -Destination (Join-Path $run 'kit/google-desktop-client.json')
        $null=New-Item -ItemType Directory -Path (Join-Path $run 'package')
        $partial=Join-Path $run 'package/brain.mjs'
        $bytes=[byte[]]$original[0..127]
        if ($Changed) { $bytes[0]=$bytes[0] -bxor 1 }
        [IO.File]::WriteAllBytes($partial,$bytes)
        return $folder
    }
    $legacy=New-LegacyPartial 'legacy'
    Assert-Retry (Invoke-Fixture $legacy 'legacy-partial') 'in-place extraction leftover from earlier Setup' 'PACKAGE_INCOMPLETE'
    $legacyChanged=New-LegacyPartial 'legacy-changed' -Changed
    $result=Invoke-Fixture $legacyChanged 'legacy-tampered'
    if ($result.Exit -ne 1 -or $result.Log -cnotmatch 'CHECKSUM_MISMATCH' -or $result.Log -match 'Fixture reached passkey') {
        throw 'Changed bytes in older partial runtime were accepted'
    }
    Write-Host 'PASS changed bytes in earlier partial runtime are rejected'
}
