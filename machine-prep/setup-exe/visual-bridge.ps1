# Structured progress only. Never pass product output, account details, links or errors here.
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'setup-control.ps1')
$script:VisualDiagnosticStage='prepare'
function Write-VisualDiagnosticStage([string]$Stage) {
    $script:VisualDiagnosticStage=$Stage
    Write-Host ('Engine stage '+$Stage)
}
function Write-VisualWorkEvent([string]$Id) {
    # Optional display detail must never change the product's approval or result.
    if ($Id -cnotin @('preflight','creation-plan','warm-runtime','doctor','create','sources')) { return }
    try { $null=Write-VisualEvent $Id } catch { }
}
function Invoke-VisualInstalledBrainPreflight([string]$Node,[string]$Helper,[string]$Intent) {
    # Only the fresh first-Brain doorway may set aside an absent target. The
    # original product preflight still runs afterward with all its checks.
    $installedBrainProbe=@'
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
function fail(code) { throw Object.assign(new Error(code), { code }); }
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs &&
    a.mode === b.mode && a.uid === b.uid;
}
function absent(path) {
  try { fs.lstatSync(path); return false; }
  catch (error) {
    if (error.code === 'ENOENT') return true;
    fail('INSTALLED_MANIFEST_TARGET_UNREADABLE');
  }
}
try {
  const api = await import(pathToFileURL(process.argv[1]).href);
  const target = api.readInstalledManifest();
  if (!target) {
    process.stdout.write('none\n');
  } else if (absent(target)) {
    if (process.argv[2] !== 'first_brain') fail('INSTALLED_MANIFEST_TARGET_MISSING');
    const pointer = api.installedManifestPointerPath();
    const directory = dirname(pointer);
    const state = fs.lstatSync(directory);
    if (!state.isDirectory() || state.isSymbolicLink() ||
        (typeof process.getuid === 'function' && state.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (state.mode & 0o077) !== 0)) {
      fail('INSTALLED_MANIFEST_STATE_UNSAFE');
    }
    // A broken link in an ancestor is not proof that a regular file vanished.
    for (let parent = dirname(target); ; parent = dirname(parent)) {
      try {
        if (fs.lstatSync(parent).isSymbolicLink()) fail('INSTALLED_MANIFEST_TARGET_UNSAFE');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (dirname(parent) === parent) break;
    }
    const before = fs.lstatSync(pointer);
    if (api.readInstalledManifest() !== target || !same(before, fs.lstatSync(pointer)) ||
        !same(state, fs.lstatSync(directory)) || !absent(target)) {
      fail('INSTALLED_MANIFEST_POINTER_CHANGED');
    }
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    const archive = pointer + '.stale-' + stamp + '-' + randomUUID();
    // Reserve a unique name exclusively: rename must never replace old evidence.
    const reservation = fs.openSync(archive, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.closeSync(reservation);
    if (!same(before, fs.lstatSync(pointer)) || !absent(target)) {
      fail('INSTALLED_MANIFEST_POINTER_CHANGED');
    }
    fs.renameSync(pointer, archive);
    const saved = fs.lstatSync(archive);
    if (saved.dev !== before.dev || saved.ino !== before.ino || saved.size !== before.size ||
        saved.mtimeMs !== before.mtimeMs || !absent(pointer)) {
      fail('INSTALLED_MANIFEST_POINTER_CHANGED');
    }
    process.stdout.write('stale-pointer-set-aside\n');
  } else {
    const selected = api.inspectInstalledManifestForPreflight();
    const before = fs.lstatSync(selected.manifestPath);
    let fd;
    try {
      fd = fs.openSync(selected.manifestPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      if (!same(before, fs.fstatSync(fd))) fail('INSTALLED_MANIFEST_TARGET_UNSAFE');
      fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
      if (!same(before, fs.fstatSync(fd)) || !same(before, fs.lstatSync(selected.manifestPath))) {
        fail('INSTALLED_MANIFEST_TARGET_UNSAFE');
      }
    } catch (error) {
      if (error.code === 'INSTALLED_MANIFEST_TARGET_UNSAFE') throw error;
      fail('INSTALLED_MANIFEST_TARGET_UNREADABLE');
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    process.stdout.write('selected\n');
  }
} catch (error) {
  const code = /^INSTALLED_MANIFEST_[A-Z_]+$/.test(error.code || '')
    ? error.code : 'INSTALLED_MANIFEST_POINTER_UNREADABLE';
  process.stdout.write(code + '\n');
  process.exitCode = 3;
}
'@
    $result=@(& $Node --input-type=module -e $installedBrainProbe $Helper $Intent 2>$null)
    $script:NativeExit=$LASTEXITCODE
    if ($LASTEXITCODE -ne 0 -or $result.Count -ne 1 -or
        [string]$result[0] -cnotin @('none','selected','stale-pointer-set-aside')) {
        $script:ClientStopMessage="Setup found a previous Brain on this computer that it can't open"
        throw 'INSTALLED_BRAIN_UNREADABLE'
    }
    if ([string]$result[0] -ceq 'stale-pointer-set-aside') {
        Write-Host 'Setup set aside a saved location for a previous Brain that is no longer here.'
    }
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
# This dedicated child does not need a numbered-operation UI lease. The kit
# retains its lease and heartbeat while the product uses its manifest-bound
# Cloudflare session. Never put the key into kit settings or its argv payload.
function Invoke-VisualModelKeyOperation([string]$SecretText) {
    try {
        Import-VisualClaudeProcess
        $runner=Join-Path $env:BRAIN_SETUP_SESSION 'anthropic-key-runner.mjs'
        $status=[SetupAnthropicKey]::Run($script:Node,$runner,$script:Brain,$script:Manifest,$SecretText,[Action]{ Write-SetupHeartbeat })
        if ($status -ceq 'verified') {
            return @{status='configured';verified=$true;connectionRefreshRequired=$true}
        }
        if ($status -ceq 'stored-pending') {
            Write-VisualClaudeStatus 'model' 'waiting' 'awaiting-provider'
            return @{status='pending';verified=$false;reason='awaiting-provider'}
        }
        $reason=if ($status -cin @('invalid','unavailable','offline')) { $status } else { 'unverified' }
        return @{status='pending';verified=$false;reason=$reason}
    } finally { $SecretText=$null }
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
        $secretText=$reply.value
        $reply.value=$null
        try {
            if ($secretText -ceq 'paid-requested') {
                # Preserve the reviewed dashboard fallback exactly.
                $configured=Invoke-InstallerKitOperation 'model' @{
                    identity=$Identity;choicesDigest=$script:SetupSavedState.choicesDigest;answerModel=$Preference
                }
            } else { $configured=Invoke-VisualModelKeyOperation $secretText }
        } finally { $secretText=$null }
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
        $reason=Get-SetupField $configured 'reason'
        if ($reason -cnotin @('invalid','unavailable','offline','awaiting-provider')) { $reason='unverified' }
        Write-VisualClaudeStatus 'model' 'failed' $reason
    }
}
function Import-VisualClaudeProcess {
    if (-not ('SetupClaudeProcess' -as [type])) {
        $null=[Reflection.Assembly]::LoadFrom((Join-Path $env:BRAIN_SETUP_SESSION 'VisualHost.dll'))
    }
}
function Get-VisualClaudeAuthStatus([string]$Claude) {
    $attempt=$null
    try {
        Import-VisualClaudeProcess
        $attempt=[SetupClaudeProcess]::StatusWithDiagnostic($Claude)
        # 18t: a cold first launch (Defender scanning a fresh claude.exe) can outlast the first
        # deadline. A timeout is not a sign-in answer: say Setup is checking Claude and try once
        # more with the longer deadline. Only a real result or a second timeout reaches the choice.
        if ($attempt.Result -ceq [SetupClaudeProcess]::StatusTimeout) {
            Write-VisualClaudeStatus 'claude' 'running'
            $attempt=[SetupClaudeProcess]::StatusWithDiagnostic($Claude,[SetupClaudeProcess]::StatusRetrySeconds)
        }
        $status=if ($attempt.Result -ceq [SetupClaudeProcess]::StatusTimeout) { -1 } else { [int]$attempt.Result }
    } catch { $status=-1 }
    if ($attempt -and $attempt.DiagnosticLine) {
        Write-Host $attempt.DiagnosticLine
        throw 'VISUAL_TOOL_BLOCKED'
    }
    if ($status -eq 0) { Write-VisualClaudeStatus 'claude' 'verified' }
    elseif ($status -ne 1) { Write-VisualClaudeStatus 'claude' 'failed' 'failed' }
    return $status
}
function Request-VisualClaudeRecovery([string]$Operation,[string]$Reason) {
    Write-VisualClaudeStatus $Operation 'failed' $Reason
    $context=@{reason=$Reason}
    $reply=Request-SetupAnswer 'claude.checkup' $context 1 (Get-SetupBinding $context)
    if ($reply.action -ceq 'later') {
        $env:BRAIN_SETUP_CLAUDE_DEFERRED='1'
        Write-VisualClaudeStatus 'claude' 'paused' 'setup-paused'
    }
    return $reply.action
}
function Invoke-VisualClaudeReadiness([string]$Claude) {
    if ($env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1') { return }
    Write-VisualDiagnosticStage 'claude'
    # Cached and newly signed-in accounts both require the same owner review.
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
function Signal-VisualRuntimeNodeReady {
    if (-not $env:BRAIN_SETUP_RUNTIME_JOIN) { return }
    $signal=$null
    try {
        $signal=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_RUNTIME_JOIN+'-node')
        $null=$signal.Set()
    } catch { } finally { if ($signal) { $signal.Dispose() } }
}
function Join-VisualRuntimePreparation {
    if (-not $env:BRAIN_SETUP_RUNTIME_JOIN) { return $false }
    $joined=$null; $ready=$null; $stop=$null
    try {
        $joined=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_RUNTIME_JOIN)
        $stop=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_RUNTIME_JOIN+'-stop')
        $ready=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_RUNTIME_JOIN+'-ready')
        # At the original step an unfinished speculative job yields to serial work.
        # Stop it, then prove all descendants exited before touching either cache.
        if (-not $joined.WaitOne(0)) { $null=$stop.Set() }
        while (-not $joined.WaitOne(250)) { Assert-SetupControlLive }
        return $ready.WaitOne(0)
    } finally {
        foreach ($handle in @($joined,$ready,$stop)) { if ($handle) { $handle.Dispose() } }
    }
}
function Initialize-VisualWranglerCache {
    Write-VisualWorkEvent 'warm-runtime'
    if (Join-VisualRuntimePreparation) { return }
    # The product's Wrangler check allows 2 minutes, but a fresh user's first npx fetch of the
    # pinned Wrangler can take longer (128 s observed on a cold PC). Fetch it once here, best effort.
    $mutex=$null
    try {
        $mutex=Enter-VisualRuntimeMutex
        $npx=Get-Command npx.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
        Import-VisualClaudeProcess
        $null=[SetupClaudeProcess]::WarmWranglerCache($npx.Source,540000)
    } catch { } finally { if ($mutex) { $mutex.ReleaseMutex(); $mutex.Dispose() } }
}
function Assert-VisualNpmCache {
    $npm=Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $npm) { return }
    $ErrorActionPreference='Continue'
    $cache=@(& $npm.Source config get cache 2>$null)
    if ($LASTEXITCODE -ne 0 -or $cache.Count -ne 1) { return }
    $diagnostic=[SetupStorage]::NpmCacheDiagnostic([string]$cache[0],$env:BRAIN_SETUP_EXE)
    if ($diagnostic) { Write-Host $diagnostic; throw 'VISUAL_STORAGE_STOP' }
}
function Invoke-InstallerDoctor([string]$Node,[string]$Brain,[string]$Manifest,[int]$TimeoutMilliseconds=600000) {
    Import-VisualClaudeProcess
    Assert-VisualNpmCache
    Initialize-VisualWranglerCache
    $deferredTimeoutRetries=0
    while ($true) {
        $deferred=$env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1'
        Write-VisualWorkEvent 'doctor'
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
            if ($attempt.DiagnosticLine -match '\AEngine stop tools wrangler ') { Assert-VisualNpmCache }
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
    $mutex=$null
    try {
        $mutex=Enter-VisualRuntimeMutex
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
    } finally { if ($mutex) { $mutex.ReleaseMutex(); $mutex.Dispose() } }
}

function Enter-VisualRuntimeMutex {
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    try { $name='Global\FinancialBrainSetup-Runtime-'+$identity.User.Value }
    finally { $identity.Dispose() }
    $mutex=New-Object Threading.Mutex($false,$name)
    try {
        try {
            while (-not $mutex.WaitOne(250)) {
                if ($env:BRAIN_SETUP_SESSION) { Assert-SetupControlLive }
            }
        } catch [Threading.AbandonedMutexException] { }
        return $mutex
    } catch { $mutex.Dispose(); throw }
}

function Invoke-VisualRuntimePreparation {
    # No account, sign-in, doctor or product operation. Only the original fetches.
    $nodeReady=[Threading.EventWaitHandle]::OpenExisting($env:BRAIN_SETUP_RUNTIME_JOIN+'-node')
    try {
        Refresh-Path
        if (-not (Get-NodeState).Ready) {
            while (-not $nodeReady.WaitOne(250)) { }
            Refresh-Path
            if (-not (Get-NodeState).Ready) { throw 'NODE_NOT_READY' }
        }
    } finally { $nodeReady.Dispose() }
    Initialize-SetupProxy
    $node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Assert-SetupProxyNode $node
    $mutex=Enter-VisualRuntimeMutex
    try {
        $npx=Get-Command npx.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
        if (-not [SetupClaudeProcess]::WarmWranglerCache($npx.Source,540000)) { throw 'RUNTIME_WARM_FAILED' }
        Initialize-VisualWranglerKeyring $node
    } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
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
        { $_ -cin @('node','git','tool-claude','kit','resume-review','preflight','warm-runtime','doctor') } { Write-VisualDiagnosticStage 'prepare' }
        'creation-plan' { Write-VisualDiagnosticStage 'create' }
        'create' { Write-VisualDiagnosticStage 'create' }
        'check' { Write-VisualDiagnosticStage 'create' }
        'first-check-wait' { Write-VisualDiagnosticStage 'first-files' }
        'passkey' { Write-VisualDiagnosticStage 'passkey' }
        'google' { Write-VisualDiagnosticStage 'google' }
        'connect-claude' { Write-VisualDiagnosticStage 'connection' }
        'sources' { Write-VisualDiagnosticStage 'sources' }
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
