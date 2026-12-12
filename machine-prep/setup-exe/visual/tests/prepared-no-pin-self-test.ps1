# Windows PowerShell 5.1. Execute the build guards and compiler flag selection only.
$ErrorActionPreference='Stop'
$source=Join-Path $PSScriptRoot '../source/setup-exe/build.ps1'
$tokens=$null
$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw 'FIXTURE_BUILD_PARSE' }
$top=@($ast.EndBlock.Statements)
$layout=@($top | Where-Object { $_.Extent.Text -match '^\$preparedTestLayout=|^if .*compilerArgs.*PREPARED_' })
if ($layout.Count -ne 3) { throw 'FIXTURE_BUILD_LAYOUT_DECISIONS' }

function Read-CompilerFlags([string]$UpdateBasePin,[string]$TestRouteOffer,[bool]$PreparedNoPinTest) {
    $compilerArgs=@()
    foreach ($statement in $layout) { . ([scriptblock]::Create($statement.Extent.Text)) }
    return ($compilerArgs -join ',')
}
$prepared='/define:PREPARED_CLIENT_LAYOUT,/define:PREPARED_TEST_CLIENT_LAYOUT'
if ((Read-CompilerFlags '' '' $true) -cne $prepared -or
    (Read-CompilerFlags 'fixture-pin' 'fixture-offer' $false) -cne $prepared -or
    (Read-CompilerFlags 'fixture-pin' '' $false) -cne '/define:PREPARED_CLIENT_LAYOUT' -or
    (Read-CompilerFlags '' '' $false) -cne '') { throw 'FIXTURE_BUILD_LAYOUT_FLAGS' }

$blocked=0
foreach ($arguments in @(
    @{PreparedNoPinTest=$true},
    @{PreparedNoPinTest=$true;TestBuild=$true;TestOverlay='fixture';UpdateBasePin='fixture-pin'},
    @{PreparedNoPinTest=$true;TestBuild=$true;TestOverlay='fixture';UpdateBasePin='fixture-pin';TestRouteOffer='fixture-offer'}
)) {
    try { & $source @arguments; throw 'FIXTURE_INVALID_BUILD_ACCEPTED' }
    catch {
        if ($_.Exception.Message -cne 'BUILD_PREPARED_NOPIN_REQUIRES_UNPINNED_TEST_BUILD') { throw }
        $blocked++
    }
}
if ($blocked -ne 3) { throw 'FIXTURE_BUILD_GUARDS_NOT_REACHED' }
$ownerPinRefused=$false
try { & $source -UpdateBasePin 'fixture-pin'; throw 'FIXTURE_OWNER_PIN_ACCEPTED' }
catch {
    if ($_.Exception.Message -cne 'BUILD_UPDATE_PIN_REQUIRES_TEST_BUILD') { throw }
    $ownerPinRefused=$true
}
if (-not $ownerPinRefused) { throw 'FIXTURE_OWNER_PIN_GUARD_NOT_REACHED' }
Write-Output 'PASS 8/8 prepared layout, TEST build guards and owner update-pin refusal.'
