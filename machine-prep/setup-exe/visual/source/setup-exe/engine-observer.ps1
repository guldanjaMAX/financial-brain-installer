# Visual-only in-memory overlay. The verified engine files on disk are never rewritten.
Set-StrictMode -Version 2.0
function Stop-VisualBlockedTool([string]$Tool,[string]$Path,[Management.Automation.ErrorRecord]$Failure) {
    # This helper is called only from the exact executable launch catches below.
    # The classifier uses native Windows error codes, never localized error text.
    Import-VisualClaudeProcess
    $diagnostic=[SetupClaudeProcess]::BlockedToolDiagnostic($Tool,$Path,$Failure.Exception)
    if ($diagnostic) { Write-Host $diagnostic; throw 'VISUAL_TOOL_BLOCKED' }
}
# Called only around a specific filesystem write, with that write's destination folder.
function Stop-VisualWriteFailure([string]$Folder,[Management.Automation.ErrorRecord]$Failure) {
    Import-VisualClaudeProcess
    $diagnostic=[SetupStorage]::WriteDiagnostic($script:VisualDiagnosticStage,$Folder,$env:BRAIN_SETUP_EXE,$Failure.Exception)
    if ($diagnostic) { Write-Host $diagnostic; throw 'VISUAL_STORAGE_STOP' }
}
function New-VisualRunStagingDirectory([string]$Folder) {
    $parent=Assert-LocalPath ([IO.Path]::GetDirectoryName($Folder))
    $null=[IO.Directory]::CreateDirectory($parent)
    # Use the same volume for the rename. A killed engine leaves only its private staging directory.
    $stage=Assert-LocalPath (Join-Path $parent ('stage-'+[Guid]::NewGuid().ToString('N')))
    return (New-Item -ItemType Directory -Path $stage).FullName
}
function Publish-VisualRun([string]$Folder,[string]$Source,[string[]]$Payload) {
    try {
        $stage=New-VisualRunStagingDirectory $Folder
        [IO.File]::WriteAllText((Join-Path $stage 'SETUP-OWNED.txt'),'Financial Brain Setup 0.4.36')
        [IO.File]::WriteAllText((Join-Path $stage 'SETUP-ATOMIC-RUNTIME.txt'),'1')
        $null=New-Item -ItemType Directory -Path (Join-Path $stage 'kit')
        foreach ($name in ($Payload + 'SHA256SUMS')) {
            $destination=Join-Path $stage $name
            if ($name -ceq 'google-desktop-client.json') { $destination=Join-Path $stage 'kit\google-desktop-client.json' }
            Copy-Item -LiteralPath (Join-Path $Source $name) -Destination $destination
        }
        Test-ClientFiles $stage -AllowRunFiles
        [IO.Directory]::Move($stage,$Folder)
    } catch { Stop-VisualWriteFailure $Folder $_; throw }
}
function Assert-VisualPartialPackage([string]$Package,[string]$Expected) {
    # Old Setup extracted in place. Salvage only an unprepared tree whose existing
    # bytes match the archive, including a prefix left by an interrupted write.
    $pending=[Collections.Generic.Stack[string]]::new()
    $pending.Push((Assert-LocalPath $Package))
    $sha=[Security.Cryptography.SHA256]::Create()
    try {
        while ($pending.Count -gt 0) {
            foreach ($entry in (Get-ChildItem -LiteralPath ($pending.Pop()) -Force)) {
                $null=Assert-LocalPath $entry.FullName
                $reference=Join-Path $Expected $entry.FullName.Substring($Package.Length+1)
                if ($entry.PSIsContainer) {
                    if (-not (Test-Path -LiteralPath $reference -PathType Container)) { throw 'CHECKSUM_MISMATCH' }
                    $pending.Push($entry.FullName)
                    continue
                }
                if (-not (Test-Path -LiteralPath $reference -PathType Leaf)) { throw 'CHECKSUM_MISMATCH' }
                $expectedBytes=[IO.File]::ReadAllBytes($reference)
                if ($entry.Length -gt $expectedBytes.Length) { throw 'CHECKSUM_MISMATCH' }
                $actualBytes=[IO.File]::ReadAllBytes($entry.FullName)
                if ($actualBytes.Length -gt $expectedBytes.Length -or
                    [Convert]::ToBase64String($sha.ComputeHash($actualBytes)) -cne
                    [Convert]::ToBase64String($sha.ComputeHash($expectedBytes,0,$actualBytes.Length))) { throw 'CHECKSUM_MISMATCH' }
            }
        }
    } finally { $sha.Dispose() }
}
function Install-VisualRuntimePackage([string]$Tar,[string]$Archive,[string]$Folder,$Resume) {
    $package=Assert-LocalPath (Join-Path $Folder 'package')
    $legacyPartial=$false
    if (Test-Path -LiteralPath $package) {
        if (-not $Resume) { throw 'PACKAGE_EXISTS' }
        try { Test-ExpandedPackage $Tar $Archive $Folder; return }
        catch {
            $marker=Join-Path $Folder 'SETUP-ATOMIC-RUNTIME.txt'
            if ($Resume.PrepareAt -cne 'archive' -or (Test-Path -LiteralPath $marker) -or
                -not (Test-Path -LiteralPath $package -PathType Container) -or
                $_.Exception.Message -cnotin @('PACKAGE_INCOMPLETE','CHECKSUM_MISMATCH')) { throw }
            $legacyPartial=$true
        }
    }
    $stage=New-VisualRunStagingDirectory $Folder
    & $Tar -xf $Archive -C $stage
    if ($LASTEXITCODE -ne 0) { $script:NativeExit=$LASTEXITCODE; throw 'EXTRACTION_FAILED' }
    $fresh=Assert-LocalPath (Join-Path $stage 'package')
    if ($legacyPartial) {
        Assert-VisualPartialPackage $package $fresh
        [IO.Directory]::Move($package,(Join-Path $stage 'previous-package'))
    }
    [IO.Directory]::Move($fresh,$package)
    if (-not $legacyPartial) {
        # A lock on the empty staging directory must not undo successful publication.
        try { [IO.Directory]::Delete($stage) }
        catch [IO.IOException] { }
        catch [UnauthorizedAccessException] { }
    }
}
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
        if ($message -cin @('CLAUDE_INSTALL','CLAUDE_NOT_READY') -and
            $env:BRAIN_SETUP_PROXY -ceq 'v1' -and (Test-SetupProxyAuthentication $script:ClaudeUrl)) {
            $message='PROXY_AUTH_REQUIRED'
        }
        $check=switch -CaseSensitive ($message) {
            'PROXY_AUTH_REQUIRED' { 'proxy-auth' }
            'PROXY_AUTOMATIC' { 'proxy-auto' }
            { $_ -cin @('PROXY_CONFIGURATION','PROXY_NODE_RUNTIME') } { 'proxy-settings' }
            { $_ -cin @('REPARSE_PATH','LOCAL_PATH_REQUIRED','EXISTING_KIT_CHANGED','ZIP_COUNT','ZIP_PATH') } { 'kit-folder' }
            'INSTALLED_BRAIN_UNREADABLE' { 'installed-brain' }
            'WINDOWS_REQUIRED' { 'windows-platform' }
            { $_ -cin @('NORMAL_USER_REQUIRED','ELEVATED') } { 'normal-user' }
            { $_ -cin @('WINDOWS_NOT_READY','COMPUTER_PREREQUISITE','PREFLIGHT_STOP','TAR_MISSING','PREFLIGHT_ADVISORY_REVIEW') } { 'preflight' }
            { $_ -cin @('NODE_UNREADABLE','NODE_INCOMPATIBLE','NODE_INSTALL','NODE_NOT_READY','REBOOT_REQUIRED') } { 'node-runtime' }
            { $_ -cin @('GIT_UNREADABLE','GIT_INSTALL','GIT_NOT_READY') } { 'git-runtime' }
            { $_ -cin @('CLAUDE_NOT_READY','CLAUDE_INSTALL','CLAUDE_MISSING') } { 'claude-runtime' }
            { $_ -cin @('CLAUDE_AUTH_STATUS_FAILED','CLAUDE_SIGN_IN_STOPPED','CLAUDE_EXIT') } { 'claude-auth' }
            { $_ -cin @('PREPARATION_NOT_APPROVED','FOLDER_CANCEL_STOP','FOLDER_NOT_APPROVED','SETUP_NOT_APPROVED','SETUP_CHOICES_NOT_APPROVED','FINAL_HOST_NOT_APPROVED','SMOKE_NOT_APPROVED') } { 'owner-approval' }
            { $_ -cin @('VISUAL_ENGINE_SOURCE_CHANGED','VISUAL_ENGINE_ANCHOR_CHANGED','VISUAL_ENGINE_FILE_UNKNOWN','VISUAL_ENGINE_PARSE_FAILED','DOWNLOAD_HASH','DOWNLOAD_SIZE','RUNTIME_PACKAGE_MISSING','RUNTIME_PACKAGE_SIZE','RUNTIME_PACKAGE_HASH','CHECKSUM_MISMATCH','IDENTITY_MISMATCH','VERSION_MISMATCH','PACKAGE_INCOMPLETE') } { 'bundle-integrity' }
            'SETUP_CREATION_UNVERIFIED' { 'creation-readback' }
            { $_ -cin @('SETUP_RESUME_HELP','CREATE_CHECKS_INCOMPLETE','RUN_FOLDER_EXISTS','PREPARATION_INCOMPLETE','STAGE_STATE_UNRECOGNIZED','SAVED_COMMAND_INVALID','SETUP_CHOICES_CHANGED','SETUP_FOLDER_CHANGED','SETUP_PLAN_STOP') } { 'saved-checkpoint' }
            'SETUP_CHECKPOINT_WRITE' { 'checkpoint-write' }
            { $_ -cin @('GOOGLE_COPY_MISMATCH','GOOGLE_FILE_CONFLICT','GOOGLE_FILE_MISSING') } { 'google-local-copy' }
            { $_ -cin @('PASSKEY_NOT_VERIFIED','FINAL_HOST_UNPROVEN','PASSKEY_STATE_UNRECOGNIZED') } { 'passkey-proof' }
            'MODEL_SETUP_PENDING' { 'model-proof' }
            { $_ -cin @('CLAUDE_CONNECTION_UNVERIFIED','CONNECTION_INCOMPLETE') } { 'connection-proof' }
            'GOOGLE_CONNECT_FAILED' { 'google-proof' }
            { $_ -cin @('SETUP_JOURNEY_PENDING','VISUAL_DONE_INCOMPLETE') } { 'journey-proof' }
            'FIRST_FILES_NOT_READY' { 'first-files-timeout' }
            { $_ -cin @('PLAN_FAILED','PRODUCT_STEP_FAILED','PRODUCT_SMOKE_FAILED','SETUP_PRODUCT_OPERATION_STOPPED') } { 'product-operation' }
            { $_ -cin @('SETUP_PRODUCT_RECEIPT_INVALID','SETUP_CONTROL_JSON_INVALID','SETUP_PROVIDER_RESULT','SETUP_CHOICES_INVALID') } { 'receipt-shape' }
            'INSTALLER_NOTE_NOT_SAVED' { 'help-note-write' }
        }
        if (!$check) {
            for ($cause=$Failure.Exception; $null -ne $cause; $cause=$cause.InnerException) {
                if ($cause -isnot [IO.IOException] -and $cause -isnot [UnauthorizedAccessException] -and
                    $cause -isnot [ComponentModel.Win32Exception]) { continue }
                $check='local-io'
                if ($env:BRAIN_SETUP_EXE) {
                    Import-VisualClaudeProcess
                    $target=if ($Failure.TargetObject -is [string]) { $Failure.TargetObject } else { '' }
                    $storage=[SetupStorage]::SetupFolderDiagnostic($script:VisualDiagnosticStage,$env:LOCALAPPDATA,$env:BRAIN_SETUP_EXE,$target,$Failure.Exception)
                    if ($storage) { Write-Host $storage; return }
                }
                break
            }
        }
        if (!$check -and $message -cnotin @('TOOLS_FAILED','NUMBER_ONE_STOPPED','NUMBERED_FLOW_STOPPED','VISUAL_ENGINE_STOPPED','SETUP_CONTROL_PAUSED','VISUAL_TOOL_BLOCKED','VISUAL_STORAGE_STOP')) {
            $check='check-unavailable'
        }
        if ($check) {
            $step=$script:VisualDiagnosticStage
            if ($check -ceq 'first-files-timeout') { $step='first-files' }
            Write-Host ('Engine stop {0} {1} -' -f $step,$check)
        }
        if ($message -cin @('REPARSE_PATH','LOCAL_PATH_REQUIRED','EXISTING_KIT_CHANGED','ZIP_COUNT','ZIP_PATH','WINDOWS_REQUIRED','NUMBER_ONE_STOPPED','NUMBERED_FLOW_STOPPED','VISUAL_ENGINE_STOPPED',
            'VISUAL_ENGINE_SOURCE_CHANGED','VISUAL_ENGINE_ANCHOR_CHANGED','VISUAL_ENGINE_PARSE_FAILED','DOWNLOAD_HASH','DOWNLOAD_SIZE','RUNTIME_PACKAGE_MISSING','RUNTIME_PACKAGE_SIZE','RUNTIME_PACKAGE_HASH',
            'RUN_FOLDER_EXISTS','CHECKSUM_MISMATCH','SOURCE_PIN_MISMATCH','IDENTITY_MISMATCH','PACKAGE_INCOMPLETE',
            'CHECKSUM_COUNT','CHECKSUM_FORMAT','CHECKSUM_PATH','PACKAGE_BYTES','ARCHIVE_COUNT','ARCHIVE_DETAILS','ARCHIVE_FILE_TYPE',
            'EXTRACTION_FAILED','VERSION_MISMATCH','EARLY_SCREEN','PREFLIGHT_STOP','TOOLS_FAILED','PLAN_FAILED','SETUP_RESUME_HELP')) {
            $code=$message
        } elseif ($Failure.CategoryInfo.Category -eq 'ParserError') { $code='ParseError' }
        elseif ($Failure.FullyQualifiedErrorId -ceq 'HRESULT 0x80041003,Microsoft.Management.Infrastructure.CimCmdlets.GetCimInstanceCommand') {
            $code='CimAccessDenied'
        }
        Write-Host ('Engine error {0}:{1} {2}' -f $file,$line,$code)
    } catch { }
}
function Reset-VisualPasskeyAttempt([string]$Folder,$State) {
    # Only an authoritative pending status can retire the previous local handle.
    # The next approved passkey-start issues a new attempt and new proof.
    if ((Get-SetupField $State 'status') -cne 'pending') { throw 'PASSKEY_NOT_VERIFIED' }
    $attempt=Assert-LocalPath (Join-Path $Folder 'SETUP-PASSKEY-ATTEMPT.json')
    [IO.File]::Delete($attempt)
}
function Save-VisualPasskeyDone([string]$Folder) {
    # A kill during this write must leave either the old state or a whole marker.
    $marker=Assert-LocalPath (Join-Path $Folder 'PASSKEY-DONE.txt')
    $temporary='PASSKEY-DONE.'+[Guid]::NewGuid().ToString('N')+'.tmp'
    $path=Join-Path $Folder $temporary
    try {
        Save-Stage $temporary
        if ([IO.File]::Exists($marker)) { [IO.File]::Replace($path,$marker,[NullString]::Value) }
        else { [IO.File]::Move($path,$marker) }
    } finally { [IO.File]::Delete($path) }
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
    # Unlike a file script, exit in an in-memory script block ends powershell.exe.
    # Keep the pinned scripts' exit-code contract while returning to their caller.
    # AST extents exclude literals/comments; nested script blocks and expandable
    # strings retain their own exits. Process backwards to keep offsets valid.
    $exits=@($ast.FindAll({ param($node) $node -is [Management.Automation.Language.ExitStatementAst] },$true) |
        Sort-Object { $_.Extent.StartOffset } -Descending)
    foreach ($exit in $exits) {
        $scriptScope=$true
        for ($parent=$exit.Parent; $null -ne $parent -and $parent -ne $ast; $parent=$parent.Parent) {
            if ($parent -is [Management.Automation.Language.ScriptBlockAst] -or
                $parent -is [Management.Automation.Language.ExpandableStringExpressionAst]) {
                $scriptScope=$false;break
            }
        }
        if (-not $scriptScope -or $null -eq $exit.Pipeline) { continue }
        $code=$exit.Pipeline.Extent.Text
        if ($code -cnotmatch '\A[01]\z') { continue }
        $replacement='$global:LASTEXITCODE='+$code+'; return'
        $text=$text.Remove($exit.Extent.StartOffset,$exit.Extent.EndOffset-$exit.Extent.StartOffset).Insert($exit.Extent.StartOffset,$replacement)
    }
    $tokens=$null;$errors=$null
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
