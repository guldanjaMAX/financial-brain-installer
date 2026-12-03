# Offline build trust gate. Never fetches or changes a certificate store.
Set-StrictMode -Version 2.0
function Get-WebViewSignatureIdentity([string]$Path) {
    $signature=Get-AuthenticodeSignature -LiteralPath $Path
    $publisher=''
    if($signature.SignerCertificate) {
        $publisher=$signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false)
    }
    return @{status=[string]$signature.Status;publisher=$publisher}
}
function Assert-ReviewedWebViewSdk([string]$Directory,$Pins) {
    if($Pins.schema -ne 1 -or $Pins.package -cne 'Microsoft.Web.WebView2' -or $Pins.version -cne '1.0.4370.26') { throw 'SDK_IDENTITY_INVALID' }
    $expected='https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg'
    if($Pins.url -cne $expected -or $Pins.sha256 -cnotmatch '^[0-9a-f]{64}$' -or [string]$Pins.bytes -cnotmatch '^[1-9][0-9]{0,8}$') { throw 'SDK_LOCK_INVALID' }
    foreach($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
        $pin=$Pins.files.PSObject.Properties[$name]
        if($null -eq $pin -or [string]$pin.Value -cnotmatch '^[0-9a-f]{64}$') { throw 'SDK_DLL_PIN_REQUIRED' }
        $path=Join-Path $Directory $name
        if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pin.Value) { throw 'SDK_DLL_HASH' }
        $identity=Get-WebViewSignatureIdentity $path
        if($identity.status -cne 'Valid' -or $identity.publisher -cne 'Microsoft Corporation') { throw 'SDK_MICROSOFT_SIGNATURE_REQUIRED' }
    }
}
