# Structured progress only. Never pass product output, account details, links or errors here.
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'setup-control.ps1')
function Get-SetupScopeDigest([string]$Scope) {
    $spec=ConvertFrom-SetupJson $env:BRAIN_SETUP_SCOPE_DIGESTS
    $digest=Get-SetupField $spec $Scope
    if (-not (Test-SetupDigest $digest)) { throw 'SETUP_SCOPE_REQUIRED' }
    return $digest
}
function Write-VisualClaudeStatus([string]$Operation,[string]$State,[string]$Reason='none') {
    Write-SetupStatus $Operation $State $Reason ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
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
function Invoke-VisualClaudeLogin([string]$Claude) {
    if (-not [IO.File]::Exists($Claude)) { throw 'CLAUDE_SIGN_IN_STOPPED' }
    $result=Open-SetupProvider $env:BRAIN_SETUP_CLAUDE_OPERATION 'claude' $env:BRAIN_SETUP_CLAUDE_BINDING
    if ($result.result -cne 'verified') { throw 'CLAUDE_SIGN_IN_STOPPED' }
}
function Invoke-InstallerDoctor([string]$Node,[string]$Brain,[string]$Manifest) {
    Write-VisualClaudeStatus 'doctor' 'running'
    try {
        Import-VisualClaudeProcess
        $result=[SetupClaudeProcess]::RunTools($Node,$Brain,$Manifest,(Get-Location).ProviderPath,120000)
    } catch { $result='failed' }
    if ($result -cne 'verified') {
        $reason=if ($result -ceq 'timeout') { 'timed-out' } else { 'failed' }
        Write-VisualClaudeStatus 'doctor' 'failed' $reason
        throw 'CLAUDE_CHECKUP_FAILED'
    }
    Write-VisualClaudeStatus 'doctor' 'verified'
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
function Write-VisualEvent([string]$Id,[string]$Complete='', [switch]$AllowPendingConnections) {
    if (-not (Test-VisualSession)) { return $null }
    Assert-VisualEmittable $Id
    $path=Join-Path $env:BRAIN_SETUP_SESSION 'events.jsonl'
    $sequence=1; $completed=@()
    if (Test-Path -LiteralPath $path) {
        if ((Get-Item -LiteralPath $path).Length -gt 1048576) { throw 'VISUAL_EVENT_LIMIT' }
        $last=Get-Content -LiteralPath $path -Encoding UTF8 | Select-Object -Last 1
        if ($last) { $previous=$last | ConvertFrom-Json; $sequence=[int]$previous.seq+1; $completed=@($previous.completed) }
    }
    if ($Complete) {
        if (@((Get-VisualFlow).steps | Where-Object { $_.id -ceq $Complete }).Count -ne 1) { throw 'VISUAL_STEP_UNKNOWN' }
        if ($completed -cnotcontains $Complete) { $completed+=@($Complete) }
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
