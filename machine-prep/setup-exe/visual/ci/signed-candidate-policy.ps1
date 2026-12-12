# Shared artifact-only policy. API calls are injected and never happen on load.
Set-StrictMode -Version 2.0
function Assert-VisualIdentityInputs([string]$Hash,[string]$Bytes,[string]$SourceSha,[string]$RunId,[string]$Attempt) {
    if($Hash -cnotmatch '^[0-9a-f]{64}$' -or $Bytes -cnotmatch '^[1-9][0-9]{0,9}$' -or [long]$Bytes -gt 2147483647 -or $SourceSha -cnotmatch '^[0-9a-f]{40}$'){throw 'VISUAL_SMOKE_IDENTITY_INPUTS'}
    if($RunId -cnotmatch '^[1-9][0-9]{0,18}$' -or $Attempt -cnotmatch '^[1-9][0-9]{0,8}$'){throw 'VISUAL_SMOKE_RUN_INPUTS'}
}
function Assert-VisualCandidateIdentity($Identity,[string]$Hash,[string]$Bytes,[string]$SourceSha,[string]$RunId,[string]$Attempt) {
    Assert-VisualIdentityInputs $Hash $Bytes $SourceSha $RunId $Attempt
    if($Identity.filename -cne 'FinancialBrainSetup-Visual-0.4.48.12.exe' -or $Identity.version -cne '0.4.48.12'){throw 'VISUAL_SMOKE_IDENTITY_FILENAME'}
    if($Identity.sha256 -cne $Hash){throw 'VISUAL_SMOKE_IDENTITY_HASH'}
    if([string]$Identity.bytes -cne $Bytes){throw 'VISUAL_SMOKE_IDENTITY_BYTES'}
    if($Identity.source_sha -cne $SourceSha){throw 'VISUAL_SMOKE_IDENTITY_SOURCE'}
    if([string]$Identity.run_id -cne $RunId -or [string]$Identity.run_attempt -cne $Attempt){throw 'VISUAL_SMOKE_IDENTITY_RUN'}
    if($Identity.signature -cne 'Valid' -or $Identity.timestamp_present -isnot [bool] -or -not $Identity.timestamp_present){throw 'VISUAL_SMOKE_IDENTITY_SIGNATURE'}
}
function Confirm-VisualSignedFile([string]$Path,$Identity,[string]$Hash,[string]$Bytes,[string]$SourceSha,[string]$RunId,[string]$Attempt,[scriptblock]$ReadSignature) {
    Assert-VisualCandidateIdentity $Identity $Hash $Bytes $SourceSha $RunId $Attempt
    $file=Get-Item -LiteralPath $Path
    if($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -ne [long]$Bytes){throw 'VISUAL_SMOKE_FILE_BYTES'}
    if((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Hash){throw 'VISUAL_SMOKE_FILE_HASH'}
    $signature=& $ReadSignature $Path
    if($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate){throw 'VISUAL_SMOKE_SIGNATURE'}
    if($signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -cne 'Financial Brain LLC' -or $signature.SignerCertificate.Subject -cne $Identity.publisher){throw 'VISUAL_SMOKE_PUBLISHER'}
    if(-not $signature.TimeStamperCertificate){throw 'VISUAL_SMOKE_TIMESTAMP'}
}
function Resolve-VisualSigningArtifact([scriptblock]$GetJson,[string]$Repository,[string]$Branch,[string]$SourceSha,[string]$RunId) {
    # Validate interpolated path components before the first possible request.
    if($Repository -cnotmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' -or -not $Branch -or $SourceSha -cnotmatch '^[0-9a-f]{40}$' -or $RunId -cnotmatch '^[1-9][0-9]{0,18}$'){throw 'VISUAL_SMOKE_RUN_INPUTS'}
    $run=& $GetJson ('repos/'+$Repository+'/actions/runs/'+$RunId)
    if([string]$run.id -cne $RunId -or [string]$run.run_attempt -cnotmatch '^[1-9][0-9]{0,8}$'){throw 'VISUAL_SMOKE_RUN_ID'}
    if($run.repository.full_name -cne $Repository -or $run.head_repository.full_name -cne $Repository){throw 'VISUAL_SMOKE_RUN_REPOSITORY'}
    if($run.path -cne '.github/workflows/setup-exe-signing.yml' -or $run.event -cne 'workflow_dispatch'){throw 'VISUAL_SMOKE_RUN_WORKFLOW'}
    if($run.status -cne 'completed' -or $run.conclusion -cne 'success'){throw 'VISUAL_SMOKE_RUN_NOT_SUCCESS'}
    if($run.head_branch -cne $Branch -or $run.head_sha -cne $SourceSha){throw 'VISUAL_SMOKE_RUN_SOURCE'}
    $name='FinancialBrainSetup-Windows-visual-signed-'+$RunId+'-'+$run.run_attempt
    $listing=& $GetJson ('repos/'+$Repository+'/actions/runs/'+$RunId+'/artifacts?name='+$name+'&per_page=100')
    $artifacts=@($listing.artifacts)
    if($listing.total_count -ne 1 -or $artifacts.Count -ne 1){throw 'VISUAL_SMOKE_ARTIFACT_COUNT'}
    $artifact=$artifacts[0]
    if($artifact.name -cne $name){throw 'VISUAL_SMOKE_ARTIFACT_NAME'}
    if($artifact.expired -isnot [bool] -or $artifact.expired){throw 'VISUAL_SMOKE_ARTIFACT_EXPIRED'}
    if([string]$artifact.id -cnotmatch '^[1-9][0-9]{0,18}$' -or [string]$artifact.workflow_run.id -cne $RunId -or $artifact.workflow_run.head_sha -cne $SourceSha){throw 'VISUAL_SMOKE_ARTIFACT_SOURCE'}
    return [pscustomobject]@{artifact_id=[string]$artifact.id;run_attempt=[string]$run.run_attempt}
}
