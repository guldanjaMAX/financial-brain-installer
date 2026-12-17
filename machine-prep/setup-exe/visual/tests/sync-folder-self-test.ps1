param([string]$Repo=(Join-Path $PSScriptRoot '../../../..'),[string]$Kit=$Repo,[string]$ReadSamples='')
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Repo=(Resolve-Path -LiteralPath $Repo).Path
$source=Join-Path $Repo 'machine-prep/setup-exe/visual/source/setup-exe'
$root=Join-Path ([IO.Path]::GetTempPath()) ('setup-folders-'+[Guid]::NewGuid().ToString('N'))
$junction=Join-Path $root 'profile\Box\Outside'
$counts=@{passed=0;failed=0}

function Check([string]$Name,[scriptblock]$Test) {
    try {
        & $Test
        $counts.passed++
        Write-Output ('PASS '+$Name)
    } catch {
        $counts.failed++
        Write-Output ('FAIL '+$Name+' ['+$_.FullyQualifiedErrorId+']')
    }
}
function Equal($Actual,$Expected) {
    if (($Actual -join '|') -cne ($Expected -join '|')) { throw 'FIXTURE_MISMATCH' }
}
function Reject([scriptblock]$Action) {
    try { $null=& $Action } catch { return }
    throw 'FIXTURE_EXPECTED_REJECTION'
}
function Folder([string]$Relative) {
    $path=Join-Path $root $Relative
    $null=[IO.Directory]::CreateDirectory($path)
    $path
}
function FixtureFile([string]$Relative,[string]$Text='') {
    $path=Join-Path $root $Relative
    $null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path,$Text)
}
function Find-Folders {
    [SyncFolderFixtures]::Find(
        [Func[string,string]] { param($name) $settings[$name] },
        [Func[string,string,string]] { param($key,$name) $registry[$key+'|'+$name] },
        [Func[System.Collections.Generic.IEnumerable[string]]] { ,$mounts }
    )
}
function Services { (Find-Folders).Keys | Sort-Object }

try {
    $null=[IO.Directory]::CreateDirectory($root)
    $detector=Join-Path $source 'SyncFolders.cs'
    $types=@('SetupBroker.cs','ProviderSurface.cs','ConPtyEngine.cs') | ForEach-Object { Join-Path $source $_ }
    $fixtureSource=@'
using System;
using System.Collections.Generic;
public static class SyncFolderFixtures {
    public static Dictionary<string, string[]> Find(Func<string, string> environment,
        Func<string, string, string> setting, Func<IEnumerable<string>> volumes) {
        return SyncFolders.Find(environment, setting, volumes);
    }
    public static string[] PickerRoots(string service, string[] roots, Func<string, string, string> setting) {
        return SyncFolders.PickerRoots(service, roots, setting);
    }
    public static string SelectRoot(string path, string[] roots) {
        return SyncFolders.SelectRoot(path, roots);
    }
    public static string SelectChild(string path, string[] roots) {
        return SyncFolders.SelectChild(path, roots);
    }
    public static string Identity(string path, int revision) {
        return FolderSelection.Select(path, revision).Revalidate();
    }
}
'@
    FixtureFile 'SyncFolderFixtures.cs' $fixtureSource
    $types+=@($detector,(Join-Path $root 'SyncFolderFixtures.cs'))
    $csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $assembly=Join-Path $root 'SyncFolderFixtures.dll'
    & $csc /nologo /target:library /nowarn:0649 ("/out:$assembly") /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll @types
    if ($LASTEXITCODE -ne 0) { throw 'FIXTURE_COMPILE_FAILED' }
    $null=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($assembly))
    . (Join-Path $source 'setup-control.ps1')
    . (Join-Path $Kit 'steps.ps1') -StepsFunctionsOnly

    $settings=@{APPDATA=(Folder 'roaming'); LOCALAPPDATA=(Folder 'local'); USERPROFILE=(Folder 'profile');
        ProgramFiles=(Folder 'programs'); 'ProgramFiles(x86)'=(Folder 'programs32')}
    $registry=@{}
    $mounts=[string[]]@()
    $googleKey='HKEY_CURRENT_USER\Software\Google\DriveFS|DefaultMountPoint'
    $oneDriveKey='HKEY_CURRENT_USER\Software\Microsoft\OneDrive\Accounts\Business1|UserFolder'
    $signedOutGoogle=Folder 'signed-out-google'
    $oneDrive=Folder 'profile\Work files'
    $dropboxPersonal=Folder 'profile\Personal files'
    $dropboxWork=Folder 'profile\Team files'
    $box=Folder 'profile\Box'

    Check 'missing clients hide every card even with leftover folder and path settings' {
        $settings.OneDrive=$oneDrive
        FixtureFile 'roaming\Dropbox\info.json' (@{personal=@{path=$dropboxPersonal}} | ConvertTo-Json -Compress)
        $registry[$googleKey]=$signedOutGoogle
        Equal @(Services) @()
        $settings.Remove('OneDrive')
    }

    $null=Folder 'local\Google\DriveFS'
    FixtureFile 'programs\Dropbox\Client\Dropbox.exe'
    FixtureFile 'local\Microsoft\OneDrive\OneDrive.exe'
    FixtureFile 'programs\Box\Box\Box.exe'
    [IO.Directory]::Delete($box)
    FixtureFile 'roaming\Dropbox\info.json' '{}'
    Check 'installed but signed-out clients hide every service' { Equal @(Services) @() }

    Check 'Google Drive uses the configured mount with My Drive' {
        $drive=Folder 'google mount\My Drive'
        $registry[$googleKey]=Split-Path -Parent $drive
        Equal (Find-Folders)['google-drive'] $drive
    }
    Check 'Google Drive uses a live labeled drive when the preference moved' {
        $drive=Folder 'different google mount\My Drive'
        $registry[$googleKey]=$signedOutGoogle
        $mounts=[string[]]@(Split-Path -Parent $drive)
        Equal (Find-Folders)['google-drive'] $drive
    }
    Check 'Dropbox uses valid roaming and local info.json account folders once each' {
        FixtureFile 'roaming\Dropbox\info.json' (@{personal=@{path=$dropboxPersonal};business=@{path=$dropboxWork}} | ConvertTo-Json -Compress)
        FixtureFile 'local\Dropbox\info.json' (@{personal=@{path=$dropboxPersonal}} | ConvertTo-Json -Compress)
        Equal (Find-Folders)['dropbox'] @($dropboxPersonal,$dropboxWork)
    }
    Check 'Dropbox ignores malformed, missing and nonlocal paths' {
        FixtureFile 'roaming\Dropbox\info.json' '{broken'
        FixtureFile 'local\Dropbox\info.json' (@{personal=@{path='\\server\share'};business=@{path=(Join-Path $root 'missing')}} | ConvertTo-Json -Compress)
        Equal (Find-Folders)['dropbox'] @()
    }
    Check 'OneDrive uses the environment and registry, keeping distinct roots' {
        $personal=Folder 'profile\OneDrive'
        $settings.OneDriveConsumer=$personal
        $settings.OneDrive=$personal
        $registry[$oneDriveKey]=$oneDrive
        Equal @((Find-Folders)['onedrive'] | Sort-Object) @($personal,$oneDrive)
        $settings.Remove('OneDriveConsumer')
    }
    Check 'OneDrive picker falls back for signed-out and stale roots after reaching local metadata' {
        $script:accountReads=0
        $roots=[SyncFolderFixtures]::PickerRoots('onedrive', [string[]]@($oneDrive),
            [Func[string,string,string]] { param($key,$name) $script:accountReads++; return $null })
        Equal $roots @()
        if ($script:accountReads -ne 10) { throw 'ACCOUNT_DECISION_NOT_REACHED' }
    }
    Check 'OneDrive picker keeps only a signed-in existing account root' {
        $script:accountReads=0
        $roots=[SyncFolderFixtures]::PickerRoots('onedrive', [string[]]@($oneDrive,$settings.OneDrive),
            [Func[string,string,string]] { param($key,$name)
                $script:accountReads++
                if ($key.EndsWith('Business1')) {
                    if ($name -ceq 'UserEmail') { return 'fixture@example.invalid' }
                    if ($name -ceq 'UserFolder') { return $oneDrive }
                }
                return $null
            })
        Equal $roots @($oneDrive)
        if ($script:accountReads -ne 11) { throw 'ACCOUNT_DECISION_NOT_REACHED' }
    }
    Check 'other picker services retain their roots without any account lookup' {
        Equal ([SyncFolderFixtures]::PickerRoots('box', [string[]]@($box),
            [Func[string,string,string]] { throw 'UNEXPECTED_ACCOUNT_LOOKUP' })) @($box)
    }
    Check 'provider settings cannot turn the profile or its parent into a quick pick' {
        $settings.OneDrive=$settings.USERPROFILE
        $registry[$oneDriveKey]=$root
        Equal (Find-Folders)['onedrive'] @()
    }
    Check 'Box uses its installed default profile mount' {
        $null=Folder 'profile\Box'
        Equal (Find-Folders)['box'] $box
    }

    if ($ReadSamples) {
        $registry[$googleKey]=Split-Path -Parent (Folder 'google mount\My Drive')
        $registry[$oneDriveKey]=$oneDrive
        $settings.OneDrive=$oneDrive
        FixtureFile 'roaming\Dropbox\info.json' (@{personal=@{path=$dropboxPersonal}} | ConvertTo-Json -Compress)
        $found=Find-Folders
        foreach($serviceName in 'dropbox','google-drive','onedrive','box') {
            Check ("$serviceName card, explicit root and child, approved identities, first loads and root guard") {
                $servicePath=$found[$serviceName][0]
                $samplePath=Join-Path $servicePath 'Invoices'
                $null=[IO.Directory]::CreateDirectory($samplePath)
                $picked=[SyncFolderFixtures]::SelectChild($samplePath,@($servicePath))
                Equal (Get-SetupFolderIdentity $picked) ([SyncFolderFixtures]::Identity($picked,1))
                Reject { [SyncFolderFixtures]::SelectChild($servicePath,@($servicePath)) }
                $explicit=[SyncFolderFixtures]::SelectRoot(($servicePath+'\'),@($servicePath))
                Equal $explicit $servicePath
                foreach($selection in $picked,$explicit) {
                    Equal (Get-SetupFolderIdentity $selection) ([SyncFolderFixtures]::Identity($selection,1))
                    & node $ReadSamples $Kit $selection $picked
                    if ($LASTEXITCODE -ne 0) { throw 'FIRST_LOAD_FAILED' }
                    Equal (Get-SetupFolderIdentity $selection) ([SyncFolderFixtures]::Identity($selection,1))
                }
            }
        }
    }

    $child=Folder 'profile\Box\Statements'
    $nearby=Folder 'profile\Box old\Statements'
    $outside=Folder 'outside'
    $null=New-Item -ItemType Junction -Path $junction -Target $outside
    Check 'native scope requires a real child inside the selected service' {
        Equal ([SyncFolderFixtures]::SelectChild($child,@($box))) $child
        Reject { [SyncFolderFixtures]::SelectChild($box,@($box)) }
        Reject { [SyncFolderFixtures]::SelectRoot($child,@($box)) }
        Reject { [SyncFolderFixtures]::SelectRoot($nearby,@($box)) }
        Reject { [SyncFolderFixtures]::SelectRoot($junction,@($junction)) }
        Equal ([SyncFolderFixtures]::SelectRoot($box,@($box.ToUpperInvariant()))) $box
        Reject { [SyncFolderFixtures]::SelectChild($nearby,@($box)) }
        Reject { [SyncFolderFixtures]::SelectChild($junction,@($box)) }
        Reject { [SyncFolderFixtures]::SelectChild((Join-Path $box '..\Box old\Statements'),@($box)) }
    }
    Check 'PowerShell first-files guard and identity accept only the selected folder' {
        Equal (Assert-FirstFilesFolder $child) $child
        Equal (Get-SetupFolderIdentity $child) ([SyncFolderFixtures]::Identity($child,1))
        Reject { Assert-FirstFilesFolder ([IO.Path]::GetPathRoot($child)) }
        Reject { Assert-FirstFilesFolder $env:USERPROFILE }
        Reject { Assert-FirstFilesFolder $junction }
    }
    Check 'cloud folder allowance still rejects a junction using native metadata' {
        Reject { Assert-LocalPath $junction -AllowCloudDirectories }
        Reject { [KitSetupFolder]::Identity($junction) }
        Reject { [SyncFolderFixtures]::Identity($junction,1) }
    }
    Check 'the first-files runner hands only the selected path to the fake product' {
        $script:Brain=Join-Path $root 'folder-product.mjs'
        $script:Manifest=Join-Path $root 'fixture-manifest.json'
        FixtureFile 'folder-product.mjs' @'
import assert from 'node:assert/strict';
export async function runCliCommandWithCredentialBoundary(operation, callback) {
    assert.equal(operation, 'setup');
    await callback();
}
export async function cmdSetupInteractive(target, { flags, setupOptions }) {
    assert.equal(flags.path, process.env.FIXTURE_APPROVED_FOLDER);
    await setupOptions.cmdIngest(target);
}
export async function cmdIngest(_target, { flags }) {
    assert.deepEqual(flags, { path: process.env.FIXTURE_APPROVED_FOLDER, source: 'documents', limit: '200' });
}
export function closePromptsForTesting() {}
'@
        $env:FIXTURE_APPROVED_FOLDER=$child
        try {
            $arguments=Get-FirstFilesProcessArguments 'setup' $child
            & node @arguments
            if ($LASTEXITCODE -ne 0 -or -not [IO.File]::Exists((Join-Path $root 'FIRST-FILES-BATCH-DONE.txt'))) {
                throw 'FIXTURE_FIRST_FILES_FAILED'
            }
        } finally { Remove-Item -LiteralPath 'Env:FIXTURE_APPROVED_FOLDER' }
    }
} finally {
    if ([IO.Directory]::Exists($junction)) { [IO.Directory]::Delete($junction) }
    if ([IO.Directory]::Exists($root)) { [IO.Directory]::Delete($root,$true) }
}
Write-Output ('Windows PowerShell 5.1 sync folders: '+$counts.passed+' passed, '+$counts.failed+' failed')
if ($counts.failed) { exit 1 }
