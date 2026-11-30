param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
if (-not $Root -or -not $Output) { throw 'FIXTURE_PATHS_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root)
$null=New-Item -ItemType Directory -Force -Path $Output
$Output=(Resolve-Path -LiteralPath $Output).Path
$env:HOME=$Output
$env:USERPROFILE=$Output
$env:LOCALAPPDATA=$Output
$env:TEMP=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_LAUNCHCTL=Join-Path $Output 'fixture-launchctl'
$env:BRAIN_ADMIN_KEY_FILE=Join-Path $Output 'fixture-admin-path'
$env:BRAIN_SETUP_SESSION=$null
$helper=Join-Path $Root 'machine-prep/setup-exe/visual/source/setup-exe/setup-control.ps1'
$script:baseline=-not (Test-Path -LiteralPath $helper)
if (-not $script:baseline) { . $helper }
. (Join-Path $Root 'steps.ps1') -StepsFunctionsOnly
$script:pass=0; $script:fail=0; $script:planner=0; $script:inventory=0; $script:writes=0
function Check($condition) { if (-not $condition) { throw 'ASSERTION' } }
function Case([string]$Name,[scriptblock]$Run) {
    try { & $Run; $script:pass++; Write-Output "PASS $Name" }
    catch { $script:fail++; Write-Output "FAIL $Name $($_.Exception.Message)" }
}
function Expect-Stop([scriptblock]$Run,[string]$Code) {
    try { & $Run | Out-Null } catch { Check ($_.Exception.Message -ceq $Code); return }
    throw 'EXPECTED_STOP'
}
function New-Plan([bool]$Exists) {
    $script:planner++
    $route=if ($Exists) {
        @{intent='resume_interrupted';action='stop';status='review';issue_code='INSTALL_RECORD_UNPROVEN'}
    } else { @{intent='first_brain';action='fresh_setup';status='fresh_setup_ready';issue_code=$null} }
    $state=if ($Exists) { 'unproven' } else { 'not_created' }
    [pscustomobject]@{schema_version=5;mode='read_only_plan';manifest=[pscustomobject]@{exists=$Exists;record_state=$state};routing=[pscustomobject]$route}
}
$account=('a'*32); $other=('b'*32); $identity=('c'*64)
$script:choices=@{schema=2;revision=1;displayName='Fixture owner';slug='fixture-brain';ocr=$false;folderSelection=@{mode='skip'};answerModel='built-in'}
$script:Run=$Output
$script:Manifest=Join-Path $Output 'fixture-manifest.json'
$script:Brain=Join-Path $Output 'fixture-product.mjs'
$arguments=@('setup',$script:Manifest,'--cloudflare-callback','--cloudflare-account','create')
foreach ($point in @('tools','cloudflare-sign-in','creation-before-persistence','resource-before-marker',
    'passkey-before-marker','google-before-marker','background-load','connection-before-answer','malformed','different-account')) {
    Case "interruption $point prevents create" {
        $script:planner=0; $script:inventory=0; $script:writes=0
        $evidence={ $script:inventory++; @{verified=$true; accountId=$other; manifestIdentity=$identity; resources=@('fixture-resource'); priorRunEnded=$false} }
        if ($script:baseline) {
            $plan=New-Plan $true
            $null=& $evidence
            Invoke-SetupFromPlan $plan $true $true $arguments { $true } { '' } { } { $script:writes++ } 6>$null
        } else {
            $env:BRAIN_SETUP_SESSION='fixture-session'
            $state=@{schema=2;arguments=$arguments;choices=$script:choices;identity=@{accountId=$account;manifestIdentity=$identity}}
            $exists=$point -cnotin @('tools','cloudflare-sign-in','creation-before-persistence')
            $plan=New-Plan $exists
            if ($exists -and $point -cne 'resource-before-marker') {
                $plan.manifest.record_state='provisioned'
                $plan.routing=@{intent='resume_interrupted';action='resume_setup';status='resume_setup_ready';issue_code=$null;creates_new_brain=$false}
            }
            if ($point -ceq 'malformed') { $state=$null }
            if ($point -cin @('cloudflare-sign-in','creation-before-persistence','resource-before-marker')) {
                $state.identity.manifestIdentity=$null
            }
            $evidence={
                $script:inventory++
                @{
                    verified=($point -cne 'cloudflare-sign-in')
                    accountId=$(if ($point -ceq 'different-account') { $other } else { $account })
                    manifestIdentity=$identity; resources=@('fixture-resource')
                    priorRunEnded=($point -cne 'background-load')
                    continuationVerified=($point -cin @('background-load','different-account'))
                    observedCheckpoint=$point
                }
            }
            Expect-Stop { Invoke-VisualSetupFromPlan $plan $true $exists $state $evidence {} { $script:writes++ } } 'SETUP_RESUME_HELP'
        }
        Check ($script:planner -eq 1 -and $script:inventory -eq 1 -and $script:writes -eq 0)
    }
}
$env:BRAIN_SETUP_SESSION=$null
Case 'fresh standalone creates once' {
    $script:writes=0
    Invoke-SetupFromPlan (New-Plan $false) $false $false @() { $true } { '' } {} { $script:writes++ } 6>$null
    Check ($script:writes -eq 1)
}
Case 'model paid without configuration remains pending' {
    $script:Run=Join-Path $Output 'fixture-model'
    $null=New-Item -ItemType Directory -Force -Path $script:Run
    Save-Stage 'SMOKE-DONE.txt'
    Save-Stage 'PASSKEY-DONE.txt'
    function Show-YesNo { $true }
    function Confirm-Private { }
    function Invoke-BrainCommand { }
    if ($script:baseline) { Finish-Creation }
    else { Expect-Stop { Complete-SetupModel 'paid-requested' { @{status='nothing_changed';reason='dashboard_secret_missing'} } } 'MODEL_SETUP_PENDING' }
    Check (-not (Test-Path -LiteralPath (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt')))
}
Case 'same-install continuation uses resume adapter once' {
    Check (-not $script:baseline)
    $script:writes=0; $script:resumes=0; $script:inventory=0
    $plan=New-Plan $true
    $plan.manifest.record_state='provisioned'
    $plan.routing=@{intent='resume_interrupted';action='resume_setup';status='resume_setup_ready';issue_code=$null;creates_new_brain=$false}
    $state=@{schema=2; arguments=$arguments; choices=$script:choices; identity=@{accountId=$account;manifestIdentity=$identity}}
    $linked={ $script:inventory++; @{verified=$true;accountId=$account;manifestIdentity=$identity;resources=@('fixture-resource');priorRunEnded=$true;continuationVerified=$true;finished=$false} }
    Invoke-VisualSetupFromPlan $plan $true $true $state $linked {} { $script:writes++ } { $script:resumes++ }
    Check ($script:writes -eq 0 -and $script:resumes -eq 1 -and $script:inventory -eq 1)
}

if (-not $script:baseline) {
    . (Join-Path (Split-Path -Parent $helper) 'visual-bridge.ps1')
    $env:BRAIN_SETUP_SESSION='fixture-session'
    $env:BRAIN_SETUP_CONTROL_PIPE='fixture-pipe'
    $env:BRAIN_SETUP_CONTROL_RUN='a'*32
    $env:BRAIN_SETUP_CONTROL_BUILD='fixture-build'
    $env:BRAIN_SETUP_CONTROL_CATALOG='b'*64
    function Get-SetupScopeDigest { 'c'*64 }
    function Select-FixtureChoices($Choices) { $env:BRAIN_SETUP_CHOICES=ConvertTo-SetupCanonical $Choices }
    function New-FixtureState($Choices,[string]$Folder) {
        $folderId=if ($Folder) { Get-SetupFolderIdentity $Folder }
        $body=@{schema=2;build='fixture-build';revision=$Choices.revision;choices=$Choices;folderIdentity=$folderId}
        return @{schema=2;arguments=(New-SetupArguments $script:Manifest $Folder);build='fixture-build';choices=$Choices
            folderIdentity=$folderId;choicesDigest=(Get-SetupBinding $body);identity=@{accountId=$account;manifestIdentity=$identity}}
    }
    function New-FixtureRun {
        $script:Run=Join-Path $Output ('fixture-run-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Directory -Path $script:Run
        $script:Manifest=Join-Path $script:Run 'fixture-manifest.json'
    }
    $folder=Join-Path $Output 'fixture-selected'
    $null=New-Item -ItemType Directory -Force -Path $folder
    foreach ($arm in @('cancelled','denied','skip','selected')) {
        Case "fresh visual folder $arm" {
            New-FixtureRun
            $script:writes=0; $script:reviews=0; $script:inventory=0; $script:saves=0
            $script:selectedChoices=$script:choices.Clone()
            $selection='f'*32
            if ($arm -cin @('cancelled','denied','selected')) {
                $script:selectedChoices.folderSelection=@{mode='selected';selectionId=$selection}
            }
            Select-FixtureChoices $script:selectedChoices
            $env:BRAIN_SETUP_FOLDER_SELECTION=if ($arm -ceq 'cancelled') { '{"selectionId":null,"path":null}' }
                else { ConvertTo-SetupCanonical @{selectionId=$selection;path=$folder} }
            function Confirm-SetupAction {
                param($Key,$Context,$Revision,$Binding)
                Check ($Key -ceq 'choices.review' -and $Revision -eq 1 -and (Test-SetupDigest $Binding))
                $script:reviews++
                return $arm -cne 'denied'
            }
            $read={ $script:inventory++; @{verified=$true;accountId=$account;resources=@()} }
            $save={ param($State) $script:saves++; $null=Get-SetupRecordedArguments $State }
            $write={ param($ArgsPassed)
                $script:writes++
                if ($arm -ceq 'selected') { Check ($ArgsPassed.Count -eq 7 -and $ArgsPassed[6] -ceq $folder) }
                else { Check ($ArgsPassed.Count -eq 5) }
            }
            $invoke={ Invoke-VisualSetupFromPlan (New-Plan $false) $false $false $null $read $save $write }
            switch ($arm) {
                'cancelled' { Expect-Stop $invoke 'SETUP_FOLDER_NOT_APPROVED'; Check ($script:reviews -eq 0 -and $script:writes -eq 0) }
                'denied' { Expect-Stop $invoke 'SETUP_CHOICES_NOT_APPROVED'; Check ($script:reviews -eq 1 -and $script:writes -eq 0) }
                default { & $invoke; Check ($script:reviews -eq 1 -and $script:saves -eq 1 -and $script:writes -eq 1) }
            }
            Check ($script:inventory -eq 1)
        }
    }
    foreach ($arm in @('pending','wrong-attempt','enrolled-only','enrolled-and-signed-in')) {
        Case "passkey receipt $arm" {
            New-FixtureRun
            $script:reads=0
            $attempt=@{attempt=('a'*24);hostname='fixture.invalid'}
            function Get-SetupClock { [DateTimeOffset]::Parse('2030-01-01T00:00:00Z') }
            $read={
                param($Requested)
                $script:reads++
                Check ($Requested.attempt -ceq $attempt.attempt)
                @{attempt=$(if ($arm -ceq 'wrong-attempt') { 'b'*24 } else { $attempt.attempt })
                    rpId=$attempt.hostname;enrollment=$(if ($arm -ceq 'pending') { 'pending' } else { 'verified' })
                    testSignIn=$(if ($arm -cin @('enrolled-and-signed-in','wrong-attempt')) { 'verified' } else { 'pending' })
                    expiresAt=[DateTimeOffset]::Parse('2030-01-01T00:10:00Z').ToUnixTimeMilliseconds()}
            }
            if ($arm -ceq 'enrolled-and-signed-in') { Complete-SetupPasskey $attempt $read }
            else { Expect-Stop { Complete-SetupPasskey $attempt $read } 'PASSKEY_NOT_VERIFIED' }
            Check ($script:reads -eq 1)
            Check ((Test-Path -LiteralPath (Join-Path $script:Run 'PASSKEY-DONE.txt')) -eq ($arm -ceq 'enrolled-and-signed-in'))
        }
    }
    Case 'choosing the Private built-in model skips the key prompt and all model operations' {
        New-FixtureRun
        $script:SetupSavedState=New-FixtureState $script:choices ''
        function Request-SetupAnswer { throw 'UNEXPECTED_MODEL_PROMPT' }
        function Invoke-InstallerKitOperation { throw 'UNEXPECTED_MODEL_OPERATION' }
        function Write-VisualClaudeStatus($Operation,$State,$Reason) {
            Check ($Operation -ceq 'model' -and $State -ceq 'paused' -and $Reason -ceq 'setup-paused')
        }
        Invoke-VisualAnswerSetup $script:SetupSavedState.identity $script:SetupSavedState.choices.answerModel
        Check (Test-Path -LiteralPath (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt'))
    }
    Case 'verified model completes after one readback' {
        New-FixtureRun
        $script:modelCalls=0
        Complete-SetupModel 'paid-requested' {
            $script:modelCalls++
            @{status='configured';verified=$true;connectionRefreshRequired=$true}
        }
        Check ($script:modelCalls -eq 1 -and (Test-Path -LiteralPath (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt')))
    }
    Case 'visual Claude answers waits for verified readback and retries a pending check' {
        New-FixtureRun
        $script:SetupSavedState=New-FixtureState $script:choices ''
        $script:modelCalls=0
        $script:modelPrompts=0
        $script:modelStates=@()
        function Request-SetupAnswer($Key,$Context,$Revision,$Binding) {
            Check ($Key -ceq 'model.choice' -and $Context.costRevision -ceq ('c'*64) -and $Revision -eq 1 -and (Test-SetupDigest $Binding))
            $script:modelPrompts++
            return @{action='submit';value='paid-requested'}
        }
        function Write-VisualClaudeStatus($Operation,$State,$Reason) {
            Check ($Operation -ceq 'model')
            $script:modelStates+=@($State)
        }
        function Invoke-InstallerKitOperation($Operation,$InputData) {
            Check ($InputData.identity.manifestIdentity -ceq $script:SetupSavedState.identity.manifestIdentity)
            if ($Operation -ceq 'model-status') { return @{status='pending'} }
            Check ($Operation -ceq 'model' -and $InputData.answerModel -ceq 'paid-requested')
            $script:modelCalls++
            if ($script:modelCalls -eq 1) { return @{status='pending'} }
            return @{status='configured';verified=$true;connectionRefreshRequired=$true}
        }
        Invoke-VisualAnswerSetup $script:SetupSavedState.identity 'paid-requested'
        Check ($script:modelPrompts -eq 2 -and $script:modelCalls -eq 2 -and ($script:modelStates -join ',') -ceq 'running,failed,running,verified')
        Check (Test-Path -LiteralPath (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt'))
        $receipt=ConvertFrom-SetupJson ([IO.File]::ReadAllText((Join-Path $script:Run 'CLAUDE-ANSWERS-SETUP.json')))
        Check ($receipt.status -ceq 'verified')
        [IO.File]::WriteAllText($script:Manifest, '{"retrieval":{"answer_model":"claude-opus-5-5","gate_model":"claude-sonnet-5-5"}}')
        Invoke-VisualAnswerSetup $script:SetupSavedState.identity 'paid-requested'
        Check ($script:modelPrompts -eq 2 -and $script:modelCalls -eq 2 -and $script:modelStates[-1] -ceq 'verified')
        [IO.File]::WriteAllText($script:Manifest, '{"retrieval":{}}')
        Expect-Stop { Invoke-VisualAnswerSetup $script:SetupSavedState.identity 'paid-requested' } 'MODEL_SETUP_PENDING'
    }
    Case 'visual Claude answers deferral survives restart and stays bound to the same setup' {
        New-FixtureRun
        $script:SetupSavedState=New-FixtureState $script:choices ''
        $script:modelPrompts=0
        $script:deferCount=0
        $script:modelCalls=0
        function Request-SetupAnswer { $script:modelPrompts++; @{action='skip';value='built-in'} }
        function Invoke-InstallerKitOperation($Operation,$InputData) {
            Check ($Operation -ceq 'model-status')
            $script:modelCalls++
            return @{status='pending'}
        }
        function Write-VisualClaudeStatus($Operation,$State,$Reason) {
            Check ($Operation -ceq 'model' -and $State -ceq 'paused' -and $Reason -ceq 'setup-paused')
            $script:deferCount++
        }
        Invoke-VisualAnswerSetup $script:SetupSavedState.identity 'paid-requested'
        Invoke-VisualAnswerSetup $script:SetupSavedState.identity 'paid-requested'
        Check ($script:modelPrompts -eq 1 -and $script:modelCalls -eq 1 -and $script:deferCount -eq 2)
        Expect-Stop { Invoke-VisualAnswerSetup @{accountId=$account;manifestIdentity=('d'*64)} 'paid-requested' } 'MODEL_SETUP_PENDING'
    }
    Case 'new and old saved argv shapes share strict compatibility reader' {
        New-FixtureRun
        $statePath=Join-Path $script:Run 'CREATE-STARTED.json'
        $choices=$script:choices.Clone()
        $choices.folderSelection=@{mode='selected';selectionId=('f'*32)}
        $state=New-FixtureState $choices $folder
        Save-SetupRecord $statePath $state
        $read=Read-SetupSavedState $statePath
        Check ($read.choices.ocr -is [bool] -and -not $read.choices.ocr -and (Get-SetupSavedFolder $read) -ceq $folder)
        Save-SetupRecord $statePath @{schema=1;arguments=(New-SetupArguments $script:Manifest $folder)} -Replace
        Check ((Get-SetupSavedFolder (Read-SetupSavedState $statePath)) -ceq $folder)
        $env:BRAIN_SETUP_SESSION=$null
        try { Check ((Get-LegacySetupArguments (Read-SetupSavedState $statePath)).Count -eq 7) }
        finally { $env:BRAIN_SETUP_SESSION='fixture-session' }
    }

    foreach ($arm in @('readback-deferred','readback-retried','mismatched-identity')) {
        Case "visual Claude connection $arm" {
            New-FixtureRun
            $script:SetupSavedState=New-FixtureState $script:choices ''
            $script:connectionCalls=0; $script:recoveryChoices=0; $script:authCalls=0
            function Invoke-InstallerKitOperation($Operation,$InputData) {
                Check ($Operation -ceq 'connection')
                $script:connectionCalls++
                if ($script:connectionCalls -gt 1) { return @{status='verified';manifestIdentity=$InputData.identity.manifestIdentity} }
                return @{status='pending';reason='connection_readback_failed'
                    manifestIdentity=$(if ($arm -ceq 'mismatched-identity') { 'd'*64 } else { $InputData.identity.manifestIdentity })}
            }
            function Request-VisualClaudeRecovery($Operation,$Reason) {
                Check ($Operation -ceq 'claude' -and $Reason -ceq 'unverified')
                $script:recoveryChoices++
                if ($arm -ceq 'readback-deferred') { return 'later' }
                return 'open'
            }
            function Find-Claude { 'fixture-claude.exe' }
            function Invoke-VisualClaudeReadiness($Claude) { $script:authCalls++ }
            if ($arm -ceq 'mismatched-identity') {
                Expect-Stop { Invoke-VisualConnectionStep } 'CLAUDE_CONNECTION_UNVERIFIED'
                Check ($script:recoveryChoices -eq 0 -and $script:authCalls -eq 0)
            } elseif ($arm -ceq 'readback-deferred') {
                Check ((Invoke-VisualConnectionStep) -ceq 'pending' -and $script:recoveryChoices -eq 1 -and
                    $script:connectionCalls -eq 1 -and $script:authCalls -eq 0)
            } else {
                Check ($null -eq (Invoke-VisualConnectionStep) -and $script:recoveryChoices -eq 1 -and
                    $script:connectionCalls -eq 2 -and $script:authCalls -eq 1)
            }
            Check (-not (Test-Path -LiteralPath (Join-Path $script:Run 'CLAUDE-CONNECTED.txt')))
        }
    }

    foreach ($arm in @('verified','pending','wrong-identity')) {
        Case "numbered handoff uses bounded journey $arm" {
            New-FixtureRun
            $script:SetupSavedState=New-FixtureState $script:choices ''
            $script:journeyCalls=0; $script:remainingCalls=0; $script:interactiveCalls=0
            $script:observedStages=New-Object 'System.Collections.Generic.List[int]'
            function Invoke-InstallerKitOperation {
                param($Operation,$InputData)
                if ($Operation -ceq 'stage-status') { return @{status='pending'} }
                Check ($Operation -ceq 'journey' -and $InputData.identity.manifestIdentity -ceq $identity)
                $script:journeyCalls++
                return @{status=$arm;manifestIdentity=$(if ($arm -ceq 'wrong-identity') { 'd'*64 } else { $identity })}
            }
            function Start-RemainingFirstFiles { $script:remainingCalls++ }
            $run={ Invoke-NumberedFlow 4 {
                param($Stage)
                $script:observedStages.Add($Stage)
            } { $script:interactiveCalls++ } }
            if ($arm -ceq 'verified') { & $run }
            else { Expect-Stop $run 'SETUP_JOURNEY_PENDING' }
            Check ($script:journeyCalls -eq 1 -and $script:interactiveCalls -eq 0 -and
                ($script:observedStages.ToArray() -join ',') -ceq '2,3,4')
            Check ($script:remainingCalls -eq 0)
        }
    }
    foreach ($arm in @('retained','lost')) {
        Case "background owner is never duplicated after $arm process" {
            New-FixtureRun
            $statePath=Join-Path $script:Run 'CREATE-STARTED.json'
            $choices=$script:choices.Clone()
            $choices.folderSelection=@{mode='selected';selectionId=('f'*32)}
            Save-SetupRecord $statePath (New-FixtureState $choices $folder)
            Save-Stage 'FIRST-FILES-BATCH-DONE.txt'
            $script:Node='fixture-node'
            $script:workerStarts=0
            function Invoke-SetupBackgroundProcess($Startup) {
                $script:workerStarts++
                Check ($Startup.CreateNoWindow -and -not $Startup.UseShellExecute)
                Check ($Startup.EnvironmentVariables.Keys -notcontains 'BRAIN_SETUP_CONTROL_PIPE')
                Check ($Startup.Arguments.Contains($folder) -and $Startup.Arguments.Contains('--worker-lease'))
                if ($arm -ceq 'retained') { return [IO.MemoryStream]::new() }
            }
            if ($arm -ceq 'lost') { Expect-Stop { Start-RemainingFirstFiles } 'FIRST_FILES_WORKER_PENDING' }
            else { Start-RemainingFirstFiles }
            Start-RemainingFirstFiles
            Check ($script:workerStarts -eq 1 -and (Test-Path -LiteralPath (Join-Path $script:Run 'FIRST-FILES-LEASE.json')))
        }
    }
}
Write-Output "TOTAL pass=$script:pass fail=$script:fail"
if ($script:fail) { exit 1 }
