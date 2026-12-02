# Windows PowerShell 5.1. Only prerequisite preparation and verified kit handoff.
[CmdletBinding()]
param([switch]$FunctionsOnly)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$script:NodeVersion = '24.22.3'
$script:NodeUrl = 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-x64.msi'
$script:NodeSha256 = '4a1ab5bdec5434bae58efae6c3e5077a011f6f1e76d2b47b7b10af043f7db545'
# Offline source proves this version's ZIP only. MAIN must verify the MSI row at:
# https://nodejs.org/dist/v24.22.3/SHASUMS256.txt and confirm current v24 LTS.
$script:GitVersion = '2.56.1'
$script:GitUrl = 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/Git-2.56.1-64-bit.exe'
$script:GitSha256 = 'c330c72e10b408cc39994bfefdb63542b0d93d21699325c3e0bd874af8a5a559'
$script:ClaudeUrl = 'https://claude.ai/install.ps1'
$script:BundleUrl = 'https://financialbrain.ai/download/financial-brain-0.4.36-3bac1e81ac67f415.zip'
$script:BundleSha256 = '3bac1e81ac67f4159bfb564f14be8b79204ccb3940c2603717890b3f8fd39d8b'
$script:BundleBytes = 8612715
$script:BundleIsFixture = $false
$script:BundleFiles = @('1-Start-here.cmd','2-Create-my-Brain.cmd','3-Connect-Google.cmd','4-Connect-Claude.cmd','SHA256SUMS','START-HERE.txt','What each file does.txt','brain-installer-0.4.36-runtime-identity.json','brain-installer-0.4.36.tgz','company-google.mjs','pre-session-check.mjs','start.ps1','steps.ps1','google-desktop-client.json')
$script:Stage = 'computer-check'
$script:Next = 'Keep this window open and ask your installer to review this step before trying again.'
$script:NativeExit = $null
$script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
$script:Work = $null
$script:GitLocation = 'verified location'
function Write-Step([int]$Number,[string]$Stage,[string]$Line,[string]$Next) {
    $script:Stage=$Stage; $script:Next=$Next
    Write-Host $Line
}
function Assert-Pin([string]$Url,[string]$Hash,[string[]]$Hosts) {
    if ($Url -match 'PIN_ME_' -or $Hash -cnotmatch '^[0-9a-f]{64}$') { throw 'PIN_REQUIRED' }
    $uri=[Uri]$Url
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -cne 'https' -or $Hosts -cnotcontains $uri.Host -or $uri.UserInfo -or $uri.Port -ne 443) { throw 'PIN_HOST' }
}
function Assert-SetupPins {
    if ($script:BundleIsFixture) { throw 'BUNDLE_FIXTURE_NOT_RELEASE' }
    Assert-Pin $script:NodeUrl $script:NodeSha256 @('nodejs.org')
    Assert-Pin $script:GitUrl $script:GitSha256 @('github.com')
    Assert-Pin $script:BundleUrl $script:BundleSha256 @('financialbrain.ai')
    if ($script:NodeVersion -cnotmatch '^24\.\d+\.\d+$' -or $script:NodeUrl -cne ('https://nodejs.org/dist/v'+$script:NodeVersion+'/node-v'+$script:NodeVersion+'-x64.msi')) { throw 'NODE_PIN_VERSION' }
    if ($script:GitVersion -match 'PIN_ME_' -or $script:GitUrl -notmatch ('/Git-'+[regex]::Escape($script:GitVersion)+'-64-bit\.exe$')) { throw 'GIT_PIN_VERSION' }
}
function Assert-PlainPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path -match '[";\r\n]') { throw 'LOCAL_PATH_REQUIRED' }
    $cursor=[IO.Path]::GetFullPath($Path)
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            if ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'REPARSE_PATH' }
        }
        $parent=Split-Path -Path $cursor -Parent
        if ($parent -eq $cursor) { break }; $cursor=$parent
    }
}
function Assert-Platform {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -cne 'AMD64') { throw 'WINDOWS_X64_REQUIRED' }
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    try { $principal=New-Object Security.Principal.WindowsPrincipal($identity); if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'STANDARD_USER_REQUIRED' } } finally { $identity.Dispose() }
    Assert-PlainPath $env:LOCALAPPDATA; Assert-PlainPath $env:USERPROFILE
}
function Refresh-Path {
    $parts=@([Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User'),$env:Path,(Join-Path $env:USERPROFILE '.local\bin'),(Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd'),(Join-Path $env:ProgramFiles 'Git\cmd'))
    $env:Path=($parts | Where-Object { $_ }) -join ';'
}
function Get-NodeState {
    $command=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { return @{Present=$false; Ready=$false; Major=0; Arch=''} }
    $value=@(& $command.Source -p 'JSON.stringify({major:Number(process.versions.node.split(String.fromCharCode(46))[0]),arch:process.arch})' 2>$null)
    if ($LASTEXITCODE -ne 0 -or $value.Count -ne 1) { throw 'NODE_UNREADABLE' }
    $facts=$value[0] | ConvertFrom-Json
    return @{Present=$true;Ready=([int]$facts.major -ge 22 -and $facts.arch -ceq 'x64');Major=[int]$facts.major;Arch=[string]$facts.arch}
}
function Get-GitCandidates {
    @(@{Path=(Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe'); Location='per-user folder'},
      @{Path=(Join-Path $env:ProgramFiles 'Git\cmd\git.exe'); Location='Program Files'})
    $command=Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { @{Path=$command.Source; Location='Windows PATH'} }
}
function Invoke-GitVersion([string]$Path) {
    $null=& $Path --version 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'GIT_UNREADABLE' }
}
function Test-Git {
    foreach ($candidate in @(Get-GitCandidates)) {
        if (-not (Test-Path -LiteralPath $candidate.Path -PathType Leaf)) { continue }
        Invoke-GitVersion $candidate.Path
        $script:GitLocation=$candidate.Location
        return $true
    }
    return $false
}
function Show-YesNo([string]$Text) {
    if ($env:BRAIN_SETUP_SESSION) { throw 'SETUP_UNMAPPED_PROMPT' }
    Add-Type -AssemblyName System.Windows.Forms
    $owner=New-Object System.Windows.Forms.Form
    $owner.TopMost=$true; $owner.StartPosition='CenterScreen'
    try {
        return ([System.Windows.Forms.MessageBox]::Show($owner,$Text,'Financial Brain',
            [System.Windows.Forms.MessageBoxButtons]::YesNo,
            [System.Windows.Forms.MessageBoxIcon]::Question,
            [System.Windows.Forms.MessageBoxDefaultButton]::Button2) -eq [System.Windows.Forms.DialogResult]::Yes)
    } finally { $owner.Dispose() }
}
function Test-SetupPublisher([string]$Path) {
    $signature=Get-AuthenticodeSignature -LiteralPath $Path
    return $signature.Status -eq 'Valid' -and $null -ne $signature.SignerCertificate
}
function Confirm-WindowsReady([string]$Tool,[string]$Installer) {
    if ($env:BRAIN_SETUP_SESSION) {
        $context=@{tool=$Tool;publisherVerified=(Test-SetupPublisher $Installer)}
        $approval=Confirm-SetupAction 'windows.ready' $context 1 (Get-SetupBinding $context)
        $ready=$context.publisherVerified -and $approval
    } else {
        Write-Host 'Client: Windows will ask for approval. Only you can click Yes; remote control cannot.'
        Write-Host 'Installer: give control back to your client now.'
        Write-Host 'Client: before any administrator sign-in, stop sharing and recording. You or your administrator signs in privately.'
        $ready=Show-YesNo 'Ready? Your client will now see a Windows prompt and click Yes.'
    }
    if (-not $ready) {
        $script:Next='Run Financial Brain Setup again from financialbrain.ai/install'
        throw 'WINDOWS_NOT_READY'
    }
}
function Find-Claude {
    $native=Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (Test-Path -LiteralPath $native -PathType Leaf) { return $native }
    if ($env:HOME) {
        $homeNative=Join-Path $env:HOME '.local\bin\claude.exe'
        if (Test-Path -LiteralPath $homeNative -PathType Leaf) { return $homeNative }
    }
    $found=Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }; return $null
}
function Confirm-Private([string]$Action) {
    if ($env:BRAIN_SETUP_SESSION) { return }
    Write-Host 'Installer: give control back to your client now.'
    Write-Host 'Client: stop sharing and recording. Keep remote control off for this private step.'
    Write-Host $Action
}
# Official CLI reference checked 2026-11-28 (no page publication date supplied):
# https://code.claude.com/docs/en/cli-reference
# auth status: exit 0 signed in, 1 signed out. Never retain or replay status JSON.
function Invoke-ClaudeAuthStatus([string]$Claude) {
    $oldPreference=$ErrorActionPreference
    try {
        $ErrorActionPreference='Continue'
        $global:LASTEXITCODE=$null
        $null=& $Claude auth status 2>$null
        if ($null -eq $LASTEXITCODE) { throw 'CLAUDE_AUTH_STATUS_FAILED' }
        return [int]$LASTEXITCODE
    } finally { $ErrorActionPreference=$oldPreference }
}
function Ensure-ClaudeSignedIn([string]$Claude) {
    $script:Stage='claude-sign-in'
    $script:FailureNext='Installer only: run claude auth status in this console; if signed out, run claude auth login, then reopen Financial Brain Setup. Do not bypass the tools check.'
    $script:Next=$script:FailureNext
    $script:ClientStopMessage='Claude sign-in did not finish; keep this window open while your installer reviews the support note.'
    $status=Invoke-ClaudeAuthStatus $Claude
    if ($status -ne 0 -and $status -ne 1) { throw 'CLAUDE_AUTH_STATUS_FAILED' }
    if ($status -eq 1) {
        if ($env:BRAIN_SETUP_SESSION) {
            Invoke-VisualClaudeLogin $Claude
            if ((Invoke-ClaudeAuthStatus $Claude) -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
            return
        }
        Confirm-Private 'Sign in to Claude in the browser window that just opened, then come back here.'
        try {
            # Inherit console input/output; never capture sign-in URLs, codes or prompts.
            $process=Start-Process -FilePath $Claude -ArgumentList 'auth login' -NoNewWindow -Wait -PassThru
            $script:NativeExit=$process.ExitCode
            if ($process.ExitCode -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
        } catch { throw 'CLAUDE_SIGN_IN_STOPPED' }
        if ((Invoke-ClaudeAuthStatus $Claude) -ne 0) { throw 'CLAUDE_SIGN_IN_STOPPED' }
    }
    $script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
}
function Save-Https([string]$Url,[string]$Destination,[string[]]$AllowedHosts) {
    [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
    $current=[Uri]$Url
    for ($redirect=0; $redirect -le 5; $redirect++) {
        if ($current.Scheme -cne 'https' -or $AllowedHosts -cnotcontains $current.Host -or $current.UserInfo -or $current.Port -ne 443) { throw 'DOWNLOAD_HOST' }
        $request=[Net.HttpWebRequest]::Create($current)
        $request.AllowAutoRedirect=$false; $request.Timeout=120000; $request.ReadWriteTimeout=120000
        $response=$request.GetResponse()
        try {
            $status=[int]$response.StatusCode
            if ($status -in @(301,302,303,307,308)) { $current=New-Object Uri($current,$response.Headers['Location']); continue }
            if ($status -ne 200) { throw 'DOWNLOAD_STATUS' }
            $inputStream=$response.GetResponseStream()
            $outputStream=[IO.File]::Open($Destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose(); $inputStream.Dispose() }
            return
        } finally { $response.Close() }
    }
    throw 'DOWNLOAD_REDIRECTS'
}
function Get-VerifiedDownload([string]$Url,[string]$Destination,[string]$Hash,[long]$Bytes,[string[]]$Hosts) {
    Assert-Pin $Url $Hash $Hosts
    Save-Https $Url $Destination $Hosts
    if ($Bytes -gt 0 -and (Get-Item -LiteralPath $Destination).Length -ne $Bytes) { throw 'DOWNLOAD_SIZE' }
    if ((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Hash) { throw 'DOWNLOAD_HASH' }
}
function Get-WorkFolder {
    if (-not $script:Work) {
        $base=Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup'
        Assert-PlainPath $base
        $null=New-Item -ItemType Directory -Path $base -Force
        $script:Work=Join-Path $base ('attempt-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Directory -Path $script:Work
    }
    return $script:Work
}
function Install-Node {
    $msi=Join-Path (Get-WorkFolder) 'node.msi'
    Get-VerifiedDownload $script:NodeUrl $msi $script:NodeSha256 0 @('nodejs.org')
    Confirm-WindowsReady 'node' $msi
    $process=Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList ('/i "'+$msi+'" /passive /norestart') -Verb RunAs -Wait -PassThru
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -eq 3010 -or $process.ExitCode -eq 1641) { return $true }
    if ($process.ExitCode -ne 0) { throw 'NODE_INSTALL' }
    Refresh-Path; return $false
}
function Install-Git {
    $exe=Join-Path (Get-WorkFolder) 'git.exe'
    Get-VerifiedDownload $script:GitUrl $exe $script:GitSha256 0 @('github.com','release-assets.githubusercontent.com','objects.githubusercontent.com')
    $target=Join-Path $env:LOCALAPPDATA 'Programs\Git'
    Assert-PlainPath $target
    $arguments='/CURRENTUSER /DIR="'+$target+'" /VERYSILENT /NORESTART /SP- /NOICONS /COMPONENTS='
    try {
        # No shell elevation: error 740 means no installer process was started.
        $process=Start-Process -FilePath $exe -ArgumentList $arguments -NoNewWindow -Wait -PassThru
    } catch {
        $cause=$_.Exception
        while ($cause -and -not ($cause -is [ComponentModel.Win32Exception])) { $cause=$cause.InnerException }
        if (-not $cause -or $cause.NativeErrorCode -ne 740) { throw }
        Confirm-WindowsReady 'git' $exe
        $process=Start-Process -FilePath $exe -ArgumentList $arguments -Verb RunAs -Wait -PassThru
    }
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -ne 0) { throw 'GIT_INSTALL' }; Refresh-Path
}
function Install-Claude {
    # Official native PowerShell bootstrap, isolated so its exit cannot skip our checks.
    # https://code.claude.com/docs/en/setup#install-claude-code (not fetched in this lane).
    $powershell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $command='& { $ErrorActionPreference = ''Stop''; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; try { Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression } catch { exit 1 } }'
    $process=Start-Process -FilePath $powershell -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -Command "'+$command+'"') -NoNewWindow -Wait -PassThru
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -ne 0) { throw 'CLAUDE_INSTALL' }; Refresh-Path
}
function Assert-ClientTree([string]$Expected,[string]$Actual) {
    Assert-PlainPath $Actual
    $entries=@(Get-ChildItem -LiteralPath $Actual -Force)
    if ($entries.Count -ne $script:BundleFiles.Count) { throw 'EXISTING_KIT_CHANGED' }
    foreach ($file in $entries) {
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $script:BundleFiles -cnotcontains $file.Name) { throw 'EXISTING_KIT_CHANGED' }
        $other=Join-Path $Expected $file.Name
        if ($file.Length -ne (Get-Item -LiteralPath $other).Length -or (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $other -Algorithm SHA256).Hash) { throw 'EXISTING_KIT_CHANGED' }
    }
}
function Get-ClientBundle {
    $work=Get-WorkFolder
    $zip=Join-Path $work 'client.zip'
    Get-VerifiedDownload $script:BundleUrl $zip $script:BundleSha256 $script:BundleBytes @('financialbrain.ai')
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[IO.Compression.ZipFile]::OpenRead($zip)
    try {
        $seen=New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
        if ($archive.Entries.Count -ne $script:BundleFiles.Count) { throw 'ZIP_COUNT' }
        foreach ($entry in $archive.Entries) {
            if ($script:BundleFiles -cnotcontains $entry.FullName -or -not $seen.Add($entry.FullName)) { throw 'ZIP_PATH' }
        }
    } finally { $archive.Dispose() }
    $fresh=Join-Path $work 'verified-kit'
    [IO.Compression.ZipFile]::ExtractToDirectory($zip,$fresh)
    $root=Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup\0.4.36'
    Assert-PlainPath $root
    $null=New-Item -ItemType Directory -Path $root -Force
    $kit=Join-Path $root ('kit-'+$script:BundleSha256)
    if (Test-Path -LiteralPath $kit) { Assert-ClientTree $fresh $kit }
    else { Move-Item -LiteralPath $fresh -Destination $kit }
    # Reverify against a freshly extracted pinned ZIP before changing zone marks.
    # If moved, the kit itself is the fresh extraction; no existing files were reused.
    foreach ($name in $script:BundleFiles) { Unblock-File -LiteralPath (Join-Path $kit $name) }
    return $kit
}
function Open-NumberOne([string]$kit) {
    $launcher=Join-Path $kit 'start.ps1'
    if ($env:BRAIN_SETUP_SESSION) {
        $global:LASTEXITCODE=$null
        & (Get-VisualEngineScript $launcher) -SetupConsent
        if ($global:LASTEXITCODE -ne 0) { throw 'NUMBER_ONE_STOPPED' }
        return
    }
    $powershell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $process=Start-Process -FilePath $powershell -ArgumentList ('-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "'+$launcher+'" -SetupConsent') -WorkingDirectory $kit -NoNewWindow -Wait -PassThru
    $script:NativeExit=$process.ExitCode
    if ($process.ExitCode -ne 0) { throw 'NUMBER_ONE_STOPPED' }
}
function Invoke-Setup {
    Assert-Platform; Assert-SetupPins; Refresh-Path
    $script:Stage='consent'
    if ($env:BRAIN_SETUP_SESSION) {
        $context=@{scopeDigest=(Get-SetupScopeDigest 'welcome')}
        $binding=Get-SetupBinding $context
        if ($env:BRAIN_SETUP_APPROVED_WELCOME) {
            Assert-SetupControlLive
            $approved=$env:BRAIN_SETUP_APPROVED_WELCOME -ceq $binding
        } else {
            $approved=Confirm-SetupAction 'setup.welcome' $context 1 $binding
        }
    } else {
        $approved=Show-YesNo 'This will install Node, Git and Claude Code and set up Financial Brain on this computer, including its local skill, bootstrap and PATH settings. This is your first Brain here, with no existing or interrupted setup. OK?'
    }
    if (-not $approved) { throw 'PREPARATION_NOT_APPROVED' }
    Write-Step 1 'node' 'preparing a required tool: Node.js (about 2 minutes if needed)' 'Run Financial Brain Setup again from financialbrain.ai/install'
    $node=Get-NodeState
    if (-not $node.Ready) {
        if ($node.Present -and $node.Major -ge 24) { throw 'NODE_INCOMPATIBLE' }
        if (Install-Node) { $script:Next='Restart Windows before continuing, then reopen Financial Brain Setup (about 5 minutes).'; throw 'REBOOT_REQUIRED' }
        if (-not (Get-NodeState).Ready) { throw 'NODE_NOT_READY' }
    }
    Write-Step 2 'git' 'preparing a required tool: Git (about 1 minute if needed)' 'Run Financial Brain Setup again from financialbrain.ai/install'
    if (-not (Test-Git)) { Install-Git; if (-not (Test-Git)) { throw 'GIT_NOT_READY' } }
    Write-Host ('Git found: '+$script:GitLocation+'.')
    Write-Step 3 'claude' 'preparing Claude Code (about 2 minutes if needed)' 'Run Financial Brain Setup again from financialbrain.ai/install'
    if (-not (Find-Claude)) { Install-Claude; if (-not (Find-Claude)) { throw 'CLAUDE_NOT_READY' } }
    Ensure-ClaudeSignedIn (Find-Claude)
    Write-Step 4 'kit' 'downloading and checking your setup files (about 1 minute)' 'Keep the setup folder and ask your installer to review the download before retrying (about 5 minutes).'
    $kit=Get-ClientBundle
    $script:Stage='handoff'
    Open-NumberOne $kit
}
function Get-HelpNoteFolders {
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $documents = [Environment]::GetFolderPath('MyDocuments')
    $ordinary = Join-Path $env:USERPROFILE 'Desktop'
    if ($desktop -and $desktop.TrimEnd('\') -ieq $ordinary.TrimEnd('\')) { return @($desktop,$documents) }
    # A redirected Desktop can be synced or unavailable; use the visible Documents folder.
    return @($documents)
}
function Open-HelpNote([string]$Path) {
    if ($env:BRAIN_SETUP_SESSION) { return }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    try {
        $notepad = Join-Path $env:SystemRoot 'System32\notepad.exe'
        $null = Start-Process -FilePath $notepad -ArgumentList ('"'+$Path+'"') -PassThru
    } catch { Write-Host 'Open the help note at the visible path printed here.' }
}
function Save-VisibleHelpNote([string[]]$Lines) {
    foreach ($destination in @(Get-HelpNoteFolders)) {
        if (-not $destination) { continue }
        try {
            $null = Assert-PlainPath $destination
            $path = Join-Path $destination 'Financial Brain help note.txt'
            $null = Assert-PlainPath $path
            if (Test-Path -LiteralPath $path) {
                # Preserve a prior note before replacing the visible copy.
                if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
                $backup = Join-Path $destination ('Financial Brain help note '+[Guid]::NewGuid().ToString('N')+'.txt')
                [IO.File]::Move($path,$backup)
            }
            $file=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try {
                $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($Lines -join [Environment]::NewLine)+[Environment]::NewLine)
                $file.Write($bytes,0,$bytes.Length)
            } finally { $file.Dispose() }
            return $path
        } catch { }
    }
    return $null
}
function Save-SetupStopNote([string[]]$Lines) {
    # Keep the original in the local temporary run folder, then add the visible copy.
    $original = $null
    try {
        Assert-PlainPath $env:TEMP
        $folder=Join-Path $env:TEMP ('FinancialBrain-Help-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Directory -Path $folder
        $original=Join-Path $folder 'SEND-TO-INSTALLER.txt'
        [IO.File]::WriteAllLines($original,$Lines,[Text.UTF8Encoding]::new($false))
    } catch { $original = $null }
    $visible=Save-VisibleHelpNote $Lines
    if ($visible) { return $visible }
    return $original
}
function Write-StopNote {
    if ($env:BRAIN_SETUP_SESSION) { Show-VisualStop; return }
    Write-Host $script:ClientStopMessage
    $lines=@('Financial Brain setup stopped.',('Stage: '+$script:Stage),'Launcher result: stopped (1)',('Last captured child exit: '+$(if ($null -eq $script:NativeExit) {'not available'} else {[string]$script:NativeExit})),('Next: '+$script:Next),'Share only this note with your installer if you choose.')
    $path=Save-SetupStopNote $lines
    if ($path) { Write-Host ('Installer note: '+$path); Open-HelpNote $path }
    else { Write-Host 'Installer note: SEND-TO-INSTALLER.txt could not be saved.' }
}
if ($FunctionsOnly) { return }
try {
    if (-not $env:BRAIN_SETUP_SESSION) { $Host.UI.RawUI.WindowTitle='Financial Brain Setup' }
    Invoke-Setup
    exit 0
} catch {
    if ($_.Exception.Message -ne 'NUMBER_ONE_STOPPED') { Write-StopNote }
    if (-not $env:BRAIN_SETUP_SESSION) { $null=Read-Host 'Press Enter when your installer has read this window' }
    exit 1
}
