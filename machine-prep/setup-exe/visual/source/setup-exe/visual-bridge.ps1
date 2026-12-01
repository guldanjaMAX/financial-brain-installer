# Structured progress only. Never pass product output, account details, links or errors here.
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'setup-control.ps1')
$script:VisualDiagnosticStage='prepare'
function Write-VisualDiagnosticStage([string]$Stage) {
    $script:VisualDiagnosticStage=$Stage
    Write-Host ('Engine stage '+$Stage)
}
function Get-SetupScopeDigest([string]$Scope) {
    $spec=ConvertFrom-SetupJson $env:BRAIN_SETUP_SCOPE_DIGESTS
    $digest=Get-SetupField $spec $Scope
    if (-not (Test-SetupDigest $digest)) { throw 'SETUP_SCOPE_REQUIRED' }
    return $digest
}
function Write-VisualClaudeStatus([string]$Operation,[string]$State,[string]$Reason='none') {
    Write-SetupStatus $Operation $State $Reason ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
}
function Invoke-VisualAnswerSetup($Identity,[string]$Preference) {
    Write-VisualDiagnosticStage 'model'
    $binding=Get-SetupBinding @{operation='claude-answers';identity=$Identity;choices=$script:SetupSavedState.choicesDigest}
    $record=Join-Path $script:Run 'CLAUDE-ANSWERS-SETUP.json'
    $saved=$null
    if (Test-Path -LiteralPath $record) {
        $null=Assert-LocalPath $record
        $saved=ConvertFrom-SetupJson ([IO.File]::ReadAllText($record))
        if (-not (Test-SetupShape $saved @('binding','status','connectionRefreshRequired')) -or $saved.binding -cne $binding -or
            $saved.status -cnotin @('verified','deferred') -or $saved.connectionRefreshRequired -isnot [bool]) {
            throw 'MODEL_SETUP_PENDING'
        }
    }
    if ($Preference -ceq 'built-in' -or (Get-SetupField $saved 'status') -ceq 'deferred') {
        Complete-SetupModel 'built-in' { throw 'UNEXPECTED_MODEL_CONFIGURE' }
        Write-VisualClaudeStatus 'model' 'paused' 'setup-paused'
        return
    }
    if ($Preference -cne 'paid-requested') { throw 'MODEL_SETUP_PENDING' }
    if ($null -ne $saved) {
        # The pinned model-status operation returns pending. Resume from the bound
        # receipt only while the installed manifest still selects the checked pair.
        $null=Assert-LocalPath $script:Manifest
        $manifest=ConvertFrom-SetupJson ([IO.File]::ReadAllText($script:Manifest))
        $retrieval=Get-SetupField $manifest 'retrieval'
        if ((Get-SetupField $retrieval 'answer_model') -cne 'claude-opus-5-5' -or
            (Get-SetupField $retrieval 'gate_model') -cne 'claude-sonnet-5-5') { throw 'MODEL_SETUP_PENDING' }
        Complete-SetupModel $Preference {
            @{status='configured';verified=$true;connectionRefreshRequired=$saved.connectionRefreshRequired}
        }
        Write-VisualClaudeStatus 'model' 'verified'
        return
    }
    $configured=Invoke-InstallerKitOperation 'model-status' @{identity=$Identity}
    if ((Get-SetupField $configured 'status') -ceq 'configured' -and (Get-SetupField $configured 'verified') -eq $true) {
        Complete-SetupModel $Preference { $configured }
        Write-VisualClaudeStatus 'model' 'verified'
        return
    }
    $context=@{costRevision=(Get-SetupScopeDigest 'cost')}
    $promptBinding=Get-SetupBinding @{context=$context;identity=$Identity;choices=$script:SetupSavedState.choicesDigest}
    while ($true) {
        $reply=Request-SetupAnswer 'model.choice' $context $script:SetupSavedState.choices.revision $promptBinding
        if ($reply.action -ceq 'skip') {
            Save-SetupRecord $record @{binding=$binding;status='deferred';connectionRefreshRequired=$false}
            Complete-SetupModel 'built-in' { throw 'UNEXPECTED_MODEL_CONFIGURE' }
            Write-VisualClaudeStatus 'model' 'paused' 'setup-paused'
            return
        }
        Write-VisualClaudeStatus 'model' 'running'
        $configured=Invoke-InstallerKitOperation 'model' @{
            identity=$Identity;choicesDigest=$script:SetupSavedState.choicesDigest;answerModel=$Preference
        }
        if ((Get-SetupField $configured 'status') -cne 'pending') {
            if ((Get-SetupField $configured 'status') -ceq 'configured' -and
                (Get-SetupField $configured 'verified') -eq $true -and
                (Get-SetupField $configured 'connectionRefreshRequired') -is [bool]) {
                Save-SetupRecord $record @{
                    binding=$binding;status='verified';connectionRefreshRequired=$configured.connectionRefreshRequired
                }
            }
            Complete-SetupModel $Preference { $configured }
            Write-VisualClaudeStatus 'model' 'verified'
            return
        }
        Write-VisualClaudeStatus 'model' 'failed' 'unverified'
    }
}
function Import-VisualClaudeProcess {
    if (-not ('SetupClaudeProcess' -as [type])) {
        $null=[Reflection.Assembly]::LoadFrom((Join-Path $env:BRAIN_SETUP_SESSION 'VisualHost.dll'))
    }
}
function Get-VisualClaudeAuthStatus([string]$Claude) {
    try {
        Import-VisualClaudeProcess
        $status=[SetupClaudeProcess]::Status($Claude)
    } catch { $status=-1 }
    if ($status -eq 0) { Write-VisualClaudeStatus 'claude' 'verified' }
    elseif ($status -ne 1) { Write-VisualClaudeStatus 'claude' 'failed' 'failed' }
    return $status
}
function Request-VisualClaudeRecovery([string]$Operation,[string]$Reason) {
    Write-VisualClaudeStatus $Operation 'failed' $Reason
    $context=@{reason=$Reason}
    $reply=Request-SetupAnswer 'claude.checkup' $context 1 (Get-SetupBinding $context)
    if ($reply.action -ceq 'later') { $env:BRAIN_SETUP_CLAUDE_DEFERRED='1' }
    return $reply.action
}
function Invoke-VisualClaudeReadiness([string]$Claude) {
    if ($env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1') { return }
    Write-VisualDiagnosticStage 'claude'
    if ($Claude -and (Invoke-ClaudeAuthStatus $Claude) -eq 0) { return }
    while ($true) {
        $result=Open-SetupProvider $env:BRAIN_SETUP_CLAUDE_OPERATION 'claude' $env:BRAIN_SETUP_CLAUDE_BINDING
        if ($result.result -ceq 'verified') { return }
        if ($result.result -cne 'cancelled') {
            if ((Request-VisualClaudeRecovery 'claude' 'unverified') -ceq 'open') { continue }
        }
        $env:BRAIN_SETUP_CLAUDE_DEFERRED='1'
        Write-VisualClaudeStatus 'claude' 'paused' 'setup-paused'
        return
    }
}
function Initialize-VisualWranglerCache {
    # The product's Wrangler check allows 2 minutes, but a fresh user's first npx fetch of the
    # pinned Wrangler can take longer (128 s observed on a cold PC). Fetch it once here, best effort.
    try {
        $npx=Get-Command npx.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
        $p=Start-Process -FilePath $npx.Source -ArgumentList @('--yes','wrangler@4.131.1','--version') -WindowStyle Hidden -PassThru -RedirectStandardOutput ([IO.Path]::GetTempFileName()) -RedirectStandardError ([IO.Path]::GetTempFileName())
        if (-not $p.WaitForExit(540000)) { try { $p.Kill() } catch { } }
    } catch { }
}
function Invoke-InstallerDoctor([string]$Node,[string]$Brain,[string]$Manifest,[int]$TimeoutMilliseconds=600000) {
    Import-VisualClaudeProcess
    Initialize-VisualWranglerCache
    $deferredTimeoutRetries=0
    while ($true) {
        $deferred=$env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1'
        if (-not $deferred) { Write-VisualClaudeStatus 'doctor' 'running' }
        Write-VisualDiagnosticStage 'tools'
        $attempt=[SetupClaudeProcess]::RunInstallerToolsWithDiagnostic($Node,$Brain,$Manifest,(Get-Location).ProviderPath,$TimeoutMilliseconds,$(if (!$deferred) { Find-Claude }),$deferred)
        $result=$attempt.Result
        if ($result -ceq 'verified') {
            if ($deferred) { Write-VisualClaudeStatus 'doctor' 'paused' 'setup-paused' }
            else { Write-VisualClaudeStatus 'doctor' 'verified' }
            return
        }
        # Cold machine checks can outlast the allowance. Retry the deferred local
        # check once; a failed check or a second timeout still blocks preparation.
        if ($deferred -and $result -ceq 'timeout' -and $deferredTimeoutRetries -lt 1) {
            $deferredTimeoutRetries++
            Write-Host ($attempt.DiagnosticLine.Replace('Engine stop ','Engine pending '))
            continue
        }
        if ($deferred -or $result -cnotin @('timeout','claude-pending')) {
            Write-Host $attempt.DiagnosticLine
            throw 'TOOLS_FAILED'
        }
        $reason=if ($result -ceq 'timeout') { 'timed-out' } else { 'unverified' }
        Write-Host ($attempt.DiagnosticLine.Replace('Engine stop ','Engine pending '))
        try {
            if ((Request-VisualClaudeRecovery 'doctor' $reason) -ceq 'open') { Invoke-VisualClaudeReadiness (Find-Claude) }
        } catch {
            Write-Host $attempt.DiagnosticLine
            throw
        }
    }
}
function Test-VisualWranglerKeyring([string]$Node) {
    $ErrorActionPreference='Continue'
    $global:LASTEXITCODE=$null
    & $Node --eval "require('./node_modules/@napi-rs/keyring')" 2>$null | Out-Null
    return $LASTEXITCODE -eq 0
}
function Initialize-VisualWranglerKeyring([string]$Node) {
    try {
        # Wrangler 4.131.1 only installs this binding from an interactive terminal.
        # Use the same per-user destination and pin as its Windows keyring installer.
        $legacy=Join-Path $env:USERPROFILE '.wrangler'
        $roaming=if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
        $config=if (Test-Path -LiteralPath $legacy -PathType Container) { $legacy }
            else { Join-Path $roaming 'xdg.config\.wrangler' }
        $directory=Assert-LocalPath (Join-Path $config 'native\keyring')
        $null=[IO.Directory]::CreateDirectory($directory)
        Push-Location -LiteralPath $directory
        try {
            if (Test-VisualWranglerKeyring $Node) { return }
            $npm=Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
            & {
                $ErrorActionPreference='Continue'
                & $npm.Source install '@napi-rs/keyring@1.3.0' --prefix . --global=false --include=optional --no-save --no-audit --no-fund --no-package-lock --ignore-scripts --fetch-retries=1 --fetch-timeout=30000 2>$null | Out-Null
            }
            if ($LASTEXITCODE -ne 0 -or -not (Test-VisualWranglerKeyring $Node)) { throw 'VISUAL_WRANGLER_KEYRING' }
        } finally { Pop-Location }
    } catch {
        Write-Host 'Engine stop create wrangler 1'
        throw 'VISUAL_WRANGLER_KEYRING'
    }
}
function Get-VisualFlow {
    $path=Join-Path $env:BRAIN_SETUP_SESSION 'ui\flow.json'
    return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
}
function Assert-VisualEmittable([string]$Id) {
    $flow=Get-VisualFlow
    if ($flow.engineEmits -cnotcontains $Id) { throw 'VISUAL_UNSUPPORTED_EVENT' }
}
function New-VisualEvent([string]$Id,[int]$Sequence,[string[]]$Completed) {
    $flow=Get-VisualFlow
    $prop=$flow.screens.PSObject.Properties[$Id]
    if ($null -eq $prop) { throw 'VISUAL_SCREEN_UNKNOWN' }
    $screen=$prop.Value
    $stages=@($flow.steps)
    $recordProgress=$screen.PSObject.Properties['recordProgress']
    if($null -ne $recordProgress -and $recordProgress.Value) { $stages+=@($flow.recordSteps) }
    $known=@($stages | ForEach-Object { $_.id })
    $seen=@()
    foreach($name in $Completed) {
        if($known -cnotcontains $name -or @($screen.allowedCompleted) -cnotcontains $name -or $seen -ccontains $name) { throw 'VISUAL_COMPLETED_INVALID' }
        $seen+=@($name)
    }
    $all=$screen.PSObject.Properties['requiresAllCompleted']
    if($null -ne $all -and $all.Value -and $seen.Count -ne $known.Count) { throw 'VISUAL_DONE_INCOMPLETE' }
    $minutes=0
    foreach($stage in $stages) { if($seen -cnotcontains $stage.id) { $minutes+=[int]$stage.estimateMinutes } }
    if($minutes -eq 0) { $minutes=$null }
    return [ordered]@{protocol=1;seq=$Sequence;id=[Guid]::NewGuid().ToString('N');phase=$screen.phase;
        step=$Id;minutes=$minutes;state=$screen.state;message=$screen.message;
        completed=@($Completed);actions=@($screen.actions)}
}
function Write-VisualEvent([string]$Id,[string[]]$Complete=@(), [switch]$AllowPendingConnections) {
    if (-not (Test-VisualSession)) { return $null }
    Assert-VisualEmittable $Id
    switch -CaseSensitive ($Id) {
        { $_ -cin @('node','git','tool-claude','kit','resume-review') } { Write-VisualDiagnosticStage 'prepare' }
        'create' { Write-VisualDiagnosticStage 'create' }
        'check' { Write-VisualDiagnosticStage 'create' }
        'first-check-wait' { Write-VisualDiagnosticStage 'first-files' }
        'passkey' { Write-VisualDiagnosticStage 'passkey' }
        'google' { Write-VisualDiagnosticStage 'google' }
        'connect-claude' { Write-VisualDiagnosticStage 'connection' }
        'launcher-done' { Write-VisualDiagnosticStage 'finish' }
    }
    $path=Join-Path $env:BRAIN_SETUP_SESSION 'events.jsonl'
    $sequence=1; $completed=@()
    if (Test-Path -LiteralPath $path) {
        if ((Get-Item -LiteralPath $path).Length -gt 1048576) { throw 'VISUAL_EVENT_LIMIT' }
        $last=Get-Content -LiteralPath $path -Encoding UTF8 | Select-Object -Last 1
        if ($last) { $previous=$last | ConvertFrom-Json; $sequence=[int]$previous.seq+1; $completed=@($previous.completed) }
    }
    if ($Complete.Count) {
        $known=@((Get-VisualFlow).steps | ForEach-Object { $_.id })
        foreach ($stage in $Complete) {
            if ($known -cnotcontains $stage) { throw 'VISUAL_STEP_UNKNOWN' }
            if ($completed -cnotcontains $stage) { $completed+=@($stage) }
        }
    }
    if ($AllowPendingConnections -and $Id -ceq 'launcher-done' -and
        ($completed -cnotcontains 'google' -or $completed -cnotcontains 'claude')) {
        if (@('tools','kit','create' | Where-Object { $completed -cnotcontains $_ }).Count) { throw 'VISUAL_DONE_INCOMPLETE' }
        # The checked product Finish receipt is already projected by the broker.
        return $null
    }
    $event=New-VisualEvent $Id $sequence $completed
    $line=($event | ConvertTo-Json -Depth 5 -Compress)+[Environment]::NewLine
    # One synchronous writer at a time; reader buffers incomplete JSON lines.
    $stream=[IO.File]::Open($path,[IO.FileMode]::Append,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    try { $bytes=[Text.Encoding]::UTF8.GetBytes($line);$stream.Write($bytes,0,$bytes.Length);$stream.Flush() } finally { $stream.Dispose() }
    return $event
}
