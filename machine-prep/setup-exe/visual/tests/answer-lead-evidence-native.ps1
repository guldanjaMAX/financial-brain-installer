# Run only on the native host against an already compiled TEST VisualHost.dll.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$TestHostDll,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(Test-Path -LiteralPath $Output){throw 'FRESH_OUTPUT_REQUIRED'}
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$exe=Join-Path $Output 'answer-evidence-native.exe'
& $compiler /nologo /warn:4 ('/out:'+$exe) /reference:System.Web.Extensions.dll (Join-Path $PSScriptRoot 'fixtures/answer-lead-evidence-native.cs')
if($LASTEXITCODE -ne 0){throw 'ANSWER_EVIDENCE_COMPILE'}
& $exe ([IO.Path]::GetFullPath($TestHostDll)) (Join-Path $Output 'files')
if($LASTEXITCODE -ne 0){throw 'ANSWER_EVIDENCE_NATIVE_FAILED'}
