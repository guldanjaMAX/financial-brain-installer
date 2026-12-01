# Windows PowerShell 5.1 helpers. Dot-sourcing defines functions, never launches Setup.
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RehearsalDesktop {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
}
'@
$null = [RehearsalDesktop]::SetProcessDPIAware()
$script:OffsetMs = 0
Add-Type -Path (Join-Path $PSScriptRoot 'hosted-native.cs')

function Set-RehearsalEnvironment([string]$ScratchHome) {
    $allow = @('PATH','PATHEXT','SystemRoot','WINDIR','COMSPEC','TEMP','TMP','SystemDrive','USERPROFILE','USERNAME','USERDOMAIN','COMPUTERNAME',
        'APPDATA','LOCALAPPDATA','PROGRAMDATA','ProgramFiles','ProgramFiles(x86)','ProgramW6432','PROCESSOR_ARCHITECTURE',
        'NUMBER_OF_PROCESSORS','OS','HOMEDRIVE','HOMEPATH','PUBLIC','ALLUSERSPROFILE','PSModulePath')
    foreach ($entry in @(Get-ChildItem Env:)) {
        if ($entry.Name -notin $allow) { Remove-Item -LiteralPath ('Env:' + $entry.Name) }
    }
    $env:HOME = $ScratchHome
    $env:BRAIN_NO_WRANGLER_LOGIN = '1'
    $null = New-Item -ItemType Directory -Path $ScratchHome -Force
}

function Write-RehearsalJson([string]$Path, $Value) {
    $temporary = $Path + '.new'
    [IO.File]::WriteAllText($temporary, (ConvertTo-Json -InputObject $Value -Depth 14 -Compress), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $Path -Force
}
function Add-RehearsalEvent($Value) {
    if (-not $Value.Contains('atMs')) { $Value.atMs = $script:OffsetMs + $script:Clock.ElapsedMilliseconds }
    [IO.File]::AppendAllText((Join-Path $script:Output 'events.ndjson'),
        ((ConvertTo-Json -InputObject $Value -Depth 14 -Compress) + "`n"), [Text.UTF8Encoding]::new($false))
}
function Invoke-RehearsalPolicy([string]$Command, [string]$InputPath, [string]$StatePath = '') {
    $arguments = @((Join-Path $PSScriptRoot 'policy.mjs'), $Command, $InputPath)
    if ($StatePath) { $arguments += $StatePath }
    $result = & $script:Node @arguments
    if ($LASTEXITCODE -ne 0) { throw 'E2E_POLICY_FAILED' }
    return ($result | ConvertFrom-Json)
}
function Test-NormalDesktop([string]$ExpectedSid, [int]$ExpectedSession) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $process = [Diagnostics.Process]::GetCurrentProcess()
    $administrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $integrity = [HostedDesktop]::Integrity($process.Handle)
    if ($administrator -or $integrity -ne 8192) { throw 'E2E_MEDIUM_INTEGRITY_USER_REQUIRED' }
    if ($identity.User.Value -cne $ExpectedSid) { throw 'E2E_STANDARD_USER_SID_MISMATCH' }
    if ($process.SessionId -eq 0 -or $process.SessionId -ne $ExpectedSession) { throw 'E2E_STANDARD_USER_SESSION_MISMATCH' }
    $station = [HostedDesktop]::Station(); $threadDesktop = [HostedDesktop]::Desktop()
    $input = [HostedDesktop]::OpenInputDesktop(0, $false, 1)
    if ($input -eq [IntPtr]::Zero) { throw 'E2E_INPUT_DESKTOP_UNAVAILABLE' }
    try { $inputName = [HostedDesktop]::ObjectName($input) } finally { $null = [HostedDesktop]::CloseDesktop($input) }
    if ($station -ine 'WinSta0' -or $threadDesktop -ine 'Default' -or $inputName -ine $threadDesktop) { throw 'E2E_INTERACTIVE_DEFAULT_DESKTOP_REQUIRED' }
    return [ordered]@{ sid = $identity.User.Value; expectedSid = $ExpectedSid; integrityRid = $integrity;
        administrator = $administrator; session = $process.SessionId; expectedSession = $ExpectedSession;
        station = $station; desktop = $threadDesktop; inputDesktop = $inputName }
}
function Get-SetupWindow {
    $script:Setup.Refresh()
    if ($script:Setup.HasExited) { throw 'E2E_SETUP_EXITED' }
    $handle = $script:Setup.MainWindowHandle
    if ($handle -eq [IntPtr]::Zero) { return $null }
    return [Windows.Automation.AutomationElement]::FromHandle($handle)
}
function Read-SetupSnapshot {
    $window = Get-SetupWindow
    $script:Elements = New-Object 'System.Collections.Generic.List[object]'
    $rows = New-Object 'System.Collections.Generic.List[object]'
    if ($null -ne $window) {
        $all = $window.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
        if ($all.Count -gt 3000) { throw 'E2E_ACCESSIBILITY_TREE_LIMIT' }
        foreach ($element in $all) {
            try {
                $current = $element.Current
                $type = $current.ControlType.ProgrammaticName.Replace('ControlType.', '')
                $value = $null; $selected = $false; $pattern = $null
                if ($type -eq 'Edit' -and $element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                    $value = $pattern.Current.Value
                }
                $pattern = $null
                if ($type -eq 'RadioButton' -and $element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
                    $selected = $pattern.Current.IsSelected
                }
                $rows.Add([ordered]@{ id = $current.AutomationId; name = $current.Name; type = $type;
                    enabled = $current.IsEnabled; offscreen = $current.IsOffscreen; value = $value; selected = $selected })
                $script:Elements.Add($element)
            } catch [Windows.Automation.ElementNotAvailableException] { }
        }
    }
    return [ordered]@{ elements = @($rows.ToArray()) }
}
function Set-RehearsalForeground([IntPtr]$handle) {
    $null = [RehearsalDesktop]::ShowWindow($handle, 9)
    $thread = [RehearsalDesktop]::GetCurrentThreadId()
    $foregroundThread = [RehearsalDesktop]::GetWindowThreadProcessId([RehearsalDesktop]::GetForegroundWindow(), [IntPtr]::Zero)
    $attached = $false
    try {
        if ($foregroundThread -ne 0 -and $foregroundThread -ne $thread) {
            $attached = [RehearsalDesktop]::AttachThreadInput($thread, $foregroundThread, $true)
        }
        $null = [RehearsalDesktop]::BringWindowToTop($handle)
        $null = [RehearsalDesktop]::SetForegroundWindow($handle)
    } finally {
        if ($attached) { $null = [RehearsalDesktop]::AttachThreadInput($thread, $foregroundThread, $false) }
    }
    Start-Sleep -Milliseconds 180
    if ([RehearsalDesktop]::GetForegroundWindow() -ne $handle) { throw 'E2E_SETUP_CANNOT_FOREGROUND' }
}
function Set-SetupForeground {
    if ($null -eq (Get-SetupWindow)) { throw 'E2E_SETUP_WINDOW_NOT_FOUND' }
    Set-RehearsalForeground $script:Setup.MainWindowHandle
}
function Save-Rectangle([Drawing.Rectangle]$Rectangle, [string]$Path) {
    if ($Rectangle.Width -lt 30 -or $Rectangle.Height -lt 30) { throw 'E2E_CAPTURE_RECTANGLE_INVALID' }
    $bitmap = [Drawing.Bitmap]::new($Rectangle.Width, $Rectangle.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($Rectangle.Location, [Drawing.Point]::Empty, $Rectangle.Size)
        $colors = New-Object 'System.Collections.Generic.HashSet[int]'
        for ($x = 0; $x -lt $bitmap.Width; $x += [Math]::Max(1, [int]($bitmap.Width / 40))) {
            for ($y = 0; $y -lt $bitmap.Height; $y += [Math]::Max(1, [int]($bitmap.Height / 40))) {
                $null = $colors.Add($bitmap.GetPixel($x, $y).ToArgb())
            }
        }
        if ($colors.Count -lt 4) { throw 'E2E_SCREEN_CAPTURE_IS_BLANK_OR_UNIFORM' }
        $bitmap.Save($Path, [Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
}
function Save-DesktopCapture([string]$Label) {
    $script:CaptureNo++
    $name = '{0:D3}-{1}-desktop.png' -f $script:CaptureNo, $Label
    Save-Rectangle ([Windows.Forms.SystemInformation]::VirtualScreen) (Join-Path $script:Output ('screenshots/' + $name))
    Add-RehearsalEvent ([ordered]@{ type = 'desktop-capture'; file = ('screenshots/' + $name) })
}
function Save-SetupCapture([string]$Title, [string]$EventType = 'capture') {
    Set-SetupForeground
    $script:CaptureNo++
    if ($script:CaptureNo -gt 256) { throw 'E2E_CAPTURE_LIMIT' }
    $slug = ($Title.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')
    if ($slug.Length -gt 70) { $slug = $slug.Substring(0, 70) }
    $base = '{0:D3}-{1}' -f $script:CaptureNo, $slug
    $windowFile = 'screenshots/' + $base + '-window.png'
    $pageFile = 'screenshots/' + $base + '-page-visible.png'
    $rect = New-Object RehearsalDesktop+RECT
    if (-not [RehearsalDesktop]::GetWindowRect($script:Setup.MainWindowHandle, [ref]$rect)) { throw 'E2E_WINDOW_BOUNDS_FAILED' }
    $bounds = [Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)
    Save-Rectangle $bounds (Join-Path $script:Output $windowFile)
    $page = [Drawing.Rectangle]::FromLTRB($bounds.Left + 8, $bounds.Top + [Windows.Forms.SystemInformation]::CaptionHeight + 8,
        $bounds.Right - 8, $bounds.Bottom - 8)
    $pageKind = 'native-client-area'
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Document)
    $documents = (Get-SetupWindow).FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    foreach ($document in $documents) {
        if ($document.Current.IsOffscreen) { continue }
        $box = $document.Current.BoundingRectangle
        if ($box.IsEmpty -or $box.Width -lt 100 -or $box.Height -lt 100) { continue }
        $candidate = [Drawing.Rectangle]::FromLTRB([int]$box.Left, [int]$box.Top, [int]$box.Right, [int]$box.Bottom)
        $page = [Drawing.Rectangle]::Intersect($bounds, $candidate)
        $pageKind = 'visible-webview-document'
        break
    }
    Save-Rectangle $page (Join-Path $script:Output $pageFile)
    Add-RehearsalEvent ([ordered]@{ type = $EventType; title = $Title; window = $windowFile; page = $pageFile; pageKind = $pageKind })
}
function Invoke-VisibleControl($Action) {
    $element = $script:Elements[[int]$Action.index]
    if (-not $element.Current.IsEnabled) { throw 'E2E_CONTROL_DISABLED' }
    Reveal-SetupElement $element
    $pattern = $null
    if ($Action.kind -eq 'fill') {
        if (-not $element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { throw 'E2E_FIELD_NOT_WRITABLE' }
        $pattern.SetValue([string]$Action.value)
        return
    }
    if ($Action.kind -eq 'select' -and $element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select(); return
    }
    $pattern = $null
    if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); return }
    # Some WebView2 radio controls expose no SelectionItemPattern. A click uses
    # their actual accessible bounds, after scrolling the control into view.
    $pattern = $null
    if ($element.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pattern)) { $pattern.ScrollIntoView() }
    Set-SetupForeground
    $point = $element.GetClickablePoint()
    $null = [RehearsalDesktop]::SetCursorPos([int]$point.X, [int]$point.Y)
    [RehearsalDesktop]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [RehearsalDesktop]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
}
function Reveal-SetupElement($Element) {
    if (-not $Element.Current.IsOffscreen) { return }
    $pattern = $null
    if ($Element.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.ScrollIntoView()
    } else {
        $parent = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($Element)
        while ($null -ne $parent) {
            $pattern = $null
            if ($parent.TryGetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern, [ref]$pattern) -and $pattern.Current.VerticallyScrollable) { break }
            $parent = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($parent)
        }
        if ($null -eq $parent) { throw 'E2E_CONTROL_CANNOT_SCROLL_INTO_VIEW' }
        for ($i = 0; $i -lt 25 -and $Element.Current.IsOffscreen; $i++) {
            $direction = [Windows.Automation.ScrollAmount]::SmallIncrement
            $box = $Element.Current.BoundingRectangle
            if (-not $box.IsEmpty -and $box.Top -lt $parent.Current.BoundingRectangle.Top) { $direction = [Windows.Automation.ScrollAmount]::SmallDecrement }
            $pattern.Scroll([Windows.Automation.ScrollAmount]::NoAmount, $direction)
            Start-Sleep -Milliseconds 80
        }
    }
    if ($Element.Current.IsOffscreen) { throw 'E2E_CONTROL_REMAINS_OFFSCREEN' }
    Save-SetupCapture ($script:LastTitle + ' - scrolled')
}
function Select-SyntheticFolder([string]$Path) {
    $treeCondition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Tree)
    $parent = (Get-SetupWindow).FindFirst([Windows.Automation.TreeScope]::Descendants, $treeCondition)
    if ($null -eq $parent -or $parent.Current.Name -ne 'Folders') { throw 'E2E_FOLDER_TREE_MISSING' }
    $root = [IO.Path]::GetPathRoot($Path)
    $segments = @($root) + @($Path.Substring($root.Length).Split('\') | Where-Object { $_ })
    foreach ($segment in $segments) {
        $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $segment)
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        do {
            $child = $parent.FindFirst([Windows.Automation.TreeScope]::Children, $condition)
            if ($null -ne $child) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($null -eq $child) { throw 'E2E_SYNTHETIC_FOLDER_NOT_IN_TREE' }
        $parent = $child
        $pattern = $null
        if ($parent.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern) -and
            $pattern.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Collapsed) { $pattern.Expand() }
    }
    $pattern = $parent.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
    $pattern.Select()
    Save-SetupCapture 'Choose one folder - synthetic folder selected'
    $snapshot = Read-SetupSnapshot
    $index = -1
    for ($i = 0; $i -lt $snapshot.elements.Count; $i++) {
        if ($snapshot.elements[$i].type -eq 'Button' -and $snapshot.elements[$i].name -eq 'Use this folder') { $index = $i; break }
    }
    if ($index -lt 0) { throw 'E2E_FOLDER_CONFIRM_MISSING' }
    Invoke-VisibleControl ([pscustomobject]@{ kind = 'click'; index = $index })
}
function Get-OAuthProcessSnapshot {
    # Raw command lines stay in memory: never save OAuth state/query parameters.
    $live = @{}
    foreach ($p in (Get-Process -ErrorAction Stop)) { $live[[int]$p.Id] = $true }
    $processes = New-Object 'System.Collections.Generic.List[object]'
    foreach ($p in (Get-CimInstance Win32_Process -ErrorAction Stop)) {
        if (-not $live.ContainsKey([int]$p.ProcessId) -or $p.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { continue }
        if ($p.Name -notmatch '^(msedge|chrome|firefox|brave|opera|msedgewebview2|node|wrangler|cmd|powershell|pwsh)\.exe$') { continue }
        $oauthUrl = $null
        $match = [regex]::Match([string]$p.CommandLine, '(?:^|[\s"''])(https://dash\.cloudflare\.com/[^\s"''<>]+)')
        if ($match.Success) {
            $uri = $null
            if ([Uri]::TryCreate($match.Groups[1].Value, [UriKind]::Absolute, [ref]$uri) -and $uri.Host -ceq 'dash.cloudflare.com' -and
                $uri.Scheme -ceq 'https' -and $uri.AbsolutePath -cmatch '^/oauth(?:2)?(?:/|$)') {
                $oauthUrl = $uri.GetLeftPart([UriPartial]::Path)
            }
        }
        $processes.Add([ordered]@{ pid = [int]$p.ProcessId; parentPid = [int]$p.ParentProcessId; name = $p.Name;
            created = $p.CreationDate.ToUniversalTime().ToString('o'); oauthUrl = $oauthUrl;
            wranglerCandidate = ($p.Name -ieq 'wrangler.exe' -or [string]$p.CommandLine -match '(?i)[\\/](?:wrangler[\\/]|wrangler\.[mc]?js\b)');
            commandLineReadable = ($null -ne $p.CommandLine); commandLineSource = 'Win32_Process.CommandLine' })
    }
    $listeners = New-Object 'System.Collections.Generic.List[object]'
    # Get-NetTCPConnection emits ObjectNotFound when the entire machine has no
    # LISTEN sockets. Other errors must not silently turn into an empty probe.
    $connections = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object { $_.State -eq 'Listen' })
    foreach ($c in $connections) {
        if ($c.LocalAddress -notin @('127.0.0.1', '::1', '0.0.0.0', '::')) { continue }
        $listeners.Add([ordered]@{ pid = [int]$c.OwningProcess; address = $c.LocalAddress; port = [int]$c.LocalPort })
    }
    return [ordered]@{ processes = @($processes.ToArray()); listeners = @($listeners.ToArray()) }
}
function New-ContactSheet {
    $files = @(Get-ChildItem -LiteralPath (Join-Path $script:Output 'screenshots') -Filter '*.png' | Where-Object { $_.Name -like '*-window.png' -or $_.Name -like 'calibration-*-button.png' } | Sort-Object Name)
    if ($files.Count -eq 0) { return }
    $width = 420; $height = 340; $columns = 3
    $sheet = [Drawing.Bitmap]::new(($width * $columns), ($height * [int][Math]::Ceiling($files.Count / [double]$columns)))
    $graphics = [Drawing.Graphics]::FromImage($sheet)
    $font = [Drawing.Font]::new('Segoe UI', [single]11)
    try {
        $graphics.Clear([Drawing.Color]::White)
        for ($i = 0; $i -lt $files.Count; $i++) {
            $x = ($i % $columns) * $width; $y = [int][Math]::Floor($i / [double]$columns) * $height
            $image = [Drawing.Image]::FromFile($files[$i].FullName)
            try {
                $scale = [Math]::Min(400 / [double]$image.Width, 280 / [double]$image.Height)
                $target = [Drawing.Rectangle]::new($x + 10, $y + 50, [int]($image.Width * $scale), [int]($image.Height * $scale))
                $graphics.DrawImage($image, $target)
            } finally { $image.Dispose() }
            $label = $files[$i].BaseName -replace '-window$', '' -replace '-', ' '
            $graphics.DrawString($label, $font, [Drawing.Brushes]::Black, [Drawing.RectangleF]::new($x + 10, $y + 5, 400, 45))
        }
        $sheet.Save((Join-Path $script:Output 'contact-sheet.png'), [Drawing.Imaging.ImageFormat]::Png)
    } finally { $font.Dispose(); $graphics.Dispose(); $sheet.Dispose() }
}

function Copy-SetupLogs([DateTime]$started) {
    # Exact paths from SetupHelp.cs: preview launch logs prefer ProgramData,
    # then LocalAppData; the interruption note is a metadata-only local record.
    # Never collect browser profiles, kit caches, manifests or credential stores.
    $logs = Join-Path $script:Output 'logs'
    $null = New-Item -ItemType Directory -Path $logs -Force
    $locations = @(
        @{ label = 'local'; path = (Join-Path $env:LOCALAPPDATA ('FinancialBrainSetup/test-logs/' + $env:USERNAME)) },
        @{ label = 'common'; path = (Join-Path $env:PROGRAMDATA ('FinancialBrain/test-logs/' + $env:USERNAME)) }
    )
    $inventory = New-Object 'System.Collections.Generic.List[object]'
    foreach ($location in $locations) {
        $found = @()
        if (Test-Path -LiteralPath $location.path) {
            $found = @(Get-ChildItem -LiteralPath $location.path -Filter 'launcher-*.log' -File |
                Where-Object { $_.LastWriteTimeUtc -ge $started -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
        }
        foreach ($file in $found) { Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $logs ($location.label + '-' + $file.Name)) }
        $inventory.Add([ordered]@{ source = ($location.label + '-preview-launcher-logs'); copied = $found.Count })
    }
    $note = Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup/interrupted-setup-v1.txt'
    if ((Test-Path -LiteralPath $note) -and (Get-Item -LiteralPath $note).LastWriteTimeUtc -ge $started) {
        Copy-Item -LiteralPath $note -Destination (Join-Path $logs 'interrupted-setup-v1.txt')
    }
    Write-RehearsalJson (Join-Path $logs 'inventory.json') ([ordered]@{ entries = @($inventory.ToArray());
        note = 'Launcher file logs exist only in preview builds. No raw CLI transcript or browser profile is uploaded.' })
}

function Add-RehearsalFailure($Record, [string]$Fallback) {
    $event = [ordered]@{ type = 'failure'; code = $Fallback; exceptionType = $Record.Exception.GetType().FullName }
    $errorObject = $Record.Exception
    while ($null -ne $errorObject) {
        if ($errorObject.Message -cmatch '^E2E_[A-Z0-9_]+$') { $event.code = $errorObject.Message }
        if ($errorObject -is [ComponentModel.Win32Exception]) {
            $event.nativeErrorCode = $errorObject.NativeErrorCode
            # Keep only our static stage marker; never emit arbitrary exception text.
            if ($errorObject.Message -cmatch 'E2E_NATIVE_[A-Z_]+') { $event.nativeStage = $Matches[0] }
        }
        $errorObject = $errorObject.InnerException
    }
    Add-RehearsalEvent $event
}
