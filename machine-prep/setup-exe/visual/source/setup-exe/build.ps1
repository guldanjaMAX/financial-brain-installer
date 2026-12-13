# Windows PowerShell 5.1 build host. Does not fetch dependencies, sign or publish.
[CmdletBinding()]
param([string]$Destination='', [string]$WebViewSdk='', [string]$DependencyPins='', [switch]$TextOnly, [switch]$Preview, [switch]$TestBuild, [string]$TestOverlay='', [string]$OwnerKitZip='', [string]$UpdateBasePin='', [string]$TestRouteOffer='', [switch]$PreparedNoPinTest, [switch]$EmbedOwnerKit)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($EmbedOwnerKit -and ($TextOnly -or $TestBuild -or $Preview -or -not $OwnerKitZip)) { throw 'BUILD_EMBEDDED_OWNER_LAYOUT_REQUIRED' }
if ($TestBuild -and ($TextOnly -or $Preview)) { throw 'BUILD_TEST_REQUIRES_VISUAL' }
if ($TestBuild -and -not $TestOverlay) { throw 'BUILD_TEST_OVERLAY_REQUIRED' }
if ($TestOverlay -and -not $TestBuild) { throw 'BUILD_TEST_OVERLAY_REQUIRES_TEST_BUILD' }
if ($TestRouteOffer -and (-not $TestBuild -or -not $UpdateBasePin)) { throw 'BUILD_ROUTE_OFFER_REQUIRES_PINNED_TEST_BUILD' }
if ($PreparedNoPinTest -and (-not $TestBuild -or $UpdateBasePin -or $TestRouteOffer)) { throw 'BUILD_PREPARED_NOPIN_REQUIRES_UNPINNED_TEST_BUILD' }
if ($UpdateBasePin -and -not $TestBuild) { throw 'BUILD_UPDATE_PIN_REQUIRES_TEST_BUILD' }
$preparedTestLayout=[bool]($TestRouteOffer -or $PreparedNoPinTest)
if ($Preview -and $TextOnly) { throw 'BUILD_PREVIEW_REQUIRES_VISUAL' }
if (-not $Destination) { $Destination=Join-Path $PSScriptRoot 'dist' }
# The direct OWNER and TEST builds share the candidate pin gate with CI.
$candidatePolicy=Join-Path $PSScriptRoot '../../ci/candidate-pins.cjs'
$gateArgs=@('--check-engine');if($OwnerKitZip){$gateArgs+=@('--kit-zip',$OwnerKitZip)}
& node $candidatePolicy @gateArgs
if ($LASTEXITCODE -ne 0) { throw 'BUILD_CANDIDATE_PINS_INVALID' }
. (Join-Path $PSScriptRoot 'engine-source.ps1')
$liveEngine=Assert-VisualEngineSource $PSScriptRoot
. (Join-Path $PSScriptRoot 'setup.ps1') -FunctionsOnly
Assert-SetupPins
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc -PathType Leaf)) { throw 'BUILD_CSC_MISSING' }
function Set-ReproducibleOwnerModule([string]$Path) {
    $module=[Reflection.Assembly]::ReflectionOnlyLoad([IO.File]::ReadAllBytes($Path)).ManifestModule
    & node (Join-Path $PSScriptRoot '../../ci/reproducible-owner-module.mjs') $Path $module.ModuleVersionId.ToString()
    if ($LASTEXITCODE -ne 0) { throw 'BUILD_OWNER_MODULE_METADATA' }
}
$null=New-Item -ItemType Directory -Path $Destination -Force
$stagedEngine=Join-Path $Destination 'engine-setup.ps1'
Copy-Item -LiteralPath $liveEngine -Destination $stagedEngine
$flowPath=Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'ui\flow.json'
$flow=Get-Content -LiteralPath $flowPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version=[string]$flow.version
if ($version -cnotmatch '^\d+\.\d+\.\d+\.\d+$') { throw 'BUILD_VERSION_INVALID' }
if ($TestRouteOffer) { $version='0.4.48.7' }
if ($PreparedNoPinTest) { $version='0.4.48.11' }
$exeName=if($TestBuild){'FinancialBrainSetup-TEST-'+$version+'.exe'}else{'FinancialBrainSetup-'+$version+'.exe'}
$exe=Join-Path $Destination $exeName
if (Test-Path -LiteralPath $exe) { throw 'BUILD_DESTINATION_EXISTS' }
$target=if($TextOnly){'/target:exe'}else{'/target:winexe'}
$compilerArgs=@('/nologo',$target,'/main:Program','/platform:x64','/optimize+',('/out:'+$exe),
    ('/win32manifest:'+(Join-Path $PSScriptRoot 'app.manifest')),
    ('/win32icon:'+(Join-Path $PSScriptRoot 'brand.ico')),
    ('/resource:'+$stagedEngine+',setup.ps1'),
    '/reference:System.Web.Extensions.dll','/reference:System.IO.Compression.dll','/reference:System.IO.Compression.FileSystem.dll')
if ($TestBuild) { $compilerArgs+='/define:SETUP_TEST' }
if ($EmbedOwnerKit) { $compilerArgs+='/define:EMBEDDED_OWNER_KIT' }
if ($UpdateBasePin -or $PreparedNoPinTest) { $compilerArgs+='/define:PREPARED_CLIENT_LAYOUT' }
if ($preparedTestLayout) { $compilerArgs+='/define:PREPARED_TEST_CLIENT_LAYOUT' }
$testSetupWrapper=''
if ($TextOnly) {
    $compilerArgs+='/define:TEXT_ONLY'
} else {
    if ($Preview) { $compilerArgs+='/define:SETUP_PREVIEW' }
    $compilerArgs+=@('/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll',
        (Join-Path $PSScriptRoot 'NativeRecovery.cs'),(Join-Path $PSScriptRoot 'SetupHelp.cs'))
    # Reviewed SDK DLLs are explicit build inputs; absent pins are never guessed.
    if (-not $WebViewSdk -or -not $DependencyPins) { throw 'BUILD_REVIEWED_WEBVIEW_SDK_REQUIRED' }
    $pins=Get-Content -LiteralPath $DependencyPins -Raw -Encoding UTF8 | ConvertFrom-Json
    . (Join-Path $PSScriptRoot 'verify-webview-sdk.ps1')
    Assert-ReviewedWebViewSdk $WebViewSdk $pins
    $files=@('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')
    foreach ($name in $files) {
        $pin=$pins.files.PSObject.Properties[$name]
        if ($null -eq $pin -or [string]$pin.Value -cnotmatch '^[0-9a-f]{64}$') { throw 'BUILD_SDK_PIN_REQUIRED' }
        if ((Get-FileHash -LiteralPath (Join-Path $WebViewSdk $name) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pin.Value) { throw 'BUILD_SDK_HASH' }
    }
    $bundle=Join-Path $Destination 'bundle'
    if(Test-Path -LiteralPath $bundle){throw 'BUILD_BUNDLE_EXISTS'}
    $null=New-Item -ItemType Directory -Path $bundle
    Copy-Item -LiteralPath (Split-Path $flowPath -Parent) -Destination (Join-Path $bundle 'ui') -Recurse
    if ($preparedTestLayout) {
        $flowCopy=Join-Path $bundle 'ui/flow.json'
        $flowText=[IO.File]::ReadAllText($flowCopy)
        $versionField='"version": "'+$flow.version+'"'
        if ([regex]::Matches($flowText,[regex]::Escape($versionField)).Count -ne 1) { throw 'BUILD_ROUTE_TEST_VERSION' }
        [IO.File]::WriteAllText($flowCopy,$flowText.Replace($versionField,('"version": "'+$version+'"')))
    }
    foreach($name in @('setup.ps1','visual-bridge.ps1','update.ps1','engine-observer.ps1','engine-hooks.json','visual-numbered.ps1','setup-control.ps1','install-update-bridge.ps1','anthropic-key-runner.mjs','bank-key-runner.mjs','bank-daily.mjs')) {Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $bundle $name)}
    if ($PreparedNoPinTest) {
        # Resume uses the same prepared directory and TEST engine overlay as the fresh path.
        $wrapper=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'setup.ps1')).Replace("`r`n","`n")
        $resumeEngine=@'
if ($script:SetupRouteTestOffer) { . (Get-VisualEngineScript $engine) -FunctionsOnly }
        else { . $engine -FunctionsOnly }
'@
        $replacements=[ordered]@{
            "else { '0436' }" = "else { '0445' }"
            $resumeEngine.Replace("`r`n","`n") = '. (Get-VisualEngineScript $engine) -FunctionsOnly'
        }
        foreach ($anchor in $replacements.Keys) {
            if ([regex]::Matches($wrapper,[regex]::Escape($anchor)).Count -ne 1) { throw 'BUILD_PREPARED_NOPIN_RESUME_ANCHOR' }
            $wrapper=$wrapper.Replace($anchor,$replacements[$anchor])
        }
        $testSetupWrapper=Join-Path $Destination 'setup.nopin-test.ps1'
        $null=[scriptblock]::Create($wrapper)
        [IO.File]::WriteAllText($testSetupWrapper,$wrapper,[Text.UTF8Encoding]::new($false))
        Copy-Item -LiteralPath $testSetupWrapper -Destination (Join-Path $bundle 'setup.ps1') -Force
    }
    if ($UpdateBasePin) { Copy-Item -LiteralPath $UpdateBasePin -Destination (Join-Path $bundle 'install-update-base.json') }
    if ($EmbedOwnerKit) { Copy-Item -LiteralPath $OwnerKitZip -Destination (Join-Path $bundle 'owner-client.zip') }
    if ($TestRouteOffer) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'route-a-test-bridge.ps1') -Destination (Join-Path $bundle 'route-a-test-bridge.ps1')
        foreach ($name in 'test-route-a-offer.cjs','test-route-a-offer.json','brain-installer-0.4.49.tgz','brain-installer-0.4.49-runtime-identity.json') {
            Copy-Item -LiteralPath (Join-Path $TestRouteOffer $name) -Destination (Join-Path $bundle $name)
        }
        $pin=Get-Content -LiteralPath $UpdateBasePin -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($pin.runDirectory -cne '0445' -or $pin.version -cne '0.4.48') { throw 'BUILD_ROUTE_TEST_LAYOUT' }
    }
    if ($TestBuild) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'setup-test-driver.js') -Destination (Join-Path $bundle 'setup-test-driver.js')
        foreach($testOnlyFile in @('setup-test-journey.js','setup-test-owner.js','setup-test-observe.mjs')) {
            Copy-Item -LiteralPath (Join-Path $PSScriptRoot $testOnlyFile) -Destination (Join-Path $bundle $testOnlyFile)
        }
        if ($TestBuild) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'setup-test-channel.js') -Destination (Join-Path $bundle 'setup-test-channel.js') } # robot channel page script
        # TEST script pins are rendered into the ZIP. Five engine hooks bind that ZIP and its runtime.
        $plan=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'engine-hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $overlay=Get-Content -LiteralPath $TestOverlay -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($overlay.schema -ne 1 -or $overlay.kind -cne 'financial-brain-setup-test-overlay') { throw 'BUILD_TEST_OVERLAY_INVALID' }
        $engineText=[IO.File]::ReadAllText($stagedEngine).Replace("`r`n","`n")
        $added=0
        foreach ($file in @('setup.ps1','start.ps1')) {
            $spec=$plan.files.PSObject.Properties[$file].Value
            if ([string]$overlay.expectedSha256.$file -cne [string]$spec.sha256) { throw 'BUILD_TEST_OVERLAY_SOURCE' }
            $extra=@($overlay.files.PSObject.Properties[$file].Value)
            foreach ($hook in $extra) {
                if ([string]$hook.id -cnotmatch '^test-[a-z0-9-]+$' -or [string]$hook.kind -cne 'forward' -or [int]$hook.count -ne 1) { throw 'BUILD_TEST_OVERLAY_HOOK' }
                if ($file -ceq 'setup.ps1' -and ([regex]::Matches($engineText,[regex]::Escape([string]$hook.anchor))).Count -ne 1) { throw 'BUILD_TEST_OVERLAY_ANCHOR' }
            }
            if ($file -ceq 'start.ps1') {
                if ($extra.Count -ne 0 -or [string]$overlay.generatedSha256.'start.ps1' -cnotmatch '^[0-9a-f]{64}$') { throw 'BUILD_TEST_SCRIPT_PIN' }
                $spec.sha256=[string]$overlay.generatedSha256.'start.ps1'
            }
            $spec.hooks=@(@($spec.hooks)+$extra); $added+=$extra.Count
        }
        if ($added -ne 5) { throw 'BUILD_TEST_OVERLAY_COUNT' }
        $requiredHooks=@('test-bundle-sha','test-bundle-bytes','test-runtime-sha','test-runtime-bytes','test-bundle-source')
        if ((@($overlay.files.'setup.ps1' | ForEach-Object { [string]$_.id } | Sort-Object) -join ',') -cne (($requiredHooks | Sort-Object) -join ',')) { throw 'BUILD_TEST_OVERLAY_HOOK_SET' }
        if ($preparedTestLayout) {
            $changes=@(
                @{file='start.ps1'; id='route-a-test-start-folder'; anchor='FinancialBrainClient\0436'; code='FinancialBrainClient\0445'; count=2},
                @{file='start.ps1'; id='route-a-test-start-marker'; anchor="'Financial Brain Setup 0.4.36'"; code="'Financial Brain Setup 0.4.48'"; count=2},
                @{file='steps.ps1'; id='route-a-test-steps-folder'; anchor='FinancialBrainClient\0436'; code='FinancialBrainClient\0445'; count=1}
            )
            foreach ($change in $changes) {
                $entry=$plan.files.PSObject.Properties[$change.file].Value
                $entry.hooks=@($entry.hooks)+@(@{id=$change.id; kind='forward'; anchor=$change.anchor; code=$change.code; count=$change.count})
            }
        }
        $testPlan=Join-Path $Destination 'engine-hooks.test-build.json'
        [IO.File]::WriteAllText($testPlan,($plan | ConvertTo-Json -Depth 8),(New-Object Text.UTF8Encoding($false)))
        Copy-Item -LiteralPath $testPlan -Destination (Join-Path $bundle 'engine-hooks.json') -Force
    }
    $contracts=Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'contracts'
    $contractBundle=Join-Path $bundle 'contracts'
    $null=New-Item -ItemType Directory -Path $contractBundle
    foreach($name in 'setup-control-v2.json','setup-catalog-v2.json','reference.cjs','vectors.json'){
        Copy-Item -LiteralPath (Join-Path $contracts $name) -Destination (Join-Path $contractBundle $name)
    }
    foreach($name in $files) {Copy-Item -LiteralPath (Join-Path $WebViewSdk $name) -Destination (Join-Path $bundle $name)}
    $null=New-Item -ItemType Directory -Path (Join-Path $bundle 'engine')
    Copy-Item -LiteralPath $stagedEngine -Destination (Join-Path $bundle 'engine\setup.ps1')
    $hostDll=Join-Path $bundle 'VisualHost.dll'
    $hostSources=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs','SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs','SetupAnthropicKey.cs','SetupBankKeys.cs') |
        ForEach-Object { Join-Path $PSScriptRoot $_ }
    $hostDefines=@()
    if ($EmbedOwnerKit) { $hostDefines+='/define:EMBEDDED_OWNER_KIT' }
    if ($TestBuild) { $hostSources+=Join-Path $PSScriptRoot 'SetupTest.cs' }
    if ($TestBuild) { $hostSources+=Join-Path $PSScriptRoot 'SetupTestJourney.cs' }
    if ($TestBuild) { $hostDefines=@('/define:SETUP_TEST') }
    if ($UpdateBasePin -or $PreparedNoPinTest) { $hostDefines+='/define:PREPARED_CLIENT_LAYOUT' }
    if ($preparedTestLayout) { $hostDefines+='/define:PREPARED_TEST_CLIENT_LAYOUT' }
    $global:LASTEXITCODE=0
    & $csc @hostDefines /nologo /target:library /platform:x64 /optimize+ ('/out:'+$hostDll) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll ('/reference:'+(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.Core.dll')) ('/reference:'+(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.WinForms.dll')) @hostSources
    if ($global:LASTEXITCODE -ne 0) { throw 'BUILD_VISUAL_HOST_FAILED' }
    if ($EmbedOwnerKit) { Set-ReproducibleOwnerModule $hostDll }
    # Both numbered kit entry points require OS=Windows_NT. Check the host
    # just compiled here, before it can be embedded in a release candidate.
    $compiledHost=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($hostDll))
    $session=$compiledHost.GetType('EngineSession',$true)
    $narrow=$session.GetMethod('NarrowEnvironment',[Reflection.BindingFlags]'Static,NonPublic').Invoke($null,@())
    if($narrow['OS'] -cne 'Windows_NT'){throw 'BUILD_ENGINE_WINDOWS_ENVIRONMENT'}
    if([String]::IsNullOrEmpty($narrow['USERNAME'])){throw 'BUILD_ENGINE_USERNAME_ENVIRONMENT'}
    Write-Host 'PASS compiled engine forwards Windows_NT to the numbered kit'
    $manifest=[ordered]@{}
    foreach($file in @(Get-ChildItem -LiteralPath $bundle -File -Recurse | Sort-Object FullName)) {
        $rel=$file.FullName.Substring($bundle.Length+1).Replace('\','/')
        $manifest[$rel]=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $manifestPath=Join-Path $Destination 'bundle.manifest.json'
    $manifest | ConvertTo-Json | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip=Join-Path $Destination 'bundle.zip'
    # Name every entry explicitly with forward slashes: Windows PowerShell 5.1's CreateFromDirectory writes
    # backslash names (ui\app.js), which the launcher, setup.ps1 and verify-ui-bundle.ps1 all reject.
    $zipStream=[IO.File]::Open($zip,[IO.FileMode]::CreateNew)
    try {
        $archive=New-Object IO.Compression.ZipArchive($zipStream,[IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach($rel in @($manifest.Keys)) {
                $path=Join-Path $bundle ($rel.Replace('/','\'))
                if ($EmbedOwnerKit) {
                    $entry=$archive.CreateEntry($rel)
                    $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
                    $stream=$entry.Open()
                    try {
                        $sourceStream=[IO.File]::OpenRead($path)
                        try { $sourceStream.CopyTo($stream) } finally { $sourceStream.Dispose() }
                    } finally { $stream.Dispose() }
                } else {
                    $null=[IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$path,$rel)
                }
            }
        } finally { $archive.Dispose() }
    } finally { $zipStream.Dispose() }
    $compilerArgs+=@(('/resource:'+$zip+',bundle.zip'),('/resource:'+$manifestPath+',bundle.manifest.json'))
}
$assemblyInfo=Join-Path $Destination 'SetupVersion.cs'
('[assembly: System.Reflection.AssemblyVersion("'+$version+'")][assembly: System.Reflection.AssemblyFileVersion("'+$version+'")]') | Set-Content -LiteralPath $assemblyInfo -Encoding UTF8
$compilerArgs+=@($assemblyInfo,(Join-Path $PSScriptRoot 'FinancialBrainSetup.cs'),(Join-Path $PSScriptRoot 'VisualLauncher.cs'))
$global:LASTEXITCODE=0
& $csc @compilerArgs
if ($global:LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $exe)) { throw 'BUILD_LAUNCHER_FAILED' }
if ($EmbedOwnerKit) { Set-ReproducibleOwnerModule $exe }
$info=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
if ($info.FileVersion -cne $version -or $info.CompanyName -cne 'Financial Brain LLC' -or $info.ProductName -cne 'Financial Brain Setup') { throw 'BUILD_IDENTITY_INVALID' }
& (Join-Path $PSScriptRoot 'verify-ui-bundle.ps1') -Exe $exe -SourceRoot (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) -TextOnly:$TextOnly -TestBuild:$TestBuild -TestPlan $(if($TestBuild){Join-Path $Destination 'engine-hooks.test-build.json'}else{''}) -UpdateBasePin $UpdateBasePin -TestRouteOffer $TestRouteOffer -TestSetupWrapper $testSetupWrapper -EmbeddedOwnerKit $(if($EmbedOwnerKit){$OwnerKitZip}else{''})
if (-not $?) { throw 'BUILD_BUNDLE_VERIFICATION_FAILED' }
if (-not $TextOnly) {
    & (Join-Path $PSScriptRoot 'verify-test-separation.ps1') -Exe $exe -TestBuild:$TestBuild -TestClientZip $(if($TestBuild){Join-Path (Split-Path -Parent $TestOverlay) 'test-client.zip'}else{''})
    if (-not $?) { throw 'BUILD_TEST_SEPARATION_FAILED' }
}
