# Offline Windows PowerShell 5.1. Executes the real kit stage and Save-Stage;
# intercepts product/consent children before launch. Output contains fixtures only.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,
      [Parameter(Mandatory=$true)][string]$Kit,
      [Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FRESH_SCRATCH_REQUIRED' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:TMPDIR=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_SETUP_SESSION=$null
. (Join-Path $Root 'source/setup-exe/setup-control.ps1')
. (Join-Path $Kit 'steps.ps1') -StepsFunctionsOnly
$env:BRAIN_SETUP_SESSION='offline-creation-fixture'
$script:Run=$Output;$script:Manifest=Join-Path $Output 'brain.manifest.json'
$statePath=Join-Path $Output 'CREATE-STARTED.json'
[IO.File]::WriteAllText($statePath,'{}')
$script:checks=0
function Check([bool]$Condition,[string]$Name) {
    if (-not $Condition) { throw ('ASSERT_'+$Name) }
    $script:checks++;Write-Output ('PASS '+$Name)
}
function New-TestState {
    $state=@{schema=2;build='fixture';arguments=@('setup',$script:Manifest,'--cloudflare-callback','--cloudflare-account','create')
        choices=@{schema=2;revision=1;displayName='Sample Brain';slug='sample';ocr=$false;folderSelection=@{mode='skip'};answerModel='built-in'}
        choicesDigest=('d'*64);folderIdentity=$null;identity=@{accountId=('a'*32);manifestIdentity=$null}}
    if ($script:mode -ceq 'folder-handle') {
        $state.choices.folderSelection=@{mode='selected';selectionId=('1'*32)}
        $state.folderIdentity=('a'*64)
        $state.arguments+=@('--path',(Join-Path $Output 'selected'))
    }
    return $state
}
function Get-ProductPlan {
    $script:calls.Add('plan')
    if ($script:mode -ceq 'address') { return @{manifest=@{final_hostname='sample.example.invalid';final_hostname_invalid=$false;record_state='provisioned'}} }
    throw 'PLAN_MUST_NOT_RUN'
}
function Read-SetupSavedState {
    $script:calls.Add('read')
    if ($script:mode -ceq 'invalid') { throw 'SAVED_COMMAND_INVALID' }
    return $script:saved
}
function Get-SetupSavedFolder {
    $script:calls.Add('folder')
    if ($script:mode -ceq 'folder-changed') { throw 'SETUP_FOLDER_CHANGED' }
    return ''
}
function Get-SetupReviewedChoices {
    $script:calls.Add('review');$fresh=New-TestState
    if ($script:mode -ceq 'folder-handle') { $fresh.choices.folderSelection.selectionId=('2'*32) }
    return $fresh
}
function Invoke-SetupCommand {
    param([string[]]$Arguments)
    $script:calls.Add('create')
    if ($Arguments[1] -cne $script:Manifest) { throw 'WRONG_MANIFEST' }
}
function Invoke-InstallerKitOperation {
    param([string]$Operation,$InputData)
    if ($script:mode -ceq 'address' -and $Operation -ceq 'stage-status') {
        $script:calls.Add('address-status');return @{status='pending'}
    }
    $script:calls.Add('status')
    if ($Operation -cne 'creation-status' -or $InputData.accountId -cne ('a'*32) -or $InputData.choicesDigest -cne ('d'*64)) { throw 'WRONG_STATUS_BINDING' }
    if ($script:mode -ceq 'transport' -and -not $script:calls.Contains('create')) { throw 'SETUP_PRODUCT_OPERATION_STOPPED' }
    if ($script:mode -cin @('pending','folder-handle') -and -not $script:calls.Contains('create')) { return @{status='pending'} }
    if ($script:mode -ceq 'still-pending') { return @{status='pending'} }
    return @{status='verified';accountId=('a'*32);manifestIdentity=('c'*64)}
}
function Confirm-SetupAction {
    param($Key,$Context,$Revision,$Binding)
    if ($script:mode -cne 'address' -or $Key -cne 'host.approve') { throw 'UNEXPECTED_APPROVAL' }
    $script:calls.Add('address-prompt');$script:addressContext=$Context;$script:addressRevision=$Revision
    throw 'ADDRESS_PROMPT_REACHED'
}
function Save-SetupRecord { param($Path,$State,[switch]$Replace) $script:calls.Add('save') }
function Finish-Creation { $script:calls.Add('finish') }
foreach ($case in @('finished-child','completed-checkpoint','pending','transport','folder-handle','still-pending','invalid','folder-changed')) {
    $script:mode=$case;$script:saved=New-TestState
    if ($case -ceq 'completed-checkpoint') { $script:saved.identity.manifestIdentity=('c'*64) }
    $script:calls=New-Object 'System.Collections.Generic.List[string]'
    $done=Join-Path $Output 'CREATE-DONE.txt'
    if (Test-Path -LiteralPath $done) { Remove-Item -LiteralPath $done }
    $failure=$null
    try { Invoke-VisualCreationStage $statePath } catch { $failure=$_.Exception.Message }
    Check ($script:calls.Contains('read')) ($case+'-actual-saved-decision-reached')
    Check (-not $script:calls.Contains('plan')) ($case+'-no-inspection-stub')
    if ($case -cin @('invalid','folder-changed','still-pending')) {
        $expected=switch ($case) { 'invalid' {'SAVED_COMMAND_INVALID'} 'folder-changed' {'SETUP_FOLDER_CHANGED'} default {'SETUP_CREATION_UNVERIFIED'} }
        Check ($failure -ceq $expected) ($case+'-specific-failure')
        Check (-not (Test-Path -LiteralPath $done) -and -not $script:calls.Contains('finish')) ($case+'-no-false-marker')
        if ($case -ceq 'still-pending') { Check ($script:calls.Contains('create') -and $script:calls.Contains('status')) 'pending-fallback-reached-creation-and-readback' }
    } else {
        Check ($null -eq $failure -and $script:calls.Contains('status') -and $script:calls.Contains('finish')) ($case+'-proof-and-next-stage-reached')
        Check ((Get-Content -LiteralPath $done -Raw) -ceq 'This stage returned exit zero; live acceptance is separate.') ($case+'-normal-marker-bytes')
        Check ($script:calls.Contains('create') -eq ($case -cin @('pending','transport','folder-handle'))) ($case+'-exact-fallback-decision')
        Check (-not (Test-Path -LiteralPath (Join-Path $Output 'SMOKE-DONE.txt'))) ($case+'-later-stage-not-marked')
    }
}
$script:mode='address';$script:saved=New-TestState
$script:saved.identity.manifestIdentity=('c'*64)
$script:SetupSavedState=$script:saved;$script:SetupSavedChoices=$script:saved.choices
$script:calls=New-Object 'System.Collections.Generic.List[string]'
$failure=$null
try { Finish-VisualCreation } catch { $failure=$_.Exception.Message }
Check ($failure -ceq 'ADDRESS_PROMPT_REACHED' -and $script:calls.Contains('address-status') -and $script:calls.Contains('address-prompt')) 'actual-next-stage-address-decision-reached'
Check ($script:addressContext.accountId -ceq ('a'*32) -and $script:addressContext.hostname -ceq 'sample.example.invalid' -and $script:addressRevision -eq 1) 'next-stage-keeps-saved-account-host-revision'
Check ($script:addressContext.planDigest -ceq 'fb24fcc20ff7582a06144f1a72ff89091c1b71d2435ea14c6debe8ad83edbb7a') 'next-stage-canonical-plan-digest-matches-product-contract'
Write-Output ('PASS '+$script:checks+'/'+$script:checks+' offline creation checks')
