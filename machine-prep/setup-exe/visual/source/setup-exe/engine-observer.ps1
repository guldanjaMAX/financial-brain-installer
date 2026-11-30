# Visual-only in-memory overlay. The verified engine files on disk are never rewritten.
Set-StrictMode -Version 2.0
function Write-VisualEngineFailure([Management.Automation.ErrorRecord]$Failure) {
    try {
        $file='unknown'; $line=0
        if ($Failure.InvocationInfo) {
            $path=$Failure.InvocationInfo.ScriptName
            $leaf=[IO.Path]::GetFileName($path)
            if ($leaf -cin @('setup.ps1','start.ps1','steps.ps1','setup-control.ps1','visual-bridge.ps1','engine-observer.ps1')) {
                $file=$leaf
                if ($path -match '[\\/]engine[\\/]setup\.ps1$') { $file='engine/setup.ps1' }
                $line=$Failure.InvocationInfo.ScriptLineNumber
            }
        }
        $code='PowerShellError'
        $message=$Failure.Exception.Message
        if ($message -cin @('WINDOWS_REQUIRED','NUMBER_ONE_STOPPED','NUMBERED_FLOW_STOPPED','VISUAL_ENGINE_STOPPED',
            'VISUAL_ENGINE_SOURCE_CHANGED','VISUAL_ENGINE_ANCHOR_CHANGED','VISUAL_ENGINE_PARSE_FAILED','DOWNLOAD_HASH','DOWNLOAD_SIZE')) {
            $code=$message
        } elseif ($Failure.CategoryInfo.Category -eq 'ParserError') { $code='ParseError' }
        elseif ($Failure.FullyQualifiedErrorId -ceq 'HRESULT 0x80041003,Microsoft.Management.Infrastructure.CimCmdlets.GetCimInstanceCommand') {
            $code='CimAccessDenied'
        }
        Write-Host ('Engine error {0}:{1} {2}' -f $file,$line,$code)
    } catch { }
}
function Get-VisualEngineScript([string]$File) {
    $File=[IO.Path]::GetFullPath($File)
    $plan=Get-Content -LiteralPath (Join-Path $env:BRAIN_SETUP_SESSION 'engine-hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $name=[IO.Path]::GetFileName($File)
    $entry=$plan.files.PSObject.Properties[$name]
    if ($null -eq $entry -or $entry.Name -cne $name -or $plan.schema -ne 1) { throw 'VISUAL_ENGINE_FILE_UNKNOWN' }
    $spec=$entry.Value
    # Do not substitute the archive's observed checksum for the release pin.
    if ([string]$spec.sha256 -cnotmatch '\A[a-f0-9]{64}\z') { throw 'VISUAL_ENGINE_SOURCE_CHANGED' }
    $hash=(Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
    $prior=$spec.PSObject.Properties['legacySha256']
    if ($hash -cne $spec.sha256 -and ($name -cne 'start.ps1' -or $null -eq $prior -or $hash -cne $prior.Value)) {
        throw 'VISUAL_ENGINE_SOURCE_CHANGED'
    }
    $text=[IO.File]::ReadAllText($File).Replace("`r`n","`n")
    foreach ($hook in $spec.hooks) {
        $count=([regex]::Matches($text,[regex]::Escape([string]$hook.anchor))).Count
        if ($count -ne [int]$hook.count) { throw 'VISUAL_ENGINE_ANCHOR_CHANGED' }
        switch -CaseSensitive ($hook.kind) {
            'before' { $replacement=[string]$hook.code+"`n"+[string]$hook.anchor }
            'after' { $replacement=[string]$hook.anchor+"`n"+[string]$hook.code }
            'forward' { $replacement=[string]$hook.code }
            default { throw 'VISUAL_ENGINE_HOOK_UNKNOWN' }
        }
        $text=$text.Replace([string]$hook.anchor,$replacement)
    }
    $tokens=$null;$errors=$null
    # Keep the original source location: PSScriptRoot, relative kit paths and native arguments stay intact.
    $ast=[Management.Automation.Language.Parser]::ParseInput($text,$File,[ref]$tokens,[ref]$errors)
    if ($errors.Count -ne 0) { throw 'VISUAL_ENGINE_PARSE_FAILED' }
    return $ast.GetScriptBlock()
}
function Write-VisualToolStage([string]$Stage) {
    switch -CaseSensitive ($Stage) {
        'node' { $null=Write-VisualEvent 'node' }
        'git' { $null=Write-VisualEvent 'git' }
        'claude' { $null=Write-VisualEvent 'tool-claude' }
        'kit' { $null=Write-VisualEvent 'kit' 'tools' }
        default { throw 'VISUAL_TOOL_STAGE_UNKNOWN' }
    }
}
function Restore-VisualNumberedStage([int]$Number) {
    # Called only AFTER the engine has validated every preceding saved-stage marker.
    switch ($Number) {
        2 { $null=Write-VisualEvent 'check' 'create' }
        3 { $null=Write-VisualEvent 'google' 'google' }
        4 { $null=Write-VisualEvent 'connect-claude' 'claude' }
    }
}
function Restore-VisualReconnectCreation {
    # A connection retry requires the existing creation checkpoint and cannot run creation again.
    $marker=Assert-LocalPath (Join-Path $script:Run 'NUMBER-2-DONE.txt')
    if (-not (Test-Path -LiteralPath $marker -PathType Leaf) -or
        (Get-Content -LiteralPath $marker -Raw) -cne 'This stage returned exit zero; live acceptance is separate.') { throw 'SETUP_RESUME_HELP' }
    $state=Read-SetupSavedState (Join-Path $script:Run 'CREATE-STARTED.json')
    if (-not (Test-SetupDigest $state.identity.manifestIdentity)) { throw 'SETUP_RESUME_HELP' }
    $plan=Get-ProductPlan 'existing_this_computer'
    $manifest=Get-SetupField $plan 'manifest'
    if (-not $env:BRAIN_SETUP_RECONNECT_HOST -or (Get-SetupField $manifest 'final_hostname') -cne $env:BRAIN_SETUP_RECONNECT_HOST -or
        (Get-SetupField $manifest 'final_hostname_invalid') -ne $false -or
        (Get-SetupField $manifest 'record_state') -cne 'provisioned') { throw 'SETUP_RESUME_HELP' }
    $receipt=Invoke-InstallerKitOperation 'creation-status' @{accountId=$state.identity.accountId;choicesDigest=$state.choicesDigest}
    if ((Get-SetupField $receipt 'status') -cne 'verified' -or
        (Get-SetupField $receipt 'accountId') -cne $state.identity.accountId -or
        (Get-SetupField $receipt 'manifestIdentity') -cne $state.identity.manifestIdentity) { throw 'SETUP_RESUME_HELP' }
    $script:SetupSavedState=$state
    $script:SetupSavedChoices=$state.choices
    Restore-VisualNumberedStage 2
    if ($env:BRAIN_SETUP_RECONNECT -ceq 'claude') {
        Invoke-VisualClaudeReadiness (Find-Claude)
    }
}
function Show-VisualStop {
    Close-SetupControl
    # Fixed progress only. The native host retains ownership of visible help.
    try { $null=Write-VisualEvent 'stop' } catch { Write-Host 'Setup is paused. Keep the setup window open for your installer and its help note.' }
}
