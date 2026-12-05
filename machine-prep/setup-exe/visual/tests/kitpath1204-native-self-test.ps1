# Offline Windows PowerShell 5.1: real kit verification/copy and diagnostic-to-help path.
[CmdletBinding()]param([string]$Root='', [Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (!$Root) { $Root=Split-Path $PSScriptRoot -Parent }
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$Output=[IO.Path]::GetFullPath($Output)
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=Join-Path $Output 'local'
$env:APPDATA=$Output; $env:TEMP=$Output; $env:TMP=$Output; $env:BRAIN_NO_WRANGLER_LOGIN='1'
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA
$source=Join-Path $Root 'source/setup-exe'
$script:Documents=Join-Path $Output 'OneDrive/Documents'
$null=New-Item -ItemType Directory -Path $script:Documents -Force
# Substitute only Known Folder lookup. All verification and filesystem code is production code.
$engine=[IO.File]::ReadAllText((Join-Path $source 'engine/setup.ps1'))
$fixtureEngine=Join-Path $Output 'engine.ps1'
[IO.File]::WriteAllText($fixtureEngine,$engine.Replace("[Environment]::GetFolderPath('MyDocuments')",'$script:Documents'))
. $fixtureEngine -FunctionsOnly
Add-Type -AssemblyName System.IO.Compression.FileSystem
$script:BundleFiles=@('start.ps1','steps.ps1','runtime.bin')
$payload=Join-Path $Output 'payload'; $null=New-Item -ItemType Directory -Path $payload
foreach ($name in $script:BundleFiles) { [IO.File]::WriteAllText((Join-Path $payload $name),'synthetic verified '+$name) }
$script:RuntimePackageFilename='runtime.bin'
$script:RuntimePackageBytes=(Get-Item (Join-Path $payload 'runtime.bin')).Length
$script:RuntimePackageSha256=(Get-FileHash (Join-Path $payload 'runtime.bin') -Algorithm SHA256).Hash.ToLowerInvariant()
$script:Zip=Join-Path $Output 'fixture.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($payload,$script:Zip)
$script:BundleSha256=(Get-FileHash $script:Zip -Algorithm SHA256).Hash.ToLowerInvariant()
$script:BundleBytes=(Get-Item $script:Zip).Length
$script:BundleUrl='https://financialbrain.ai/fixture.zip'
$script:Downloads=0; $script:Unblocks=0; $script:DocumentReads=0
# No transport exists in this process. Retain Get-VerifiedDownload and its hash/size checks.
function Save-Https([string]$Url,[string]$Destination,[string[]]$Hosts) {
    $script:Downloads++; Copy-Item -LiteralPath $script:Zip -Destination $Destination
}
function Unblock-File([string]$LiteralPath) {
    if (-not (Test-Path -LiteralPath $LiteralPath -PathType Leaf)) { throw 'UNBLOCK_FILE_MISSING' }
    $script:Unblocks++
}
function Get-Item {
    param([string]$LiteralPath,[switch]$Force)
    if ($LiteralPath.StartsWith($script:Documents,[StringComparison]::OrdinalIgnoreCase)) {
        $script:DocumentReads++
        return [pscustomobject]@{Attributes=[IO.FileAttributes]::ReparsePoint}
    }
    Microsoft.PowerShell.Management\Get-Item -LiteralPath $LiteralPath -Force:$Force
}
function Check($Value,[string]$Name) { if (!$Value) { throw ('KITPATH_'+$Name) }; $script:Count++ }
$script:Count=0
# Prove the simulated OneDrive boundary is active, then require zero reads during install.
$caught=$false
try { Assert-PlainPath $script:Documents } catch { $caught=$_.Exception.Message -ceq 'REPARSE_PATH' }
Check ($caught -and $script:DocumentReads -eq 1) 'reparse-control-reached'
$script:DocumentReads=0
$oldKit=Join-Path (Join-Path $script:Documents 'Financial Brain') ('kit-'+$script:BundleSha256)
$null=New-Item -ItemType Directory -Path $oldKit -Force
[IO.File]::WriteAllText((Join-Path $oldKit 'keep.txt'),'old Documents kit')
$expected=Join-Path (Join-Path $env:LOCALAPPDATA 'FinancialBrain') ('kit-'+$script:BundleSha256)
$null=New-Item -ItemType Directory -Path $expected -Force
[IO.File]::WriteAllText((Join-Path $expected 'start.ps1'),'stale partial kit')
$kit=Get-ClientBundle
Check ($kit -ceq $expected -and $script:Downloads -eq 1 -and $script:Unblocks -eq 3) 'real-stale-copy-decision'
Check ($script:DocumentReads -eq 0 -and [IO.File]::ReadAllText((Join-Path $oldKit 'keep.txt')) -ceq 'old Documents kit') 'old-documents-untouched'
Check ([IO.File]::ReadAllText((Join-Path $script:Work 'previous-kit/start.ps1')) -ceq 'stale partial kit') 'changed-owned-kit-retained'
Assert-ClientTree $payload $kit
Check ((Get-ChildItem -LiteralPath $kit).Count -eq 3) 'replacement-exact-tree'
# Healthy retry also re-verifies against another pinned extraction.
$script:Work=$null
$again=Get-ClientBundle
Check ($again -ceq $expected -and $script:Downloads -eq 2 -and $script:Unblocks -eq 6) 'healthy-retry-verified'
Check (!(Test-Path -LiteralPath (Join-Path $script:Work 'previous-kit'))) 'healthy-kit-not-moved'
# Corrupt download reaches the real hash check before any kit replacement/unblock.
$script:BundleSha256='0'*64; $script:Work=$null; $caught=$false
try { Get-ClientBundle } catch { $caught=$_.Exception.Message -ceq 'DOWNLOAD_HASH' }
Check ($caught -and $script:Downloads -eq 3 -and $script:Unblocks -eq 6) 'bad-download-stops-before-write'
Assert-ClientTree $payload $expected
Check ([IO.File]::ReadAllText((Join-Path $expected 'start.ps1')) -ceq 'synthetic verified start.ps1') 'verified-kit-preserved'
# Execute only extracted production functions. No actual installer stages are invoked.
Remove-Item Function:\Get-Item
$env:BRAIN_SETUP_SESSION=$source
. (Join-Path $source 'engine-observer.ps1')
$startBlock=Get-VisualEngineScript (Join-Path $Root 'tests/fixtures/engine/start.ps1')
function FunctionText([string]$Name) {
    $found=$startBlock.Ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $Name},$true)
    if ($null -eq $found) { throw ('FUNCTION_MISSING_'+$Name) }
    return $found.Extent.Text
}
$originalLocal=FunctionText 'Assert-LocalPath'
Invoke-Expression $originalLocal
Invoke-Expression ((FunctionText 'Get-OwnerFilesFolder').Replace("[Environment]::GetFolderPath('MyDocuments')",'$script:Documents'))
$plain=Get-OwnerFilesFolder
Check ($plain -ceq (Join-Path $script:Documents 'Financial Brain')) 'plain-documents-retained'
# Exercise the real path walk and Win32 reparse classifier with a real junction.
. (Join-Path $source 'setup-control.ps1')
$junction=Join-Path $Output 'linked-documents'
& $env:ComSpec /d /c ('mklink /J "'+$junction+'" "'+$script:Documents+'"') | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'JUNCTION_CREATION_FAILED' }
$script:Documents=$junction
$caught=$false
try { Assert-LocalPath $junction -AllowCloudDirectories } catch { $caught=$_.Exception.Message -ceq 'REPARSE_PATH' }
Check ($caught -and ((Get-Item -LiteralPath $junction -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) 'real-junction-rejected-with-cloud-switch'
$fallback=Get-OwnerFilesFolder
Check ($fallback -ceq (Join-Path $env:USERPROFILE 'Financial Brain') -and (Test-Path -LiteralPath $fallback -PathType Container)) 'junction-visible-fallback'
$script:Documents=Join-Path $Output 'OneDrive/Documents'
# Retain the source verifier and verify cloud-directory switch propagation independently.
# This simulates the cloud policy boundary, not a real Dropbox/OneDrive installation.
$script:PathChecks=New-Object 'System.Collections.Generic.List[string]'
function Assert-LocalPath([string]$Path,[switch]$AllowCloudDirectories) {
    $script:PathChecks.Add(([string][bool]$AllowCloudDirectories)+':'+$Path)
    return [IO.Path]::GetFullPath($Path)
}
Invoke-Expression (FunctionText 'Test-ClientFiles')
$script:Payload=@('start.ps1','steps.ps1','runtime.bin'); $script:Pins=@{}
$bad=Join-Path $Output 'owner-verifier'; $null=New-Item -ItemType Directory -Path $bad
foreach ($name in $script:Payload) { [IO.File]::WriteAllText((Join-Path $bad $name),'synthetic '+$name) }
$rows=@($script:Payload | ForEach-Object { ('0'*64)+'  '+$_ })
[IO.File]::WriteAllLines((Join-Path $bad 'SHA256SUMS'),[string[]]$rows)
$caught=$false
try { Test-ClientFiles $bad -AllowCloudDirectories } catch { $caught=$_.Exception.Message -ceq 'CHECKSUM_MISMATCH' }
Check ($caught -and $script:PathChecks.Count -eq 3 -and @($script:PathChecks | Where-Object { !$_.StartsWith('True:') }).Count -eq 0) 'cloud-directories-still-check-file-hashes'
$script:PathChecks.Clear()
$caught=$false
try { Test-ClientFiles $bad } catch { $caught=$_.Exception.Message -ceq 'CHECKSUM_MISMATCH' }
Check ($caught -and $script:PathChecks.Count -eq 3 -and @($script:PathChecks | Where-Object { !$_.StartsWith('False:') }).Count -eq 0) 'runtime-verification-stays-strict'
# Real owner-copy function with a synthetic already-checked source. Verify both calls.
$script:OwnerSource=$bad
$script:VerifyCalls=New-Object 'System.Collections.Generic.List[string]'
function Test-ClientFiles([string]$Folder,[switch]$AllowCloudDirectories) {
    $script:VerifyCalls.Add(([string][bool]$AllowCloudDirectories)+':'+$Folder)
}
Invoke-Expression ((FunctionText 'Save-OwnerSetupFiles').Replace('$PSScriptRoot','$script:OwnerSource'))
Save-OwnerSetupFiles
$digest=(Get-FileHash -LiteralPath (Join-Path $bad 'SHA256SUMS') -Algorithm SHA256).Hash.ToLowerInvariant()
$visibleCopy=Join-Path $plain ('kit-'+$digest)
Check ($script:VerifyCalls.Count -eq 2 -and $script:VerifyCalls[0] -ceq ('False:'+$bad) -and $script:VerifyCalls[1] -ceq ('True:'+$visibleCopy)) 'owner-copy-verifies-source-and-destination'
Check ((Get-ChildItem -LiteralPath $visibleCopy).Count -eq 4) 'owner-copy-visible-files'
# Run the encoded standalone handoff against an inert script carrying every real anchor.
# Substitute only Known Folder lookup in the generated command, keeping scratch boundaries.
$start=Join-Path $Output 'standalone-start.ps1'
$original=[IO.File]::ReadAllText((Join-Path $Root 'tests/fixtures/engine/start.ps1'))
$tokens=$null; $errors=$null
$originalAst=[Management.Automation.Language.Parser]::ParseInput($original,[ref]$tokens,[ref]$errors)
$inert="param([switch]`$SetupConsent)`n`$ErrorActionPreference='Stop'`n"
$inert+='function Assert-LocalPath([string]$Path,[switch]$AllowCloudDirectories) { return $Path }'+"`n"
# The standalone launcher validates every overlay anchor before executing.
# Include the shortcut definition even though this inert entry never calls it.
foreach ($name in @('Get-OwnerFilesFolder','Test-ClientFiles','Save-OwnerSetupFiles','Write-FolderShortcut')) {
    $function=$originalAst.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name},$true)
    if ($null -eq $function) { throw ('STANDALONE_FUNCTION_MISSING_'+$name) }
    $inert+=$function.Extent.Text+"`n"
}
$inert+='if (!$SetupConsent) { throw ''CONSENT_ARGUMENT_LOST'' }'+"`n"
$inert+='[IO.File]::WriteAllText((Join-Path $PSScriptRoot ''standalone-folder.txt''),(Get-OwnerFilesFolder))'+"`nexit 0`n"
[IO.File]::WriteAllText($start,$inert)
$encoded=Get-LocalKitLauncherCommand $start
$command=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
# The source-data substitutions execute first; replace the Known Folder only in their output.
$command=$command.Replace('$tokens=$null; $errors=$null', '$text=$text.Replace("[Environment]::GetFolderPath(''MyDocuments'')",''$env:KITPATH_DOCUMENTS''); $tokens=$null; $errors=$null')
$env:KITPATH_DOCUMENTS=$script:Documents
$encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -EncodedCommand $encoded
Check ($LASTEXITCODE -eq 0 -and [IO.File]::ReadAllText((Join-Path $Output 'standalone-folder.txt')) -ceq $plain) 'standalone-visible-folder-and-psscriptroot'
Check ([IO.File]::ReadAllText($start) -ceq $inert) 'standalone-original-bytes-untouched'
# Reuse the owner destination; preserve a different destination without overwriting backups.
Invoke-Expression (FunctionText 'Write-FolderShortcut')
function Save-OwnerSetupFiles { $script:OwnerCopies++ }
$script:ShortcutFolder=Join-Path $Output 'shortcuts'; $null=New-Item -ItemType Directory -Path $script:ShortcutFolder
function Get-StartMenuFolder { return $script:ShortcutFolder }
$script:Run=Join-Path $env:LOCALAPPDATA 'FinancialBrainClient/0436'
$priorBackup=Join-Path $script:ShortcutFolder 'Financial Brain - files (old).lnk'
[IO.File]::WriteAllText($priorBackup,'preserved earlier backup')
foreach ($mode in @('healthy','stale-working-directory','direct-folder','legacy','custom')) {
    $link=Join-Path $script:ShortcutFolder 'Financial Brain - files.lnk'
    [IO.File]::WriteAllText($link,('synthetic shortcut '+$mode))
    $script:ShortcutCalls=0; $script:ShortcutSaves=0; $script:OwnerCopies=0
    $arguments='"'+$plain+'"'
    if ($mode -ceq 'legacy') { $arguments='"'+(Join-Path $env:LOCALAPPDATA 'FinancialBrain')+'"' }
    if ($mode -ceq 'custom') { $arguments='"custom-folder"' }
    $target=Join-Path $env:SystemRoot 'explorer.exe'
    if ($mode -ceq 'direct-folder') { $target=$plain; $arguments='' }
    $script:OldShortcut=[pscustomobject]@{TargetPath=$target;Arguments=$arguments;WorkingDirectory=$(if($mode -ceq 'stale-working-directory'){'old-runtime'}else{$script:Run})}
    $script:NewShortcut=[pscustomobject]@{TargetPath='';Arguments='';WorkingDirectory='';Description=''}
    $script:NewShortcut | Add-Member -MemberType ScriptMethod -Name Save -Value { $script:ShortcutSaves++ }
    $script:Shell=[pscustomobject]@{}
    $script:Shell | Add-Member -MemberType ScriptMethod -Name CreateShortcut -Value {
        param($Path)
        $script:ShortcutCalls++
        if ($script:ShortcutCalls -eq 1) { return $script:OldShortcut }
        return $script:NewShortcut
    }
    function New-Object { param([string]$ComObject) if ($ComObject -cne 'WScript.Shell') { throw 'COM_FORBIDDEN' }; return $script:Shell }
    $before=@(Get-ChildItem -LiteralPath $script:ShortcutFolder).Count
    try { Write-FolderShortcut } finally { Remove-Item Function:\New-Object }
    $different=$mode -cin @('legacy','custom')
    Check ($script:OwnerCopies -eq 1 -and $script:ShortcutCalls -eq 2 -and $script:ShortcutSaves -eq [int]$different) ('shortcut-decision-reached-'+$mode)
    if ($different) {
        $slot=if($mode -ceq 'legacy'){2}else{3}
        $backup=Join-Path $script:ShortcutFolder ('Financial Brain - files (old '+$slot+').lnk')
        Check ([IO.File]::ReadAllText($backup) -ceq ('synthetic shortcut '+$mode)) ('shortcut-original-preserved-'+$mode)
    } else {
        Check ([IO.File]::ReadAllText($link) -ceq ('synthetic shortcut '+$mode) -and @(Get-ChildItem -LiteralPath $script:ShortcutFolder).Count -eq $before) ('shortcut-reused-'+$mode)
    }
    Check ([IO.File]::ReadAllText($priorBackup) -ceq 'preserved earlier backup') ('shortcut-backup-untouched-'+$mode)
}
. (Join-Path $source 'engine-observer.ps1')
$harness=@'
public static class KitPathHelpProbe {
    public static bool Verify(string[] lines, string code) {
        var tail=new EngineOutputTail();
        foreach (string line in lines) { char[] chars=(line+"\n").ToCharArray(); tail.Append(chars,chars.Length); }
        string[] output=tail.Tail();
        if(tail.Stop==null || tail.Stop.Check!="kit-folder") throw new Exception("KIT_CHECK_LOST");
        var note=new HelpEnvelope(new string('a',32),"","fixture-build","prepare","engine-exited","fresh",1,
            engineExitCode:1,engineOutput:output,stop:tail.Stop);
        if(!note.Note.Contains(" "+code) || !note.Note.Contains("Setup could not prepare its local setup files") ||
            note.Note.Contains("check-unavailable")) throw new Exception("KIT_HELP_CODE_LOST");
        char[] privateLine="Engine error unknown:1 PRIVATE_TEXT\n".ToCharArray();
        tail.Append(privateLine,privateLine.Length);
        if(String.Join("\n",tail.Tail()).Contains("PRIVATE_TEXT")) throw new Exception("KIT_TAIL_OPENED");
        return true;
    }
}
'@
Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $source 'SetupHelp.cs'))+$harness) -ReferencedAssemblies @('System.Web.Extensions','System.Core','System.Security','System.Xml')
$script:Captured=New-Object 'System.Collections.Generic.List[string]'
function Write-Host { param($Object) $script:Captured.Add([string]$Object) }
$script:VisualDiagnosticStage='prepare'
foreach ($code in @('REPARSE_PATH','LOCAL_PATH_REQUIRED','EXISTING_KIT_CHANGED','ZIP_COUNT','ZIP_PATH')) {
    $script:Captured.Clear()
    try { throw $code } catch { Write-VisualEngineFailure $_ }
    Check ($script:Captured.Count -eq 2 -and [KitPathHelpProbe]::Verify($script:Captured.ToArray(),$code)) ('help-roundtrip-'+$code)
}
if ($script:Count -ne 38) { throw ('KITPATH_COUNT: expected 38, reached ' + $script:Count) }
Microsoft.PowerShell.Utility\Write-Host 'SUMMARY 38/38 offline kit, visible-folder, shortcut and help decisions; cloud policy simulated; no network, browser or credentials'
