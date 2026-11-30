# Visual-only in-memory overlay. The verified engine files on disk are never rewritten.
Set-StrictMode -Version 2.0
function Get-VisualEngineScript([string]$File) {
    $File=[IO.Path]::GetFullPath($File)
    $plan=Get-Content -LiteralPath (Join-Path $env:BRAIN_SETUP_SESSION 'engine-hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $name=[IO.Path]::GetFileName($File)
    $entry=$plan.files.PSObject.Properties[$name]
    if ($null -eq $entry -or $entry.Name -cne $name -or $plan.schema -ne 1) { throw 'VISUAL_ENGINE_FILE_UNKNOWN' }
    $spec=$entry.Value
    # Do not substitute the archive's observed checksum for the release pin.
    if ([string]$spec.sha256 -cnotmatch '\A[a-f0-9]{64}\z') { throw 'VISUAL_ENGINE_SOURCE_CHANGED' }
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant() -cne $spec.sha256) { throw 'VISUAL_ENGINE_SOURCE_CHANGED' }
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
function Show-VisualStop {
    Close-SetupControl
    # Fixed progress only. The native host retains ownership of visible help.
    try { $null=Write-VisualEvent 'stop' } catch { Write-Host 'Setup is paused. Keep the setup window open for your installer and its help note.' }
}
