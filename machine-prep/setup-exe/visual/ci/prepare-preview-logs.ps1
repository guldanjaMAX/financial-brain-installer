# Provision the shared log directory on a Windows preview test machine.
[CmdletBinding(SupportsShouldProcess)]
param()
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
try {
    if (-not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'PREVIEW_LOGS_ADMIN_REQUIRED' }
} finally { $identity.Dispose() }

$common=[Environment]::GetFolderPath('CommonApplicationData')
$product=Join-Path $common 'FinancialBrain'
$logs=Join-Path $product 'test-logs'
if (-not $PSCmdlet.ShouldProcess($logs,'Provision readable preview Setup diagnostics')) { return }
if (-not [IO.Directory]::Exists($product)) { $null=[IO.Directory]::CreateDirectory($product) }
if (([IO.File]::GetAttributes($product) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'PREVIEW_LOGS_REPARSE_POINT'
}

# Everyone in Users can list and read. A standard user may create a directory at
# the root and write within their own directory via the inherited Creator Owner ACE.
# Existing product ACLs stay as provisioned.
$security=[Security.AccessControl.DirectorySecurity]::new()
$security.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;BU)(A;;0x4;;;BU)(A;OICIIO;FA;;;CO)')
if ([IO.Directory]::Exists($logs)) {
    if (([IO.File]::GetAttributes($logs) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'PREVIEW_LOGS_REPARSE_POINT'
    }
    $section=[Security.AccessControl.AccessControlSections]::Access
    if (([IO.Directory]::GetAccessControl($logs,$section)).GetSecurityDescriptorSddlForm($section) -cne
        $security.GetSecurityDescriptorSddlForm($section)) { throw 'PREVIEW_LOGS_ACL_MISMATCH' }
} else {
    $null=[IO.Directory]::CreateDirectory($logs,$security)
}
Write-Output 'Preview Setup log directory is ready.'
