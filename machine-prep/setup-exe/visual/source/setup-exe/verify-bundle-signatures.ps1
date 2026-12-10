# Build host only. Never signs, fetches, or changes a certificate store.
Set-StrictMode -Version 2.0
function Get-BundlePeSignature([string]$Path) {
    return Get-AuthenticodeSignature -LiteralPath $Path
}
function Assert-BundlePeSignatures([string]$Directory, [string]$ExpectedPublisher='') {
    # The workflow signs this exact file; future bundled PEs fail closed unless
    # signed too. The SDK's exact hashes and Microsoft identity are checked by
    # Assert-ReviewedWebViewSdk before this gate; never re-sign those three DLLs.
    $Directory=[IO.Path]::GetFullPath($Directory).TrimEnd('\','/')
    $hostSignature=Get-BundlePeSignature (Join-Path $Directory 'VisualHost.dll')
    if($hostSignature.Status -ne 'Valid' -or -not $hostSignature.SignerCertificate -or
       -not $hostSignature.TimeStamperCertificate){throw 'BUNDLE_PE_SIGNATURE_REQUIRED'}
    $publisher=$hostSignature.SignerCertificate.Subject
    if($ExpectedPublisher -and $publisher -cne $ExpectedPublisher){throw 'BUNDLE_PE_PUBLISHER_MISMATCH'}
    $count=0
    foreach($file in @(Get-ChildItem -LiteralPath $Directory -File -Recurse)) {
        # Inspect MZ as well as extensions so a PE with another suffix cannot hide.
        $stream=[IO.File]::OpenRead($file.FullName)
        try {$mz=($stream.ReadByte() -eq 0x4d -and $stream.ReadByte() -eq 0x5a)} finally {$stream.Dispose()}
        if(-not $mz -and $file.Extension -notmatch '^\.(dll|exe)$'){continue}
        $count++
        $signature=Get-BundlePeSignature $file.FullName
        if($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate){throw 'BUNDLE_PE_SIGNATURE_REQUIRED'}
        $relative=$file.FullName.Substring($Directory.Length+1).Replace('\','/')
        if($relative -cin @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
            $name=$signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false)
            if($name -cne 'Microsoft Corporation'){throw 'BUNDLE_SDK_MICROSOFT_SIGNATURE_REQUIRED'}
        } elseif($signature.SignerCertificate.Subject -cne $publisher -or -not $signature.TimeStamperCertificate) {
            throw 'BUNDLE_PE_PUBLISHER_MISMATCH'
        }
    }
    if($count -eq 0){throw 'BUNDLE_PE_MISSING'}
    return $count
}
