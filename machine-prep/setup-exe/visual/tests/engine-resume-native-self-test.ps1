# Native Windows PowerShell 5.1. Launches only a local synthetic engine and pinned kit functions.
[CmdletBinding()]param(
    [string]$Root='',
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Kit=''
)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
$Root=[IO.Path]::GetFullPath($Root)
$Output=[IO.Path]::GetFullPath($Output)
if (-not $Kit) { $Kit=Join-Path $Root 'tests/fixtures/engine' }
$Kit=[IO.Path]::GetFullPath($Kit)
$source=Join-Path $Root 'source/setup-exe'
$null=New-Item -ItemType Directory -Path $Output
$env:TEMP=$Output;$env:TMP=$Output
$utf8=[Text.UTF8Encoding]::new($false)
@'
$ErrorActionPreference='Stop'
$source=$env:BRAIN_SETUP_SESSION
$kit=$env:INSTENGINE_FIXTURE_KIT
$mode=$env:INSTENGINE_FIXTURE_MODE
$attemptNumber=$env:INSTENGINE_FIXTURE_ATTEMPT
. (Join-Path $source 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $kit 'start.ps1')) -FunctionsOnly
. (Get-VisualEngineScript (Join-Path $kit 'steps.ps1')) -StepsFunctionsOnly
. (Join-Path $source 'visual-bridge.ps1')
$script:Run=$env:INSTENGINE_FIXTURE_RUN
$script:Reached=[Collections.Generic.List[string]]::new()
$script:SetupSavedState=@{identity=@{accountId=('a'*32)};choices=@{revision=1;answerModel='built-in'}}
$hostname='brain.example.invalid'
$attempt=@{hostname=$hostname;accountId=('a'*32);attempt=('a'*24)}
$newAttempt=@{hostname=$hostname;accountId=('a'*32);attempt=('b'*24)}
$verified=@{status='verified';attempt=$attempt;receipt=@{rpId=$hostname;attempt=$attempt.attempt
    enrollment='verified';testSignIn='verified';expiresAt=4102444800000L}}
$checkpoint=Join-Path $script:Run 'SETUP-PASSKEY-ATTEMPT.json'
$saveStage=(Get-Command Save-Stage).ScriptBlock
function Write-VisualEvent($Stage) {
    $script:VisualDiagnosticStage=if ($mode -ceq 'twice-other-stage') { 'create' } else { $Stage }
    [Console]::Out.WriteLine('Engine stage '+$script:VisualDiagnosticStage)
    [Console]::Error.WriteLine('Engine error setup.ps1:12 ParseError')
    [Console]::Out.WriteLine('token=fake-secret owner@example.invalid')
    [Console]::Error.WriteLine('accountId=0123456789abcdef0123456789abcdef')
    [Console]::Error.WriteLine('Engine product-stop verify FAKE_TOKEN_STDERR 7')
}
function Get-ProductPlan($Intent) {
    return @{manifest=@{final_hostname=$hostname;final_hostname_invalid=$false;record_state='provisioned'}}
}
function Confirm-SetupAction { return $true }
function Invoke-VisualAnswerSetup($Identity,[string]$Preference) {
    Complete-SetupModel $Preference { throw 'FIXTURE_UNEXPECTED_PAID_MODEL' }
}
function Request-SetupAnswer($Key) {
    if ($Key -cne 'passkey.choice') { throw 'FIXTURE_UNEXPECTED_PROMPT' }
    [IO.File]::AppendAllText((Join-Path $script:Run ('prompt-'+$attemptNumber)), "passkey-choice" + [Environment]::NewLine)
    return @{action='open'}
}
function Wait-ForInjectedKill {
    if (Test-Path -LiteralPath (Join-Path $script:Run 'PASSKEY-DONE.txt')) { throw 'FIXTURE_KILL_TOO_LATE' }
    [IO.File]::WriteAllText((Join-Path $script:Run ('kill-'+$attemptNumber)),'ready')
    Start-Sleep -Seconds 60
    throw 'FIXTURE_ENGINE_NOT_KILLED'
}
function Save-Stage([string]$Name) {
    if ($mode -ceq 'during-proof-commit' -and $attemptNumber -ceq '1' -and $Name -clike 'PASSKEY-DONE.*.tmp') {
        [IO.File]::WriteAllText((Join-Path $script:Run $Name),'partial fixture marker')
        Wait-ForInjectedKill
    }
    & $saveStage $Name
}
function Invoke-InstallerKitOperation($Operation,$Context) {
    if ($Operation -ceq 'stage-status' -and $Context.stage -ceq 'passkey') {
        if ($mode -ceq 'typed-stop') { [Console]::Out.WriteLine('Engine stop passkey provider-failed -') }
        if (($attemptNumber -ceq '1' -and $mode -cin @('before-prompt','incomplete','typed-stop')) -or
            ($attemptNumber -cin @('1','2') -and $mode -cin @('twice','twice-other-stage'))) {
            Wait-ForInjectedKill
        }
        if (Test-Path -LiteralPath (Join-Path $script:Run 'verified-by-provider.fixture')) { return $verified }
        return @{status='pending'}
    }
    if ($Operation -ceq 'passkey-start') {
        if ($attemptNumber -ceq '1') {
            [IO.File]::WriteAllText($checkpoint, 'fixture old attempt')
            if ($mode -cin @('verified','during-proof-commit')) {
                [IO.File]::WriteAllText((Join-Path $script:Run 'verified-by-provider.fixture'),'verified')
            }
            if ($mode -ceq 'during-proof-commit') { return $verified }
            if ($mode -ceq 'during-wait') {
                # Like the numbered product CLI, this job child uses redirected handles.
                # Its outstanding proof wait outlives an attached-engine-only kill.
                $info=[Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'powershell.exe'),
                    '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds 60"')
                $info.UseShellExecute=$false
                $info.CreateNoWindow=$true
                $info.RedirectStandardInput=$true
                $info.RedirectStandardOutput=$true
                $info.RedirectStandardError=$true
                $child=[Diagnostics.Process]::Start($info)
                $child.Dispose()
            }
            if ($mode -ceq 'after-creation-before-proof') {
                [IO.File]::WriteAllText((Join-Path $script:Run 'partial-provider.fixture'),'enrolled; test sign-in pending')
            }
            Wait-ForInjectedKill
        }
        if (Test-Path -LiteralPath $checkpoint) { throw 'FIXTURE_STALE_ATTEMPT_REUSED' }
        return @{status='verified';attempt=$newAttempt;receipt=@{rpId=$hostname;attempt=$newAttempt.attempt
            enrollment='verified';testSignIn='verified';expiresAt=4102444800000L}}
    }
    throw 'FIXTURE_UNEXPECTED_PROVIDER_OPERATION'
}
try {
    if ($attemptNumber -cne '1') { $null=Get-PasskeyState $script:Run }
    Finish-VisualCreation
}
catch {
    [IO.File]::WriteAllText((Join-Path $script:Run 'fixture-error.txt'),$_.Exception.Message)
    [Console]::Error.WriteLine('Unexpected synthetic engine failure.')
    exit 1
}
[IO.File]::WriteAllText((Join-Path $script:Run 'finish.fixture'),'passed passkey and model')
exit 0
'@ | Set-Content -LiteralPath (Join-Path $Output 'setup.ps1') -Encoding UTF8
# Preflight files satisfy the host checks. The synthetic child loads neither file.
foreach ($relative in @('setup-control.ps1','contracts/setup-control-v2.json','VisualHost.dll')) {
    $target=Join-Path $Output $relative
    $null=New-Item -ItemType Directory -Path (Split-Path $target -Parent) -Force
    [IO.File]::WriteAllText($target,'fixture',$utf8)
}
. (Join-Path $PSScriptRoot 'fixtures/native-source-block.ps1')
$hostSource=[IO.File]::ReadAllText((Join-Path $source 'VisualHost.cs'))
$native=[IO.File]::ReadAllText((Join-Path $source 'NativeRecovery.cs'))
$fixture=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures/engine-resume-native.cs'))
$fixture=$fixture.Replace('__OWNERSHIP__',(Get-NativeSourceBlock $native 'internal sealed class HostOwnership'))
$fixture=$fixture.Replace('__PROGRESS__',(Get-NativeSourceBlock $native 'internal static class NativeSetupProgress'))
$fixture=$fixture.Replace('__START_ENGINE__',(Get-NativeSourceBlock $hostSource '    private async Task StartEngine('))
$fixture=$fixture.Replace('__CAN_RESUME__',(Get-NativeSourceBlock $hostSource '    private async Task<bool> CanResumeEngineExit('))
$fixturePath=Join-Path $Output 'engine-resume-native.cs'
[IO.File]::WriteAllText($fixturePath,$fixture,$utf8)
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$dll=Join-Path $Output 'engine-resume-native.dll'
& $compiler /nologo /warn:0 /target:library ('/out:'+$dll) /reference:System.Web.Extensions.dll $fixturePath (Join-Path $source 'ConPtyEngine.cs') (Join-Path $source 'SetupHelp.cs')
if ($LASTEXITCODE -ne 0) { throw 'RESUME_HARNESS_COMPILE' }
$null=[Reflection.Assembly]::LoadFrom($dll)
[EngineResumeProbe]::Run($Output,$Kit,$source)
