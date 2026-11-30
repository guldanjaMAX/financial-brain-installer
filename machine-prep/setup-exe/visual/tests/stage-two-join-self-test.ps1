param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $Root '../../..'))
$steps=Get-Content -LiteralPath (Join-Path $repo 'steps.ps1') -Raw
$cases=[ordered]@{
    'first-files-deadline-is-fifteen-minutes' = $steps.Contains('(Get-ReadinessSeconds) + 900')
    'public-note-address-retry-is-explicit' = $steps.Contains('$script:SmokeRetryAddress -and $attempt -lt 4')
    'http-conflict-never-qualifies-for-address-retry' = $false
    'passkey-receipt-requires-both-proofs-and-epoch-milliseconds' = $false
}
. (Join-Path $Root 'source/setup-exe/setup-control.ps1')
. (Join-Path $repo 'steps.ps1') -StepsFunctionsOnly
$script:Run=$Root
function Save-Stage([string]$Name) { $script:SavedStage=$Name }
$script:SmokeCode=''; $script:SmokeCodeSource=''; $script:SmokeHttp=''; $script:SmokeRetryAddress=$false
Add-SmokeDiagnostic 'Smoke result: INSTALL_SMOKE_INGEST_UNCONFIRMED HTTP 409 retry=address'
$cases['http-conflict-never-qualifies-for-address-retry']=$script:SmokeHttp -ceq '409' -and -not $script:SmokeRetryAddress
$attempt=@{attempt=('a'*24);hostname='brain.example.invalid'}
$receipt=@{attempt=$attempt.attempt;rpId=$attempt.hostname;enrollment='verified';testSignIn='pending';
    expiresAt=[DateTimeOffset]::UtcNow.AddMinutes(2).ToUnixTimeMilliseconds()}
$script:SavedStage=''
try { Complete-SetupPasskey $attempt { $receipt } } catch { if ($_.Exception.Message -cne 'PASSKEY_NOT_VERIFIED') { throw } }
$partial=$script:SavedStage -ceq ''
$receipt.testSignIn='verified'
try { Complete-SetupPasskey $attempt { $receipt } } catch { if ($_.Exception.Message -cne 'PASSKEY_NOT_VERIFIED') { throw } }
$cases['passkey-receipt-requires-both-proofs-and-epoch-milliseconds']=$partial -and $script:SavedStage -ceq 'PASSKEY-DONE.txt'
$count=0
foreach ($test in $cases.GetEnumerator()) {
    if ($test.Value) { $count++; Write-Host ('PASS '+$test.Key) } else { Write-Host ('FAIL '+$test.Key) }
}
Write-Host "SUMMARY $count/$($cases.Count) stage two checks passed"
if ($count -ne $cases.Count) { exit 1 }
