[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'POWERSHELL_51_REQUIRED'}
$count=0
foreach($folder in @('source/setup-exe','tests','ci')){
 foreach($file in Get-ChildItem (Join-Path $Root $folder) -Filter '*.ps1' -File -Recurse){
  $tokens=$null;$errors=$null
  $null=[Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$tokens,[ref]$errors)
  if($errors.Count){$errors | ForEach-Object {Write-Host $_.Message};throw ('PARSE_RED: '+$file.Name)}
  $count++;Write-Host ('PASS parse '+$file.Name)
 }
}
Write-Host ('SUMMARY '+$count+'/'+$count+' parsed under Windows PowerShell 5.1')
