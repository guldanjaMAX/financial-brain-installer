# Dot-sourced by the privileged controller, only on an ephemeral hosted runner.
function New-RehearsalStandardUser([string[]]$WritablePaths) {
    if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows') { throw 'E2E_DISPOSABLE_GITHUB_WINDOWS_RUNNER_ONLY' }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'E2E_ADMIN_CONTROLLER_REQUIRED'
    }
    if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or [HostedDesktop]::Station() -ine 'WinSta0' -or [HostedDesktop]::Desktop() -ine 'Default') {
        throw 'E2E_EXISTING_INTERACTIVE_SESSION_REQUIRED'
    }
    # Keep state immediately, including on a partial initialization failure.
    $script:StandardUser = [ordered]@{ name = ('e2e' + [Guid]::NewGuid().ToString('N').Substring(0, 12));
        created = $false; password = $null; station = [IntPtr]::Zero; desktop = [IntPtr]::Zero;
        stationDacl = $null; desktopDacl = $null; sid = '' }
    $random = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($random) } finally { $rng.Dispose() }
    $script:StandardUser.password = 'Aa1!' + [Convert]::ToBase64String($random)
    [Array]::Clear($random, 0, $random.Length)
    $secure = ConvertTo-SecureString -String $script:StandardUser.password -AsPlainText -Force
    try { $account = New-LocalUser -Name $script:StandardUser.name -Password $secure -AccountNeverExpires -Description 'Disposable visual rehearsal' }
    finally { $secure.Dispose() }
    $script:StandardUser.created = $true
    $script:StandardUser.sid = $account.SID.Value
    Add-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-545') -Member $account
    $admins = @(Get-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-544'))
    if ($admins.SID.Value -contains $account.SID.Value) { throw 'E2E_STANDARD_USER_IN_ADMINISTRATORS' }
    foreach ($path in $WritablePaths) {
        # Narrow, disposable directories only; never grant the account write access to harness source.
        & icacls.exe $path /grant ('*' + $account.SID.Value + ':(OI)(CI)M') /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'E2E_STANDARD_USER_FILE_ACCESS_FAILED' }
        # Match the normal user's integrity on these disposable writable trees.
        # Do not alter the desktop's mandatory label or any product/security policy.
        & icacls.exe $path /setintegritylevel '(OI)(CI)M' /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'E2E_SCRATCH_MEDIUM_LABEL_FAILED' }
    }
    $script:StandardUser.station = [HostedDesktop]::OpenWindowStationW('WinSta0', $false, 0x60000)
    if ($script:StandardUser.station -eq [IntPtr]::Zero) {
        throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error(), 'E2E_NATIVE_OPEN_STATION_DACL')
    }
    # OpenDesktopW requires READOBJECTS|WRITEOBJECTS alongside READ_CONTROL|WRITE_DAC.
    $script:StandardUser.desktop = [HostedDesktop]::OpenDesktopW('Default', 0, $false, 0x60081)
    if ($script:StandardUser.desktop -eq [IntPtr]::Zero) {
        throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error(), 'E2E_NATIVE_OPEN_DESKTOP_DACL')
    }
    $script:StandardUser.stationDacl = [HostedDesktop]::Grant($script:StandardUser.station, $account.SID.Value, 0x37f)
    $script:StandardUser.desktopDacl = [HostedDesktop]::Grant($script:StandardUser.desktop, $account.SID.Value, 0x1ff)
    # The target profile and logon are created by CreateProcessWithLogonW, no Explorer replacement or reboot.
    Start-Service seclogon
    return $account.SID.Value
}
function Remove-RehearsalStandardUser {
    if ($null -eq $script:StandardUser) { return }
    $failed = $false
    # Stop any leaked Setup/helper/calibration children before revoking desktop access.
    if ($script:StandardUser.created) {
        try {
            $owned = @(Get-Process -IncludeUserName -ErrorAction Stop | Where-Object { $_.UserName -ieq ($env:COMPUTERNAME + '\' + $script:StandardUser.name) })
            foreach ($process in $owned) {
                try {
                    if (-not $process.HasExited) {
                        $process.Kill()
                        if (-not $process.WaitForExit(5000)) { $failed = $true }
                    }
                } catch {
                    if ($null -ne (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) { $failed = $true }
                }
            }
        } catch { $failed = $true }
    }
    foreach ($kind in @('desktop', 'station')) {
        $handle = $script:StandardUser[$kind]
        if ($handle -eq [IntPtr]::Zero) { continue }
        try {
            if ($null -ne $script:StandardUser[$kind + 'Dacl']) { [HostedDesktop]::Restore($handle, $script:StandardUser[$kind + 'Dacl']) }
        } catch { $failed = $true }
        finally {
            if ($kind -eq 'desktop') { $null = [HostedDesktop]::CloseDesktop($handle) }
            else { $null = [HostedDesktop]::CloseWindowStation($handle) }
        }
    }
    $script:StandardUser.password = $null
    if ($script:StandardUser.created) {
        try { Remove-LocalUser -Name $script:StandardUser.name } catch { $failed = $true }
    }
    if ($failed) { throw 'E2E_STANDARD_USER_CLEANUP_FAILED' }
}
