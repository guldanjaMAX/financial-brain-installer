# MAIN Windows PowerShell 5.1 only. Real compiled engine, synthetic files and in-process command doubles.
[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$source=Join-Path $Root 'source\setup-exe'
$env:HOME=Join-Path $Root ('home-real-engine-'+[Guid]::NewGuid().ToString('N'))
$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $env:HOME 'local'
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_SETUP_SESSION=$env:HOME;$env:BRAIN_SETUP_PARENT_PID=[string]$PID
$null=New-Item -ItemType Directory -Path (Join-Path $env:HOME 'ui') -Force
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA -Force
Copy-Item (Join-Path $Root 'ui\flow.json') (Join-Path $env:HOME 'ui\flow.json')
Copy-Item (Join-Path $source 'engine-hooks.json') (Join-Path $env:HOME 'engine-hooks.json')
$env:BRAIN_LAUNCHCTL=Join-Path $env:HOME 'fixture-launchctl'
[IO.File]::WriteAllText($env:BRAIN_LAUNCHCTL,'fixture command is never invoked')
$fixtureKey=Join-Path $env:HOME 'fixture-admin-key.txt'
[IO.File]::WriteAllText($fixtureKey,('fixture-'+[Guid]::NewGuid().ToString('N')))
@{admin_key_file=$fixtureKey} | ConvertTo-Json | Set-Content (Join-Path $env:HOME 'fixture-config.json')
. (Join-Path $source 'visual-bridge.ps1')
. (Join-Path $source 'engine-observer.ps1')
$script:Count=0
function Check($Value,[string]$Name) { if (-not $Value) { throw ('REAL_ENGINE_RED '+$Name) }; $script:Count++;Write-Host ('PASS '+$Name) }
$fixture=Join-Path $Root 'tests\fixtures\engine'
foreach ($file in @((Join-Path $source 'engine\setup.ps1'),(Join-Path $fixture 'start.ps1'),(Join-Path $fixture 'steps.ps1'))) {
    $compiled=Get-VisualEngineScript $file
    Check ($compiled.File -ceq [IO.Path]::GetFullPath($file)) ('compiled-with-original-location-'+[IO.Path]::GetFileName($file))
}
# Same compiler as runtime. No CLI or engine entrypoint is run when loading FunctionsOnly.
. (Get-VisualEngineScript (Join-Path $fixture 'steps.ps1')) -StepsFunctionsOnly
# This is the standalone compatibility path. Stage one covers the visual broker separately.
$sessionRoot=$env:BRAIN_SETUP_SESSION
$env:BRAIN_SETUP_SESSION=$null
Add-Type -AssemblyName System.Windows.Forms
$script:Calls=New-Object 'System.Collections.Generic.List[string]'
$script:RealLocalGuard=(Get-Command Assert-LocalPath).ScriptBlock
function Assert-LocalPath([string]$Path) { $script:LocalChecks++; & $script:RealLocalGuard $Path }
function Get-FirstFilesBlockedFolders { return @($env:USERPROFILE) }
function Show-YesNo([string]$Text) {
    $script:NativeConfirms++
    if ($Text.StartsWith('Set up the optional paid')) { return $false }
    if ($script:RejectQuestion -and $Text.StartsWith($script:RejectQuestion)) { return $false }
    return $true
}
# Passkey option C dialogs (Windows Hello check and the three-button choice) are native edges; their own
# behaviour is covered by the kit's passkey native suite. Here they answer like the original Yes confirmation.
function Get-WindowsHelloAvailability { $script:Reached.Add('hello-check'); return 'Ready' }
function Show-PasskeyChoice([switch]$OfferSetup) {
    $script:NativeConfirms++
    if ($script:RejectQuestion -and 'Client only: did the page confirm your passkey'.StartsWith($script:RejectQuestion)) { return 'stop' }
    if ($OfferSetup) { return 'create' }
    return 'verified'
}
# Numbered stage 4 now checks local Claude sign-in before preview and approval.
# Model that prerequisite explicitly so the green flow reaches the real connect stage on every host.
function Find-Claude { return 'fixture-claude.exe' }
function Invoke-ClaudeAuthStatus([string]$Claude) {
    if ($Claude -cne 'fixture-claude.exe') { throw 'UNEXPECTED_FIXTURE_CLAUDE' }
    $script:ClaudeAuthChecks++
    return $script:ClaudeAuthExit
}
function Read-VisualReply { throw 'TEXT_PATH_UNEXPECTED_VISUAL_REPLY' }
# The real picker runs; doubles implement only its native dialog edges and never show a window.
function New-Object([string]$TypeName) {
    if ($TypeName -ceq 'System.Windows.Forms.Form') {
        $form=[pscustomobject]@{TopMost=$false;StartPosition=''}
        $form | Add-Member ScriptMethod Dispose {$script:Disposes++}
        return $form
    }
    if ($TypeName -ceq 'System.Windows.Forms.FolderBrowserDialog') {
        $picker=[pscustomobject]@{Description='';ShowNewFolderButton=$true;SelectedPath=''}
        $picker | Add-Member ScriptMethod ShowDialog {
            param($Owner)
            $script:PickerCalls++
            $this.SelectedPath=$script:SelectedFolder
            if ($script:PickerCancel) { return [System.Windows.Forms.DialogResult]::Cancel }
            return [System.Windows.Forms.DialogResult]::OK
        }
        $picker | Add-Member ScriptMethod Dispose {$script:Disposes++}
        return $picker
    }
    throw 'UNEXPECTED_FIXTURE_CONSTRUCTION'
}
function Get-ProductPlan([string]$Intent) {
    $script:Calls.Add('plan-'+$Intent)
    if ($Intent -ceq 'first_brain') {
        return [pscustomobject]@{schema_version=5;mode='read_only_plan';manifest=[pscustomobject]@{exists=$false;record_state='not_created'};routing=[pscustomobject]@{intent='first_brain';action='fresh_setup';status='fresh_setup_ready';issue_code=$null}}
    }
    return [pscustomobject]@{manifest=[pscustomobject]@{final_hostname='fixture.invalid';final_hostname_invalid=$false;record_state='provisioned'}}
}
function Get-ReadinessSeconds { return [double]$script:Clock }
function Invoke-HealthCommand([double]$Seconds) {
    $script:HealthCalls++;$script:HealthBudgets+=@($Seconds);$script:Clock+=$script:HealthAdvance
    $script:Calls.Add('health')
    return $script:HealthReady
}
function Start-Sleep([int]$Seconds) { $script:Sleeps++;$script:Clock+=$Seconds }
function Start-RemainingFirstFiles { $script:Calls.Add('remaining') }
function Get-HelpNoteFolders { return @(Join-Path $env:HOME 'visible-notes') }
$null=New-Item -ItemType Directory -Path (Join-Path $env:HOME 'visible-notes') -Force
function Open-HelpNote([string]$Path) {
    $script:NoteOpens++
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'FIXTURE_NOTE_NOT_SAVED' }
    $script:OpenedNote=$Path
}
function New-Run {
    $script:Run=Join-Path $env:HOME ('run-'+[Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path (Join-Path $script:Run 'kit') -Force
    [IO.File]::WriteAllText((Join-Path $script:Run 'kit\google-desktop-client.json'),'{"fixture":true}')
    [IO.File]::WriteAllText((Join-Path $script:Run 'START-READY.txt'),'Preparation completed; this is not setup or release acceptance.')
    $script:Manifest=Join-Path $script:Run 'fixture.manifest.json';$script:Brain=Join-Path $script:Run 'fixture-product.mjs'
    $script:SelectedFolder=Join-Path $env:HOME 'chosen-files';$null=New-Item -ItemType Directory -Path $script:SelectedFolder -Force
    $script:Calls.Clear();$script:Reached.Clear();$script:NativeConfirms=0;$script:ReplyCalls=0;$script:PickerCalls=0;$script:Disposes=0;$script:LocalChecks=0
    $script:HealthCalls=0;$script:HealthBudgets=@();$script:HealthAdvance=1;$script:HealthReady=$true;$script:Clock=0;$script:Sleeps=0
    $script:ClaudeAuthChecks=0;$script:ClaudeAuthExit=0
    $script:Reply='continue';$script:RejectQuestion='';$script:PickerCancel=$false;$script:FailMode='';$script:NodeCalls=0;$script:NoteOpens=0;$script:OpenedNote=''
    # Native child boundary double: in-process only. No node, shell, browser or credential helper can run.
    $script:Node={
        $script:NodeCalls++
        $exit=0
        if ($script:FailMode -and ($args -ccontains $script:FailMode)) { $exit=17 }
        if ($args -ccontains 'smoke') {
            if ($script:FailMode -ceq 'smoke-address') {
                $exit=17
                'Smoke result: INSTALL_SMOKE_INGEST_UNCONFIRMED HTTP 404 retry=address'
            } elseif ($script:FailMode -ceq 'smoke') {
                'fail source freshness receipt was not accepted (409): fixture conflict'
            }
        }
        Set-Variable -Name LASTEXITCODE -Value $exit -Scope 1
        # A real native child also sets the global value; callers may read it after a nested wrapper returns.
        $global:LASTEXITCODE = $exit
    }
}
function Run-Numbered { Invoke-NumberedFlow 2 { param($Number) Invoke-NumberedStage $Number } { $script:Calls.Add('open') } }
New-Run
Run-Numbered
Check ($script:PickerCalls -eq 1 -and $script:Disposes -eq 2 -and $script:ReplyCalls -eq 0 -and $script:NativeConfirms -ge 6) 'one-real-picker-and-original-native-approvals'
Check ($script:Reached.Contains('bounded-setup-command') -and $script:Reached.Contains('google-wizard-file-present') -and $script:NodeCalls -ge 5) 'real-numbered-stages-reached-only-fixture-child-boundaries'
Check ($script:HealthCalls -eq 1 -and $script:ClaudeAuthChecks -eq 1 -and $script:Reached.Contains('claude-apply') -and
    (Test-Path -LiteralPath (Join-Path $script:Run 'CLAUDE-CONNECTED.txt') -PathType Leaf) -and
    $script:Calls.IndexOf('health') -lt $script:Calls.IndexOf('remaining') -and
    $script:Calls.IndexOf('remaining') -lt $script:Calls.IndexOf('open')) 'green-numbered-flow-reaches-open-after-health-and-all-stages'
$state=Get-Content (Join-Path $script:Run 'CREATE-STARTED.json') -Raw | ConvertFrom-Json
Check (@($state.arguments).Count -eq 7 -and $state.arguments[5] -ceq '--path' -and $state.arguments[6] -ceq $script:SelectedFolder) 'exact-one-folder-forwarded-in-original-saved-arguments'
$script:NodeCalls=0;$script:Calls.Clear()
Run-Numbered
Check ($script:NodeCalls -eq 0 -and $script:Calls.Contains('open')) 'validated-resume-restores-progress-without-rerunning-child'
[IO.File]::WriteAllText((Join-Path $script:Run 'GOOGLE-CONNECTED.txt'),'fixture invalid marker')
$script:Calls.Clear();$before=$script:LocalChecks;$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'STAGE_STATE_UNRECOGNIZED' }
Check ($caught -and $script:LocalChecks -gt $before -and -not $script:Calls.Contains('open')) 'tampered-resume-stops-after-reaching-original-marker-validation'
New-Run;$script:RejectQuestion='Approve these changes:';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'SETUP_NOT_APPROVED' }
Check ($caught -and $script:Reached.Contains('setup-approval') -and $script:NativeConfirms -eq 2 -and $script:ReplyCalls -eq 0 -and $script:NodeCalls -eq 0) 'visual-layer-cannot-bypass-original-setup-consent'
New-Run;$script:PickerCancel=$true
Run-Numbered
$state=Get-Content (Join-Path $script:Run 'CREATE-STARTED.json') -Raw | ConvertFrom-Json
Check ($script:Reached.Contains('picker-cancel') -and @($state.arguments).Count -eq 5 -and $script:Calls.Contains('open')) 'no-folder-green-control-keeps-original-explicit-approval'
New-Run;$script:PickerCancel=$true;$script:RejectQuestion='Set up without';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'FOLDER_CANCEL_STOP' }
Check ($caught -and $script:Reached.Contains('picker-cancel') -and $script:PickerCalls -eq 1 -and $script:NativeConfirms -eq 1 -and $script:NodeCalls -eq 0) 'no-folder-refusal-reaches-picker-decision-without-defaulting-to-a-folder'
New-Run;$script:SelectedFolder=$env:USERPROFILE;$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'FIRST_FILES_FOLDER_TOO_BROAD' }
Check ($caught -and $script:Reached.Contains('first-files-folder-guard') -and $script:PickerCalls -eq 1 -and $script:Disposes -eq 2 -and $script:NodeCalls -eq 0) 'broad-folder-rejected-at-original-guard-after-real-picker'
New-Run;$script:HealthReady=$false;$script:HealthAdvance=0;$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'FIRST_FILES_NOT_READY' }
Check ($caught -and $script:Reached.Contains('first-files-health-wait') -and $script:HealthCalls -eq 60 -and $script:Clock -eq 900 -and @($script:HealthBudgets | Where-Object {$_ -gt 15 -or $_ -le 0}).Count -eq 0) 'fifteen-minute-deadline-and-bounded-health-budgets'
Check (-not $script:Calls.Contains('open') -and -not $script:Calls.Contains('remaining') -and -not (Test-Path (Join-Path $script:Run 'NUMBER-2-DONE.txt'))) 'timeout-keeps-create-incomplete-and-never-opens-next-stage'
Stop-Launch $script:FailureNext
Check ($script:NoteOpens -eq 1 -and (Test-Path $script:OpenedNote) -and (Get-Content $script:OpenedNote -Raw).Contains('15 minutes')) 'text-timeout-preserves-original-saved-help-note'
New-Run;$script:HealthAdvance=900;$caught=$false
try { Wait-FirstFilesReady } catch { $caught=$_.Exception.Message -ceq 'FIRST_FILES_NOT_READY' }
Check ($caught -and $script:HealthCalls -eq 1 -and $script:HealthReady -and $script:Clock -eq 900) 'late-healthy-result-does-not-escape-fifteen-minute-deadline'
New-Run;$script:FailMode='smoke';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'PRODUCT_SMOKE_FAILED' }
Check ($caught -and $script:HealthCalls -eq 1 -and $script:NodeCalls -eq 2 -and $script:Sleeps -eq 0 -and
    $script:SmokeHttp -ceq '409' -and -not $script:Calls.Contains('open')) 'public-note-source-conflict-stops-after-one-attempt'
New-Run;$script:FailMode='smoke-address';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'PRODUCT_SMOKE_FAILED' }
Check ($caught -and $script:HealthCalls -eq 1 -and $script:NodeCalls -eq 5 -and $script:Sleeps -eq 3 -and
    -not $script:Calls.Contains('open')) 'public-note-transient-address-failure-reaches-four-attempts'
New-Run;$script:FailMode='google';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'GOOGLE_CONNECT_FAILED' }
Check ($caught -and $script:Reached.Contains('google-file-present') -and -not (Test-Path (Join-Path $script:Run 'GOOGLE-CONNECTED.txt')) -and -not $script:Calls.Contains('open')) 'failed-google-never-marks-connected-or-opens-Claude'
New-Run;$script:FailMode='--apply';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'PRODUCT_STEP_FAILED' }
Check ($caught -and $script:Reached.Contains('claude-apply') -and -not (Test-Path (Join-Path $script:Run 'CLAUDE-CONNECTED.txt')) -and -not $script:Calls.Contains('open')) 'failed-Claude-apply-never-marks-complete'
New-Run;$script:ClaudeAuthExit=1
$pendingOutput=@(Run-Numbered 6>&1 | ForEach-Object { $_.ToString() })
Check ($script:ClaudeAuthChecks -eq 1 -and -not $script:Reached.Contains('claude-preview') -and
    -not (Test-Path -LiteralPath (Join-Path $script:Run 'CLAUDE-CONNECTED.txt')) -and
    $script:Calls.Contains('remaining') -and -not $script:Calls.Contains('open') -and
    $pendingOutput -ccontains 'Connect Claude to finish. Open Claude Code and sign in.') 'signed-out-Claude-stays-pending-without-opening'
# Hash and anchor rejection are tested on private copies, then followed by the real green compiler.
$env:BRAIN_SETUP_SESSION=$sessionRoot
$drift=Join-Path $env:HOME 'start.ps1'
Copy-Item (Join-Path $fixture 'start.ps1') $drift
[IO.File]::AppendAllText($drift,"`n# fixture source drift")
$caught=$false
try { $null=Get-VisualEngineScript $drift } catch { $caught=$_.Exception.Message -ceq 'VISUAL_ENGINE_SOURCE_CHANGED' }
Check ($caught -and (Test-Path $drift)) 'source-drift-reaches-real-hash-decision'
$planPath=Join-Path $env:HOME 'engine-hooks.json';$originalPlan=Get-Content $planPath -Raw
$plan=$originalPlan | ConvertFrom-Json;$plan.files.'start.ps1'.hooks[0].anchor='fixture absent anchor'
$plan | ConvertTo-Json -Depth 12 | Set-Content $planPath
$caught=$false
try { $null=Get-VisualEngineScript (Join-Path $fixture 'start.ps1') } catch { $caught=$_.Exception.Message -ceq 'VISUAL_ENGINE_ANCHOR_CHANGED' }
Check $caught 'anchor-drift-reaches-real-matching-decision'
[IO.File]::WriteAllText($planPath,$originalPlan)
Check ($null -ne (Get-VisualEngineScript (Join-Path $fixture 'start.ps1'))) 'green-compiler-control-after-both-drift-rejections'

# The saved creation proof and real numbered loop run with only the product boundary doubled.
$script:ReconnectIdentity=@{accountId='fixture-account';manifestIdentity=('b'*64)}
$script:ReconnectManifest=$script:ReconnectIdentity.manifestIdentity
function Read-SetupSavedState([string]$Path) {
    if ($Path -cne (Join-Path $script:Run 'CREATE-STARTED.json')) { throw 'UNEXPECTED_RECONNECT_PATH' }
    return @{identity=$script:ReconnectIdentity;choicesDigest=('d'*64);choices=@{schema=2}}
}
function Invoke-InstallerKitOperation([string]$Operation,$Payload) {
    switch -CaseSensitive ($Operation) {
        'creation-status' {
            if ($Payload.accountId -cne $script:ReconnectIdentity.accountId -or $Payload.choicesDigest -cne ('d'*64)) { throw 'UNEXPECTED_RECONNECT_SCOPE' }
            return @{status='verified';accountId=$Payload.accountId;manifestIdentity=$script:ReconnectManifest}
        }
        'stage-status' {
            if ($Payload.stage -cne 'journey') { throw 'UNEXPECTED_RECONNECT_STAGE' }
            return @{status='verified'}
        }
        'reopen' { return @{status='verified';manifestIdentity=$script:ReconnectIdentity.manifestIdentity} }
        default { throw 'UNEXPECTED_RECONNECT_OPERATION' }
    }
}
function Get-VisualEventLog { Get-Content -LiteralPath (Join-Path $sessionRoot 'events.jsonl') | ConvertFrom-Json }
function Invoke-VisualClaudeReadiness([string]$Claude) {
    if ($Claude -cne 'fixture-claude.exe') { throw 'UNEXPECTED_RECONNECT_CLAUDE' }
    $script:Calls.Add('claude-sign-in')
}
$env:BRAIN_SETUP_RECONNECT_HOST='fixture.invalid'
foreach ($target in @(@{provider='google';number=3},@{provider='claude';number=4})) {
    New-Run
    $eventsPath=Join-Path $sessionRoot 'events.jsonl'
    if (Test-Path -LiteralPath $eventsPath) { Move-Item -LiteralPath $eventsPath -Destination ($eventsPath+'.'+$target.provider) }
    Save-Stage 'NUMBER-2-DONE.txt'
    $env:BRAIN_SETUP_RECONNECT=$target.provider
    $null=Write-VisualEvent 'kit' @('tools','kit')
    Invoke-NumberedFlow 2 { param($Number) $script:Calls.Add('stage-'+$Number) } { throw 'UNEXPECTED_LEGACY_OPEN' }
    $event=@(Get-VisualEventLog)[-1]
    $expected=@('plan-existing_this_computer')
    if ($target.provider -ceq 'claude') { $expected+='claude-sign-in' }
    $expected+=@(('stage-'+$target.number),'plan-existing_this_computer') # Recheck the host for the saved Finish context.
    Check (($script:Calls -join ',') -ceq ($expected -join ',') -and
        ($event.completed -join ',') -ceq 'tools,kit,create') ('reconnect-revalidates-creation-and-opens-only-'+$target.provider)
}
$script:Calls.Clear();$script:ReconnectManifest='c'*64;$caught=$false
try { Invoke-NumberedFlow 2 { param($Number) $script:Calls.Add('stage-'+$Number) } { throw 'UNEXPECTED_LEGACY_OPEN' } }
catch { $caught=$_.Exception.Message -ceq 'SETUP_RESUME_HELP' }
Check ($caught -and ($script:Calls -join ',') -ceq 'plan-existing_this_computer') 'reconnect-refuses-changed-creation-proof-before-running-a-connection'
$script:Calls.Clear();$script:ReconnectManifest=$script:ReconnectIdentity.manifestIdentity;$env:BRAIN_SETUP_RECONNECT_HOST='other.invalid';$caught=$false
try { Invoke-NumberedFlow 2 { param($Number) $script:Calls.Add('stage-'+$Number) } { throw 'UNEXPECTED_LEGACY_OPEN' } }
catch { $caught=$_.Exception.Message -ceq 'SETUP_RESUME_HELP' }
Check ($caught -and ($script:Calls -join ',') -ceq 'plan-existing_this_computer') 'reconnect-refuses-a-different-address-before-running-a-connection'
$env:BRAIN_SETUP_RECONNECT=$null
$env:BRAIN_SETUP_RECONNECT_HOST=$null
Write-Host ('SUMMARY real-engine '+$script:Count+'/'+$script:Count+' passed')
