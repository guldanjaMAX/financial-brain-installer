param([string]$Script = (Join-Path $PSScriptRoot '..\scripts\invoke-public-npm-install.ps1'))
# Run the release path contract in isolation. No actual install binaries.
$body=[IO.File]::ReadAllText((Resolve-Path $Script))
$from=$body.IndexOf('foreach ($path in @($arguments[6], $arguments[7]))')
$to=$body.IndexOf('$prefix = [IO.Path]::GetFullPath($arguments[6])',$from)
if($from -lt 0 -or $to -le $from){throw 'path check missing'}
$check=[scriptblock]::Create($body.Substring($from,$to-$from))
function Refuse-PublicNpmContract([string]$Code){throw $Code}
function Test-PathCase([string]$Name,[bool]$Expected,[bool]$release,[bool]$Update){
 $arguments=@(0,1,2,3,4,5,"C:\Users\$Name\AppData\Local\FinancialBrain-v1.2.3","C:\Users\$Name\Downloads\installer.tgz")
 $ok=$true
 try{& $check}catch{if($_.Exception.Message -ne 'path_contract' -and $_.Exception.InnerException -isnot [ArgumentException]){throw};$ok=$false}
 if($ok -ne $Expected){throw 'unexpected release path decision'}
}
Test-PathCase 'Example' $true $true $true
Test-PathCase 'Sample & Test' $false $false $false
Test-PathCase 'Sample & Test' $false $true $false
foreach($bad in 'invalid"','bad|name','%variable%','raw!','raw^','raw<','bad>','(bad)',"break`nend"){Test-PathCase $bad $false $true $true}
Test-PathCase 'Sample & Test' $true $true $true
