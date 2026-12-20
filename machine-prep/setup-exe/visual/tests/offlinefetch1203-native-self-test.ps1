# Offline: execute the production PowerShell fetch command with npm/sleep doubled.
# No engine import, executable launch, network, browser or credential lookup.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/SetupClaudeProcess.cs'))
$start=$source.IndexOf('public static bool WarmWranglerCache(')
if ($start -lt 0) { throw 'FETCH_METHOD_NOT_REACHED' }
$end=$source.IndexOf('private static readonly object authGate',$start)
$warm=$source.Substring($start,$end-$start)
$match=[regex]::Match(($warm -replace '"\s*\+\s*"',''),'"-Command",\s*"([^"\r\n]+)"')
if (-not $match.Success) { throw 'FETCH_COMMAND_NOT_REACHED' }
$command=$match.Groups[1].Value
if ([regex]::Matches($command,'exit \$LASTEXITCODE').Count -ne 1) { throw 'EXIT_BOUNDARY' }
# Return the production exit status to the harness rather than exiting the harness.
$fetch=[scriptblock]::Create($command.Replace('exit $LASTEXITCODE','return $LASTEXITCODE'))
$script:checks=0
function Check($Ok,[string]$Name) {
    if (-not $Ok) { throw $Name }
    $script:checks++; Write-Host ('PASS '+$Name)
}
function OfflineFetchNpxFixture {
    if (($args -join '|') -cne '--yes|wrangler@4.131.1|--version') { throw 'PIN_DISPATCH' }
    $script:order.Add('fetch')
    $index=[Math]::Min($script:calls,$script:codes.Count-1)
    $global:LASTEXITCODE=$script:codes[$index]
    $script:calls++
}
function Start-Sleep { param([int]$Seconds) $script:order.Add('wait-'+$Seconds) }
$env:BRAIN_SETUP_WARM_NPX='OfflineFetchNpxFixture'
foreach ($case in @(
    @{Codes=@(0); Calls=1; Exit=0; Order='fetch'},
    @{Codes=@(1,0); Calls=2; Exit=0; Order='fetch|wait-5|fetch'},
    @{Codes=@(1,1,0); Calls=3; Exit=0; Order='fetch|wait-5|fetch|wait-10|fetch'},
    @{Codes=@(7); Calls=3; Exit=7; Order='fetch|wait-5|fetch|wait-10|fetch'}
)) {
    $script:codes=$case.Codes; $script:calls=0
    $script:order=New-Object 'Collections.Generic.List[string]'
    $global:LASTEXITCODE=$null
    $result=& $fetch
    Check ($script:calls -gt 0) 'fetch dispatch reached'
    Check ($script:calls -eq $case.Calls -and $result -eq $case.Exit -and
        ($script:order -join '|') -ceq $case.Order) ('bounded retry case '+$case.Order)
}
# npm can find the pinned dependency, skip installation and then fail loading
# the enclosing manifest. Waiting and repeating npx cannot repair that state.
$npxRoot=Join-Path $Output 'npm-cache/_npx'
$entry=Join-Path $npxRoot 'c4e09ea4da0c6ba2'
$manifest=Join-Path $entry 'package.json'
$other=Join-Path $npxRoot '0123456789abcdef'
function New-PartialEntry([string]$Path) {
    $dir=[IO.Directory]::CreateDirectory((Join-Path $Path 'node_modules/wrangler'))
    [IO.File]::WriteAllText((Join-Path $dir.FullName 'package.json'),'{"name":"wrangler","version":"4.131.1"}')
}
function CachedNpxFixture {
    if (($args -join '|') -cne '--yes|wrangler@4.131.1|--version') { throw 'PIN_DISPATCH' }
    if (-not [IO.Directory]::Exists($entry)) {
        New-PartialEntry $entry
        if ($script:interrupt) {
            $script:interrupt=$false
            $script:order.Add('interrupted')
            $global:LASTEXITCODE=1
            return
        }
        [IO.File]::WriteAllText($manifest,'{}')
        $script:order.Add('rebuilt')
    } elseif (-not [IO.File]::Exists($manifest)) {
        $script:order.Add('ENOENT')
        $global:LASTEXITCODE=-4058
        return
    } else { $script:order.Add('reused') }
    $global:LASTEXITCODE=0
}
$env:BRAIN_SETUP_WARM_NPX='CachedNpxFixture'
New-PartialEntry $entry
New-PartialEntry $other
$script:interrupt=$false
$script:order.Clear()
$result=& $fetch
Check ($result -eq 0 -and [IO.File]::Exists($manifest)) ('partial cache recovers automatically: '+($script:order -join '|'))
Check ([IO.File]::Exists((Join-Path $other 'node_modules/wrangler/package.json'))) 'other npx entries preserved'
$script:order.Clear()
$result=& $fetch
Check ($result -eq 0 -and ($script:order -join '|') -ceq 'reused') 'complete cache reused'
[IO.Directory]::Move($entry,($entry+'.complete'))
$script:interrupt=$true
$script:order.Clear()
$result=& $fetch
Check ($result -eq 0 -and ($script:order -join '|') -ceq 'interrupted|wait-5|rebuilt') 'new partial entry repaired between attempts'
[IO.Directory]::Move($entry,($entry+'.rebuilt'))
New-PartialEntry $entry
$lock=[IO.Directory]::CreateDirectory((Join-Path $entry 'concurrency.lock'))
$script:order.Clear()
$result=& $fetch
Check ($result -eq -4058 -and [IO.Directory]::Exists($lock.FullName)) 'locked entry left to npm and failure propagated'
Write-Host ('SUMMARY '+$script:checks+'/'+$script:checks+' production-command decisions; Windows owned-job proof remains a host check')
