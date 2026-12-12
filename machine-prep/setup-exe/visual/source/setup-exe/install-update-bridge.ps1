# The launcher verifies this file and the base pin in its embedded resources.
$script:SetupBridgeResources=$PSScriptRoot
$script:SetupUpdateProof=$null
$script:SetupUpdateCheckpoint=$null
$script:SetupBasePin=$null
$routeTestBridge=Join-Path $script:SetupBridgeResources 'route-a-test-bridge.ps1'
$script:SetupRouteTestOffer=Test-Path -LiteralPath $routeTestBridge -PathType Leaf
if ($script:SetupRouteTestOffer) { . $routeTestBridge }
$routePin=Join-Path $script:SetupBridgeResources 'install-update-base.json'
if (Test-Path -LiteralPath $routePin) {
    $script:SetupBasePin=ConvertFrom-SetupJson ([IO.File]::ReadAllText($routePin,[Text.UTF8Encoding]::new($false,$true)))
    if (-not (Test-SetupShape $script:SetupBasePin @('runDirectory','version','runtimeSha256','adapterSha256')) -or
        $script:SetupBasePin.runDirectory -cnotmatch '\A[0-9]{4}\z' -or
        $script:SetupBasePin.version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' -or
        -not (Test-SetupDigest $script:SetupBasePin.runtimeSha256) -or
        -not (Test-SetupDigest $script:SetupBasePin.adapterSha256)) { throw 'APPROVED_RELEASE_ARGUMENTS' }
}

function Write-SetupUpdateProgress([string]$Phase,[string]$Version) {
    $wire=Get-SetupWire
    $frame=@{v=2;type='setup-update-progress';run=$wire.run;lease=$wire.lease;phase=$Phase}
    if ($Phase -ceq 'verified') { $frame.version=$Version }
    Send-SetupFrame $wire.pipe $frame
}

function Invoke-SetupUpdateAdapter([string]$Mode) {
    $pin=$script:SetupBasePin
    $run=Join-Path $env:LOCALAPPDATA ('FinancialBrainClient\'+$pin.runDirectory)
    $adapter=Join-Path $run 'package\scripts\run-approved-release-update.mjs'
    if ($run -cne $script:Run -or (Join-Path $run 'brain.manifest.json') -cne $script:Manifest) {
        throw 'APPROVED_RELEASE_OWNER'
    }
    foreach ($file in @($adapter,$script:Node,$script:Manifest)) {
        $null=Assert-PlainPath $file
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'APPROVED_RELEASE_RUNTIME' }
    }
    if ((Get-FileHash -LiteralPath $adapter -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pin.adapterSha256) {
        throw 'APPROVED_RELEASE_RUNTIME'
    }
    $startup=[Diagnostics.ProcessStartInfo]::new()
    $startup.FileName=$script:Node
    $arguments=@($adapter,$Mode,$script:Manifest,$pin.runDirectory,$pin.version,$pin.runtimeSha256)
    if ($script:SetupRouteTestOffer -and $Mode -ceq '--finish-before-first-load') {
        $arguments=@(Get-SetupRouteTestArguments)+$arguments
    }
    $startup.Arguments=@($arguments | ForEach-Object { ConvertTo-FirstFilesNativeArgument $_ }) -join ' '
    $startup.WorkingDirectory=$run
    $startup.UseShellExecute=$false
    $startup.CreateNoWindow=$true
    $startup.RedirectStandardOutput=$true
    $startup.RedirectStandardError=$true
    $startup.StandardOutputEncoding=[Text.UTF8Encoding]::new($false,$true)
    $startup.EnvironmentVariables.Remove('NODE_OPTIONS')
    $startup.EnvironmentVariables.Remove('NODE_PATH')
    $startup.EnvironmentVariables['BRAIN_SETUP_UPDATE_STEP']='update-before-finish'
    $startup.EnvironmentVariables['BRAIN_SETUP_UPDATE_CHECKPOINT']=[string]$script:SetupUpdateCheckpoint
    $showProgress=$Mode -ceq '--finish-before-first-load'
    if ($showProgress) { Write-SetupUpdateProgress 'checking' }
    $child=[Diagnostics.Process]::Start($startup)
    try {
        $output=$child.StandardOutput.ReadToEndAsync()
        $errors=$child.StandardError.ReadLineAsync()
        $clock=[Diagnostics.Stopwatch]::StartNew()
        $lastBeat=0
        do {
            $done=$child.WaitForExit(200)
            while ($null -ne $errors -and $errors.IsCompleted) {
                $line=$errors.GetAwaiter().GetResult()
                if ($null -eq $line) { $errors=$null; break }
                if ($showProgress -and $line -cmatch '\A\{"schemaVersion":1,"phase":"(downloaded|staged|applying|verified)"\}\z') {
                    $script:SetupUpdateCheckpoint=$Matches[1]
                    $phase=@{downloaded='package-verified';staged='tools-staged';applying='installing';verified='readback'}[$Matches[1]]
                    Write-SetupUpdateProgress $phase
                }
                $errors=$child.StandardError.ReadLineAsync()
            }
            if (-not $done -and $clock.ElapsedMilliseconds-$lastBeat -ge 4000) {
                Write-SetupHeartbeat
                $lastBeat=$clock.ElapsedMilliseconds
            }
        } until ($done)
        $json=$output.GetAwaiter().GetResult().TrimEnd("`r","`n")
        if ($json.Length -gt 8192 -or $json -match '[\r\n]') { throw 'APPROVED_RELEASE_READBACK' }
        $record=ConvertFrom-SetupJson $json
        if ($child.ExitCode -ne 0) {
            # The adapter has already written its sanitized child evidence and
            # journal in this user's profile. Preserve them as written.
            if ((Get-SetupField $record 'code') -ceq 'APPROVED_RELEASE_CONTRACT') { throw 'APPROVED_RELEASE_CONTRACT' }
            throw 'APPROVED_RELEASE_INCOMPLETE'
        }
        return $record
    } finally {
        if (-not $child.HasExited) { $child.Kill() }
        $child.Dispose()
    }
}

function Set-SetupActiveRuntime($Runtime) {
    if (-not (Test-SetupShape $Runtime @('version','runtimeSha256','packageRoot','cli','mcp','daily')) -or
        -not (Test-SetupDigest $Runtime.runtimeSha256) -or
        $Runtime.version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z') { throw 'APPROVED_RELEASE_READBACK' }
    foreach ($file in @($Runtime.cli,$Runtime.mcp,$Runtime.daily)) {
        $null=Assert-PlainPath $file
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'APPROVED_RELEASE_RUNTIME' }
    }
    $script:Brain=$Runtime.cli
}

function Invoke-SetupUpdateBridge {
    if ($null -eq $script:SetupBasePin -or $null -ne $script:SetupUpdateProof) { return }
    $script:SetupUpdateCheckpoint=$null
    Write-VisualDiagnosticStage 'finish'
    $proof=Invoke-SetupUpdateAdapter '--finish-before-first-load'
    if (-not (Test-SetupShape $proof @('schemaVersion','status','runtime','versions','readback')) -or
        $proof.schemaVersion -ne 1 -or $proof.status -cnotin @('current','updated') -or
        -not (Test-SetupShape $proof.readback @('prepared','lifecycleComplete')) -or
        $proof.readback.prepared -isnot [bool] -or -not $proof.readback.prepared -or
        $proof.readback.lifecycleComplete -isnot [bool] -or
        ($proof.status -ceq 'updated' -and -not $proof.readback.lifecycleComplete) -or
        -not (Test-SetupShape $proof.versions @('package','cli','manifest','worker')) -or
        @('package','cli','manifest','worker' | Where-Object { (Get-SetupField $proof.versions $_) -cne $proof.runtime.version }).Count) {
        throw 'APPROVED_RELEASE_READBACK'
    }
    $active=Invoke-SetupUpdateAdapter '--resolve'
    if ((Get-SetupBinding $active) -cne (Get-SetupBinding $proof.runtime)) { throw 'APPROVED_RELEASE_READBACK' }
    Set-SetupActiveRuntime $active
    $script:SetupUpdateProof=$proof
    Write-SetupUpdateProgress 'verified' $active.version
}
