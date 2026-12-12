# Host-only offline regression probe. No CLI, credentials, browser or network.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $Root 'ci/signed-candidate-policy.ps1')
$script:Decisions=0
function Probe([scriptblock]$Body,[string]$Expected) {
    $script:Decisions++;$code='OK'
    try { & $Body | Out-Null } catch { $code=$_.Exception.Message }
    if($code -cne $Expected){throw ('POLICY_UNEXPECTED_DECISION_'+$script:Decisions+': '+$code)}
}
$hash=('a'*64);$sha=('b'*40)
$identity=[pscustomobject]@{version='0.4.48.12';filename='FinancialBrainSetup-Visual-0.4.48.12.exe';bytes=42;sha256=$hash;signature='Valid';publisher='fixture publisher';timestamp_present=$true;source_sha=$sha;run_id='123';run_attempt='1'}
Probe { Assert-VisualCandidateIdentity $identity $hash '42' $sha '123' '1' } 'OK'
foreach($case in @(
    @('sha256',('c'*64),'VISUAL_SMOKE_IDENTITY_HASH'),
    @('bytes',43,'VISUAL_SMOKE_IDENTITY_BYTES'),
    @('source_sha',('c'*40),'VISUAL_SMOKE_IDENTITY_SOURCE'),
    @('run_id','124','VISUAL_SMOKE_IDENTITY_RUN'),
    @('run_attempt','2','VISUAL_SMOKE_IDENTITY_RUN'),
    @('filename','other.exe','VISUAL_SMOKE_IDENTITY_FILENAME'),
    @('version','0.4.48.11','VISUAL_SMOKE_IDENTITY_FILENAME'),
    @('signature','UnknownError','VISUAL_SMOKE_IDENTITY_SIGNATURE'),
    @('timestamp_present',$false,'VISUAL_SMOKE_IDENTITY_SIGNATURE')
)) {
    $field=$case[0];$saved=$identity.$field;$identity.$field=$case[1]
    Probe { Assert-VisualCandidateIdentity $identity $hash '42' $sha '123' '1' } $case[2]
    $identity.$field=$saved
    Probe { Assert-VisualCandidateIdentity $identity $hash '42' $sha '123' '1' } 'OK'
}
Probe { Assert-VisualIdentityInputs $hash '0' $sha '123' '1' } 'VISUAL_SMOKE_IDENTITY_INPUTS'
Probe { Assert-VisualIdentityInputs $hash '42' $sha '../123' '1' } 'VISUAL_SMOKE_RUN_INPUTS'
Probe { Assert-VisualIdentityInputs $hash '42' $sha '123' '1' } 'OK'
$run=[pscustomobject]@{id=123;run_attempt=1;path='.github/workflows/setup-exe-signing.yml';event='workflow_dispatch';status='completed';conclusion='success';head_branch='main';head_sha=$sha;repository=[pscustomobject]@{full_name='fixture/repo'};head_repository=[pscustomobject]@{full_name='fixture/repo'}}
$artifact=[pscustomobject]@{id=456;name='FinancialBrainSetup-Windows-visual-signed-123-1';expired=$false;workflow_run=[pscustomobject]@{id=123;head_sha=$sha}}
$listing=[pscustomobject]@{total_count=1;artifacts=@($artifact)}
$script:FixtureRun=$run;$script:FixtureListing=$listing
$script:Calls=New-Object 'System.Collections.Generic.List[string]'
$getJson={param($Path)
    $script:Calls.Add($Path)
    if($script:Calls.Count -eq 1){return $script:FixtureRun}
    if($script:Calls.Count -eq 2){return $script:FixtureListing}
    throw 'UNEXPECTED_API_CALL'
}
function Resolve-Probe([string]$Expected,[int]$ExpectedCalls) {
    $script:Calls.Clear()
    Probe { $result=Resolve-VisualSigningArtifact $getJson 'fixture/repo' 'main' $sha '123';if($result.artifact_id -ne '456' -or $result.run_attempt -ne '1'){throw 'RESOLVER_RESULT'} } $Expected
    if($script:Calls.Count -ne $ExpectedCalls){throw 'RESOLVER_CALL_COUNT'}
    if($ExpectedCalls -gt 0 -and $script:Calls[0] -cne 'repos/fixture/repo/actions/runs/123'){throw 'RESOLVER_RUN_PATH'}
    if($ExpectedCalls -eq 2 -and $script:Calls[1] -cne 'repos/fixture/repo/actions/runs/123/artifacts?name=FinancialBrainSetup-Windows-visual-signed-123-1&per_page=100'){throw 'RESOLVER_ARTIFACT_PATH'}
}
Resolve-Probe 'OK' 2
foreach($case in @(
    @('path','.github/workflows/other.yml','VISUAL_SMOKE_RUN_WORKFLOW'),
    @('event','pull_request','VISUAL_SMOKE_RUN_WORKFLOW'),
    @('status','in_progress','VISUAL_SMOKE_RUN_NOT_SUCCESS'),
    @('conclusion','failure','VISUAL_SMOKE_RUN_NOT_SUCCESS'),
    @('head_sha',('c'*40),'VISUAL_SMOKE_RUN_SOURCE'),
    @('head_branch','other','VISUAL_SMOKE_RUN_SOURCE'),
    @('id',124,'VISUAL_SMOKE_RUN_ID')
)) {
    $field=$case[0];$saved=$run.$field;$run.$field=$case[1]
    Resolve-Probe $case[2] 1
    $run.$field=$saved;Resolve-Probe 'OK' 2
}
$run.head_repository.full_name='fixture/fork';Resolve-Probe 'VISUAL_SMOKE_RUN_REPOSITORY' 1
$run.head_repository.full_name='fixture/repo';Resolve-Probe 'OK' 2
$artifact.expired=$true;Resolve-Probe 'VISUAL_SMOKE_ARTIFACT_EXPIRED' 2
$artifact.expired=$false;Resolve-Probe 'OK' 2
$listing.total_count=0;$listing.artifacts=@();Resolve-Probe 'VISUAL_SMOKE_ARTIFACT_COUNT' 2
$listing.total_count=2;$listing.artifacts=@($artifact,$artifact);Resolve-Probe 'VISUAL_SMOKE_ARTIFACT_COUNT' 2
$listing.total_count=1;$listing.artifacts=@($artifact);Resolve-Probe 'OK' 2
$artifact.name='other';Resolve-Probe 'VISUAL_SMOKE_ARTIFACT_NAME' 2
$artifact.name='FinancialBrainSetup-Windows-visual-signed-123-1';Resolve-Probe 'OK' 2
$artifact.workflow_run.id=124;Resolve-Probe 'VISUAL_SMOKE_ARTIFACT_SOURCE' 2
$artifact.workflow_run.id=123;Resolve-Probe 'OK' 2
# Actual file hashing is exercised through the same function called before execution.
$temp=Join-Path $env:TEMP ('visual-policy-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $temp
try {
    $file=Join-Path $temp 'candidate.bin';[IO.File]::WriteAllBytes($file,[byte[]]@(1,2,3))
    $actual=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    $identity.sha256=$actual;$identity.bytes=3
    $signer=[pscustomobject]@{Subject='fixture publisher'}
    $signer | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value {param($Type,$Issuer) return 'Financial Brain LLC'}
    $signature=[pscustomobject]@{Status='Valid';SignerCertificate=$signer;TimeStamperCertificate=[pscustomobject]@{Present=$true}}
    $script:FixtureSignature=$signature
    $script:SignatureCalls=0
    $reader={param($Path) $script:SignatureCalls++;return $script:FixtureSignature}
    Probe { Confirm-VisualSignedFile $file $identity $actual '3' $sha '123' '1' $reader } 'OK'
    if($script:SignatureCalls -ne 1){throw 'SIGNATURE_GREEN_CONTROL_NOT_REACHED'}
    $signature.Status='NotSigned'
    Probe { Confirm-VisualSignedFile $file $identity $actual '3' $sha '123' '1' $reader } 'VISUAL_SMOKE_SIGNATURE'
    if($script:SignatureCalls -ne 2){throw 'SIGNATURE_NEGATIVE_NOT_REACHED'}
    $signature.Status='Valid'
    Probe { Confirm-VisualSignedFile $file $identity $actual '3' $sha '123' '1' $reader } 'OK'
    [IO.File]::WriteAllBytes($file,[byte[]]@(1,2,4))
    Probe { Confirm-VisualSignedFile $file $identity $actual '3' $sha '123' '1' $reader } 'VISUAL_SMOKE_FILE_HASH'
    if($script:SignatureCalls -ne 3){throw 'TAMPER_REACHED_SIGNATURE'}
    [IO.File]::WriteAllBytes($file,[byte[]]@(1,2,3))
    Probe { Confirm-VisualSignedFile $file $identity $actual '3' $sha '123' '1' $reader } 'OK'
} finally { Remove-Item -LiteralPath $temp -Recurse -Force }
if($script:Decisions -ne 53){throw ('POLICY_COUNT_'+$script:Decisions)}
Write-Host 'SUMMARY 53/53 reached decisions with green controls and mocked API call logs'
