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
function Read-VisualReply($Event) { $script:ReplyCalls++;return @{protocol=1;id=$Event.id;seq=$Event.seq;action=$script:Reply} }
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
    return $script:HealthReady
}
function Start-Sleep([int]$Seconds) { $script:Sleeps++;$script:Clock+=$Seconds }
function Start-RemainingFirstFiles { $script:Calls.Add('remaining') }
function Get-HelpNoteFolders { return @(Join-Path $env:HOME 'visible-notes') }
function Open-HelpNote([string]$Path) {
    $script:NoteOpens++
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'FIXTURE_NOTE_NOT_SAVED' }
    $script:OpenedNote=$Path
}
function Reset-Events {
    $file=Join-Path $env:HOME 'events.jsonl'
    if (Test-Path $file) { Move-Item $file ($file+'.previous-'+[Guid]::NewGuid().ToString('N')) }
    $null=Write-VisualEvent 'kit' 'tools';$null=Write-VisualEvent 'kit' 'kit'
}
function Events { return @(Get-Content (Join-Path $env:HOME 'events.jsonl') | ForEach-Object { $_ | ConvertFrom-Json }) }
function New-Run {
    $script:Run=Join-Path $env:HOME ('run-'+[Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path (Join-Path $script:Run 'kit') -Force
    [IO.File]::WriteAllText((Join-Path $script:Run 'kit\google-desktop-client.json'),'{"fixture":true}')
    [IO.File]::WriteAllText((Join-Path $script:Run 'START-READY.txt'),'Preparation completed; this is not setup or release acceptance.')
    $script:Manifest=Join-Path $script:Run 'fixture.manifest.json';$script:Brain=Join-Path $script:Run 'fixture-product.mjs'
    $script:SelectedFolder=Join-Path $env:HOME 'chosen-files';$null=New-Item -ItemType Directory -Path $script:SelectedFolder -Force
    $script:Calls.Clear();$script:Reached.Clear();$script:NativeConfirms=0;$script:ReplyCalls=0;$script:PickerCalls=0;$script:Disposes=0;$script:LocalChecks=0
    $script:HealthCalls=0;$script:HealthBudgets=@();$script:HealthAdvance=1;$script:HealthReady=$true;$script:Clock=0;$script:Sleeps=0
    $script:Reply='continue';$script:RejectQuestion='';$script:PickerCancel=$false;$script:FailMode='';$script:NodeCalls=0;$script:NoteOpens=0;$script:OpenedNote=''
    # Native child boundary double: in-process only. No node, shell, browser or credential helper can run.
    $script:Node={
        $script:NodeCalls++
        $exit=0
        if ($script:FailMode -and ($args -ccontains $script:FailMode)) { $exit=17 }
        Set-Variable -Name LASTEXITCODE -Value $exit -Scope 1
        # A real native child also sets the global value; callers may read it after a nested wrapper returns.
        $global:LASTEXITCODE = $exit
    }
    Reset-Events
}
function Run-Numbered { Invoke-NumberedFlow 2 { param($Number) Invoke-NumberedStage $Number } { $script:Calls.Add('open') } }
New-Run
Run-Numbered
$events=Events
Check ($script:PickerCalls -eq 1 -and $script:Disposes -eq 2 -and $script:ReplyCalls -eq 1 -and $script:NativeConfirms -ge 6) 'one-real-picker-and-original-native-approvals'
Check ($script:Reached.Contains('bounded-setup-command') -and $script:Reached.Contains('google-wizard-file-present') -and $script:NodeCalls -ge 5) 'real-numbered-stages-reached-only-fixture-child-boundaries'
Check ($script:Calls.Contains('remaining') -and $script:Calls.Contains('open') -and $script:HealthCalls -eq 1) 'green-numbered-flow-reaches-open-after-health-and-all-stages'
Check ((@($events | Where-Object {$_.step -ceq 'folder'}).Count -eq 1) -and (@($events | Where-Object {$_.step -ceq 'cloudflare'}).Count -eq 1) -and (@($events | Where-Object {$_.step -ceq 'first-check-wait'}).Count -eq 1)) 'real-engine-emits-folder-cloudflare-and-first-check'
Check (@($events[-1].completed).Count -eq 5 -and $events[-1].completed -ccontains 'claude') 'completion-only-after-last-successful-stage-marker'
$state=Get-Content (Join-Path $script:Run 'CREATE-STARTED.json') -Raw | ConvertFrom-Json
Check (@($state.arguments).Count -eq 7 -and $state.arguments[5] -ceq '--path' -and $state.arguments[6] -ceq $script:SelectedFolder) 'exact-one-folder-forwarded-in-original-saved-arguments'
$positions=@{}
foreach ($id in @('folder','cloudflare','create','first-check-wait','google-wait','connect-claude')) { $positions[$id]=[int](@($events | Where-Object {$_.step -ceq $id})[0].seq) }
Check ($positions.folder -lt $positions.cloudflare -and $positions.cloudflare -lt $positions.create -and $positions.create -lt $positions.'first-check-wait' -and $positions.'first-check-wait' -lt $positions.'google-wait' -and $positions.'google-wait' -lt $positions.'connect-claude') 'actual-native-event-order-through-complete-real-path'
$script:NodeCalls=0;$script:Calls.Clear();Reset-Events
Run-Numbered
Check ($script:NodeCalls -eq 0 -and @((Events)[-1].completed).Count -eq 5 -and $script:Calls.Contains('open')) 'validated-resume-restores-progress-without-rerunning-child'
[IO.File]::WriteAllText((Join-Path $script:Run 'GOOGLE-CONNECTED.txt'),'fixture invalid marker')
$script:Calls.Clear();Reset-Events;$before=$script:LocalChecks;$caught=$false
$resumeProgress=@((Events)[-1].completed)
Check ($resumeProgress.Count -eq 2 -and $resumeProgress -ccontains 'tools' -and $resumeProgress -ccontains 'kit') 'tampered-resume-starts-with-only-preparation-progress'
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'STAGE_STATE_UNRECOGNIZED' }
Check ($caught -and $script:LocalChecks -gt $before -and -not $script:Calls.Contains('open')) 'tampered-resume-stops-after-reaching-original-marker-validation'
New-Run;$script:Reply='cancel';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'SETUP_NOT_APPROVED' }
$state=Get-Content (Join-Path $script:Run 'CREATE-STARTED.json') -Raw | ConvertFrom-Json
Check ($caught -and $script:ReplyCalls -eq 1 -and $script:PickerCalls -eq 1 -and @($state.arguments).Count -eq 7 -and $script:Reached.Contains('setup-approval') -and $script:NodeCalls -eq 0 -and -not $script:Calls.Contains('open')) 'cloudflare-cancel-reaches-native-approval-and-nonempty-plan-before-no-child'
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
Check ($caught -and $script:Reached.Contains('first-files-health-wait') -and $script:HealthCalls -eq 40 -and $script:Clock -eq 600 -and @($script:HealthBudgets | Where-Object {$_ -gt 15 -or $_ -le 0}).Count -eq 0) 'original-ten-minute-deadline-and-bounded-health-budgets'
Check (-not $script:Calls.Contains('open') -and -not $script:Calls.Contains('remaining') -and -not (Test-Path (Join-Path $script:Run 'NUMBER-2-DONE.txt')) -and @((Events)[-1].completed).Count -eq 2) 'timeout-keeps-create-incomplete-and-never-opens-next-stage'
Stop-Launch $script:FailureNext
Check ($script:NoteOpens -eq 1 -and (Test-Path $script:OpenedNote) -and (Get-Content $script:OpenedNote -Raw).Contains('10 minutes') -and @((Events) | Where-Object {$_.step -ceq 'first-check-stop'}).Count -eq 1 -and (Events)[-1].step -ceq 'stop') 'timeout-preserves-original-saved-help-note-and-shows-visual-help'
New-Run;$script:HealthAdvance=600;$caught=$false
try { Wait-FirstFilesReady } catch { $caught=$_.Exception.Message -ceq 'FIRST_FILES_NOT_READY' }
Check ($caught -and $script:HealthCalls -eq 1 -and $script:HealthReady -and $script:Clock -eq 600) 'late-healthy-result-does-not-escape-original-deadline'
New-Run;$script:FailMode='smoke';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'PRODUCT_SMOKE_FAILED' }
Check ($caught -and $script:HealthCalls -eq 1 -and $script:NodeCalls -eq 5 -and $script:Sleeps -eq 3 -and -not $script:Calls.Contains('open')) 'failed-public-check-reaches-four-original-retries-and-stops'
New-Run;$script:FailMode='google';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'GOOGLE_CONNECT_FAILED' }
Check ($caught -and $script:Reached.Contains('google-file-present') -and @((Events)[-1].completed).Count -eq 3 -and -not (Test-Path (Join-Path $script:Run 'GOOGLE-CONNECTED.txt')) -and -not $script:Calls.Contains('open')) 'failed-google-never-marks-connected-or-opens-Claude'
New-Run;$script:FailMode='--apply';$caught=$false
try { Run-Numbered } catch { $caught=$_.Exception.Message -ceq 'PRODUCT_STEP_FAILED' }
Check ($caught -and $script:Reached.Contains('claude-apply') -and @((Events)[-1].completed).Count -eq 4 -and -not (Test-Path (Join-Path $script:Run 'CLAUDE-CONNECTED.txt')) -and -not $script:Calls.Contains('open')) 'failed-Claude-apply-never-marks-complete'
# Hash and anchor rejection are tested on private copies, then followed by the real green compiler.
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
Write-Host ('SUMMARY real-engine '+$script:Count+'/'+$script:Count+' passed')
