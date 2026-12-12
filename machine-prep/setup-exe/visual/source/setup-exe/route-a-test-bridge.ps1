# The launcher verifies this TEST-only resource and the preload before extraction.
$script:SetupRouteTestPreload=Join-Path $PSScriptRoot 'test-route-a-offer.cjs'
function Get-SetupRouteTestArguments {
    if ($env:BRAIN_SETUP_TEST_AUTH -cne 'api-key-v1' -or [string]::IsNullOrEmpty($env:BRAIN_SETUP_TEST_BUNDLE)) {
        throw 'APPROVED_RELEASE_OWNER'
    }
    $null=Assert-PlainPath $script:SetupRouteTestPreload
    if (-not (Test-Path -LiteralPath $script:SetupRouteTestPreload -PathType Leaf)) { throw 'APPROVED_RELEASE_RUNTIME' }
    return '--require',$script:SetupRouteTestPreload
}
