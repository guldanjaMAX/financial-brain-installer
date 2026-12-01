function Test-RehearsalCalibration($DesktopEvidence) {
    $nonce = [Guid]::NewGuid().ToString('N')
    $powershell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    $windowScript = Join-Path $PSScriptRoot 'calibration-window.ps1'
    if ($windowScript.Contains('"')) { throw 'E2E_UNSAFE_ARGUMENT_PATH' }
    $arguments = '-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "' + $windowScript + '" -Nonce ' + $nonce
    $process = Start-Process -FilePath $powershell -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $wait = [Diagnostics.Stopwatch]::StartNew()
    $beforePath = Join-Path $script:Output 'screenshots/calibration-before-button.png'
    $afterPath = Join-Path $script:Output 'screenshots/calibration-after-button.png'
    try {
        $handle = [IntPtr]::Zero
        do {
            $handle = [HostedDesktop]::FindWindowW($null, ('E2E calibration ' + $nonce))
            if ($handle -ne [IntPtr]::Zero) { break }
            if ($process.HasExited) { throw 'E2E_CALIBRATION_WINDOW_EXITED' }
            Start-Sleep -Milliseconds 100
        } while ($wait.Elapsed.TotalSeconds -lt 15)
        if ($handle -eq [IntPtr]::Zero) { throw 'E2E_CALIBRATION_WINDOW_MISSING' }
        if ($process.SessionId -ne $DesktopEvidence.session -or [HostedDesktop]::ProcessSid($process.Handle) -cne $DesktopEvidence.sid -or
            [HostedDesktop]::Integrity($process.Handle) -ne 8192) { throw 'E2E_CALIBRATION_WINDOW_TOKEN_MISMATCH' }
        $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($window.Current.ProcessId -ne $process.Id) { throw 'E2E_CALIBRATION_WINDOW_PID_MISMATCH' }
        $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, 'CalibrationButton')
        $button = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
        if ($null -eq $button -or $button.Current.ControlType -ne [Windows.Automation.ControlType]::Button -or -not $button.Current.IsEnabled -or $button.Current.IsOffscreen) {
            throw 'E2E_CALIBRATION_UIA_BUTTON_MISSING'
        }
        Set-RehearsalForeground $handle
        $beforeName = $button.Current.Name
        if ($beforeName -cne ('Before ' + $nonce)) { throw 'E2E_CALIBRATION_BEFORE_READBACK_FAILED' }
        $box = $button.Current.BoundingRectangle
        $bounds = [Drawing.Rectangle]::FromLTRB([int]$box.Left, [int]$box.Top, [int]$box.Right, [int]$box.Bottom)
        Save-Rectangle $bounds $beforePath
        $beforeColor = Test-CalibrationPixels $beforePath $false
        $beforeMs = $script:Clock.ElapsedMilliseconds
        $pattern = $null
        if (-not $button.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { throw 'E2E_CALIBRATION_INVOKE_UNAVAILABLE' }
        $invokedMs = $script:Clock.ElapsedMilliseconds
        $pattern.Invoke()
        $readbacks = 1
        do {
            # Reacquire UIA element, do not accept a cached name or a local form property.
            $button = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
            $afterName = $button.Current.Name
            $readbacks++
            if ($afterName -ceq ('After ' + $nonce)) { break }
            Start-Sleep -Milliseconds 100
        } while ($wait.Elapsed.TotalSeconds -lt 25)
        if ($afterName -cne ('After ' + $nonce)) { throw 'E2E_CALIBRATION_AFTER_READBACK_FAILED' }
        $afterColor = $false
        do {
            if ([RehearsalDesktop]::GetForegroundWindow() -ne $handle) { throw 'E2E_CALIBRATION_LOST_FOREGROUND' }
            Save-Rectangle $bounds $afterPath
            $afterColor = Test-CalibrationPixels $afterPath $true
            if ($afterColor) { break }
            Start-Sleep -Milliseconds 100
        } while ($wait.Elapsed.TotalSeconds -lt 30)
        $evidence = [ordered]@{}
        foreach ($key in $DesktopEvidence.Keys) { $evidence[$key] = $DesktopEvidence[$key] }
        $evidence.nonce = $nonce; $evidence.beforeName = $beforeName; $evidence.afterName = $afterName
        $evidence.invokeCount = 1; $evidence.readbackCount = $readbacks
        $evidence.beforeMs = $beforeMs; $evidence.invokedMs = $invokedMs; $evidence.afterMs = $script:Clock.ElapsedMilliseconds
        $evidence.beforeHash = (Get-FileHash -LiteralPath $beforePath -Algorithm SHA256).Hash.ToLowerInvariant()
        $evidence.afterHash = (Get-FileHash -LiteralPath $afterPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $evidence.beforeColor = $beforeColor; $evidence.afterColor = $afterColor
        $evidence.driverPid = $PID; $evidence.windowPid = $process.Id
        $evidence.beforeCapture = 'screenshots/calibration-before-button.png'
        $evidence.afterCapture = 'screenshots/calibration-after-button.png'
        $path = Join-Path $script:Output 'calibration.json'
        Write-RehearsalJson $path $evidence
        $result = Invoke-RehearsalPolicy 'calibration' $path
        Add-RehearsalEvent ([ordered]@{ type = 'calibration'; result = $result })
        if ($result.status -cne 'PASS') { throw 'E2E_DESKTOP_CALIBRATION_FAILED' }
    } finally {
        if (-not $process.HasExited) {
            $null = $process.CloseMainWindow()
            if (-not $process.WaitForExit(2000)) { $process.Kill(); $process.WaitForExit() }
        }
        $process.Dispose()
    }
}
function Test-CalibrationPixels([string]$Path, [bool]$Green) {
    $image = [Drawing.Bitmap]::new($Path)
    try {
        $matching = 0; $examined = 0
        # Interior grid: the button fills the capture; black text is a small minority.
        for ($x = 10; $x -lt $image.Width - 10; $x += 13) {
            for ($y = 10; $y -lt $image.Height - 10; $y += 13) {
                $pixel = $image.GetPixel($x, $y); $examined++
                if (($Green -and $pixel.G -gt 180 -and $pixel.R -lt 70 -and $pixel.B -lt 70) -or
                    (-not $Green -and $pixel.R -gt 180 -and $pixel.G -lt 70 -and $pixel.B -lt 70)) { $matching++ }
            }
        }
        return $examined -gt 100 -and ($matching / [double]$examined) -gt 0.70
    } finally { $image.Dispose() }
}
