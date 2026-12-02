# Offline Windows PowerShell 5.1: real kit stage, synthetic checkpoints and
# explicit product/approval call logs. No engine, CLI, browser or credentials.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,
      [Parameter(Mandatory=$true)][string]$Kit,
      [Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root);$Kit=[IO.Path]::GetFullPath($Kit);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FRESH_SCRATCH_REQUIRED' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:TMPDIR=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_SETUP_SESSION=$null
. (Join-Path $Root 'source/setup-exe/setup-control.ps1')
. (Join-Path $Kit 'steps.ps1') -StepsFunctionsOnly
$env:BRAIN_SETUP_SESSION='offline-stage-fixture'
$script:Run=$Output;$script:Manifest=Join-Path $Output 'brain.manifest.json'
$statePath=Join-Path $Output 'CREATE-STARTED.json'
[IO.File]::WriteAllText($statePath,'{}')
$script:checks=0
function Check([bool]$Condition,[string]$Name) {
    if (-not $Condition) { throw ('ASSERT_'+$Name) }
    $script:checks++;Write-Output ('PASS '+$Name)
}
function New-TestState {
    return @{schema=2;build='fixture';arguments=@('setup',$script:Manifest,'--cloudflare-callback','--cloudflare-account','create')
        choices=@{schema=2;revision=1;displayName='Sample Brain';slug='sample';ocr=$false;folderSelection=@{mode='skip'};answerModel='built-in'}
        choicesDigest=('d'*64);folderIdentity=$null;identity=@{accountId=('a'*32);manifestIdentity=$null}}
}
# All external decisions are intercepted before the real stage is invoked.
function Get-ProductPlan { $script:planCalls++;throw 'PLAN_MUST_NOT_RUN_FOR_INTERRUPTED_CREATION' }
function Read-SetupSavedState { $script:readCalls++;return $script:saved }
function Get-SetupSavedFolder {
    $script:folderCalls++
    if ($script:mode -ceq 'folder-changed') { throw 'SETUP_FOLDER_CHANGED' }
    return ''
}
function Get-SetupReviewedChoices {
    $script:reviewCalls++;$fresh=New-TestState
    if ($script:mode -ceq 'name-changed') { $fresh.choices.displayName='Another Brain' }
    return $fresh
}
function Invoke-SetupCommand {
    param([string[]]$Arguments)
    $script:createCalls++
    if ($Arguments[1] -cne $script:Manifest) { throw 'WRONG_MANIFEST' }
    if ($script:mode -ceq 'interrupted-again') { throw 'PRODUCT_STEP_FAILED' }
}
function Invoke-InstallerKitOperation {
    param([string]$Operation,$InputData)
    $script:statusCalls++
    if ($Operation -cne 'creation-status') { throw 'WRONG_OPERATION' }
    return @{status=$(if ($script:mode -cin @('pending','name-changed','interrupted-again')) { 'pending' } else { 'verified' })
        accountId=('a'*32);manifestIdentity=('c'*64)}
}
function Save-SetupRecord { param($Path,$State,[switch]$Replace) $script:saveCalls++ }
function Save-Stage { param([string]$Name) $script:markers.Add($Name) }
function Finish-Creation { $script:finishCalls++ }
foreach ($case in @('incomplete','completed','pending','folder-changed','name-changed','interrupted-again')) {
    $script:mode=$case;$script:saved=New-TestState
    $script:planCalls=0;$script:readCalls=0;$script:folderCalls=0;$script:reviewCalls=0
    $script:createCalls=0;$script:statusCalls=0;$script:saveCalls=0;$script:finishCalls=0
    $script:markers=New-Object 'System.Collections.Generic.List[string]'
    if ($case -ceq 'completed') { $script:saved.identity.manifestIdentity=('c'*64) }
    $failure=$null
    try { Invoke-VisualCreationStage $statePath } catch { $failure=$_.Exception.Message }
    Check ($script:readCalls -ge 1 -and $script:folderCalls -eq 1) ($case+'-actual-stage-reached-saved-checkpoint-and-folder')
    Check ($script:planCalls -eq 0) ($case+'-incomplete-plan-stub-not-invoked')
    if ($case -cin @('incomplete','completed')) {
        Check ($null -eq $failure -and $script:statusCalls -eq 1 -and $script:finishCalls -eq 1) ($case+'-status-reached-and-finish-continued')
        Check ($script:createCalls -eq 0) ($case+'-verified-creation-needs-no-create-child')
        Check ($script:markers.Count -eq 1 -and $script:markers[0] -ceq 'CREATE-DONE.txt') ($case+'-only-creation-marker-written')
    } else {
        $expected=switch ($case) {'pending' {'SETUP_CREATION_UNVERIFIED'} 'folder-changed' {'SETUP_FOLDER_CHANGED'} 'name-changed' {'SETUP_CHOICES_CHANGED'} default {'PRODUCT_STEP_FAILED'}}
        Check ($failure -ceq $expected) ($case+'-specific-stop')
        Check ($script:markers.Count -eq 0 -and $script:finishCalls -eq 0) ($case+'-no-false-completion')
        Check ($script:createCalls -eq $(if ($case -cin @('pending','interrupted-again')) {1} else {0})) ($case+'-decision-has-exact-create-count')
    }
}
Write-Output ('PASS '+$script:checks+'/'+$script:checks+' creation stage checks; no external actions')
