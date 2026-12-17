# Service-owned Windows update process. The Claude terminal is only a reader.
function Get-BrainUpdatePackageIdentity([switch]$IncludeName) {
  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('BrainUpdateContext'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $type = $assembly.DefineDynamicModule('Native').DefineType('BrainUpdateContext', 'Public')
  $method = $type.DefinePInvokeMethod('GetCurrentPackageFullName', 'kernel32.dll', 'Public, Static, PinvokeImpl',
    [Reflection.CallingConventions]::Standard, [int], [type[]]@([uint32].MakeByRefType(), [Text.StringBuilder]),
    [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
  $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
  $native = $type.CreateType()
  [uint32]$length = 0
  $status = $native::GetCurrentPackageFullName([ref]$length, $null)
  $name = $null
  if ($IncludeName -and $status -eq 122 -and $length -gt 0) {
    $buffer = [Text.StringBuilder]::new([int]$length)
    if ($native::GetCurrentPackageFullName([ref]$length, $buffer) -eq 0) { $name = $buffer.ToString() }
  }
  return @{ Status = $status; Packaged = ($status -eq 122 -and $length -gt 0); Name = $name }
}

function Get-BrainUpdateClaudeSession {
  $identity = Get-BrainUpdatePackageIdentity -IncludeName
  $hasMarker = $env:CLAUDECODE -ceq '1' -or ![string]::IsNullOrWhiteSpace($env:CLAUDE_CODE_ENTRYPOINT)
  if (!$hasMarker -and $identity.Name -cnotlike 'Claude_*_pzs8sxrjxfjjc') {
    throw 'Start this probe inside the signed-in Claude Desktop Code session.'
  }
  if ($identity.Status -eq 15700) { return 'unpackaged' }
  if ($identity.Packaged) { return 'packaged' }
  return 'unknown'
}

function Get-BrainUpdateTaskFolder {
  $scheduler = New-Object -ComObject 'Schedule.Service'
  $scheduler.Connect()
  $scheduler.GetFolder('\')
}

function Get-BrainUpdateCommand([string]$Request, [string]$Route) {
  $powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
  $script = Join-Path $PSScriptRoot 'windows-public-update-worker.ps1'
  [pscustomobject]@{
    File = $powershell
    Arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -Request `"$Request`" -Route $Route"
  }
}

function Remove-BrainUpdateTask($Folder, [string]$Name, $Command) {
  try {
    $task = $Folder.GetTask($Name)
    $actions = $task.Definition.Actions
    if ($actions.Count -eq 1 -and $actions.Item(1).Path -ieq $Command.File -and
        $actions.Item(1).Arguments -ceq $Command.Arguments) {
      $Folder.DeleteTask($Name, 0)
    }
  } catch { }
}

function Start-BrainUpdateScheduled([string]$Request, [string]$Name, [string]$Sid) {
  $folder = Get-BrainUpdateTaskFolder
  $command = Get-BrainUpdateCommand $Request Scheduler
  $now = [DateTime]::Now
  $xml = @"
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><TimeTrigger><StartBoundary>$($now.AddDays(-1).ToString('s'))</StartBoundary><EndBoundary>$($now.AddDays(1).ToString('s'))</EndBoundary></TimeTrigger></Triggers>
  <Principals><Principal id="Owner"><UserId>$Sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter><ExecutionTimeLimit>PT8H</ExecutionTimeLimit><Priority>5</Priority></Settings>
  <Actions Context="Owner"><Exec><Command>$([Security.SecurityElement]::Escape($command.File))</Command><Arguments>$([Security.SecurityElement]::Escape($command.Arguments))</Arguments></Exec></Actions>
</Task>
"@
  # Create only. A collision cannot authorize changing or deleting someone else's task.
  $task = $folder.RegisterTask($Name, $xml, 2, $null, $null, 3, $null)
  try {
    $instance = $task.Run($null)
    if (!$instance) { throw 'Task Scheduler did not start an instance.' }
  } catch {
    Remove-BrainUpdateTask $folder $Name $command
    throw
  }
}

function Start-BrainUpdateWmi([string]$Request) {
  $command = Get-BrainUpdateCommand $Request WMI
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = "`"$($command.File)`" $($command.Arguments)"
    CurrentDirectory = [IO.Path]::GetDirectoryName($Request)
    ProcessStartupInformation = $startup
  }
  if ($result.ReturnValue -ne 0 -or !$result.ProcessId) { throw 'WMI did not create the detached worker.' }
}

function Open-BrainUpdateLock([string]$File) {
  try {
    [IO.File]::Open($File, 'OpenOrCreate', 'ReadWrite', 'None')
  } catch [IO.IOException] {
    if ($_.Exception.HResult -notin @(-2147024864, -2147024863)) { throw }
    $null
  }
}

function Write-BrainUpdateReceipt([string]$File, $Data) {
  $pending = "$File.$PID.tmp"
  [IO.File]::WriteAllText($pending, ($Data | ConvertTo-Json -Depth 5 -Compress))
  [IO.File]::Move($pending, $File)
}

function Claim-BrainUpdateStart([string]$File) {
  try { [IO.File]::Open($File, 'CreateNew', 'Write', 'None').Dispose() }
  catch [IO.IOException] {
    if (![IO.File]::Exists($File)) { throw }
    return $false
  }
  return $true
}

function Wait-BrainUpdateStart([string]$Run, [string]$Route, [int]$Seconds, [string]$Claim, $Clock, [string]$Rejected) {
  $deadline = $Clock.Elapsed.TotalSeconds + $Seconds
  while ($true) {
    if ([IO.File]::Exists((Join-Path $Run 'started.json')) -or
        [IO.File]::Exists((Join-Path $Run 'result.json'))) { return 'started' }
    if ($Rejected -and [IO.File]::Exists($Rejected)) { return 'rejected' }
    if ($Route -and [IO.File]::Exists((Join-Path $Run "$Route.packaged"))) { return 'packaged' }
    if ($Claim -and $Clock.Elapsed.TotalSeconds -ge $deadline) {
      # Close an unused request atomically. If the worker won the claim it
      # may still be acquiring worker.lock, so wait for its actual receipt.
      if (Claim-BrainUpdateStart $Claim) { return 'never_started' }
      $Claim = $null
    }
    if ($Clock.Elapsed.TotalHours -ge 8) { return 'timeout' }
    Start-Sleep -Milliseconds 150
  }
}

function Start-BrainUpdateRun([string]$Helper, [string]$Request, [string]$Root, [string]$Id) {
  $worker = Join-Path $PSScriptRoot 'windows-public-update-worker.ps1'
  $pinned = foreach ($file in @($Helper, $Request, $worker, $PSCommandPath)) {
    "  '$($file.Replace("'", "''"))' = '$((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash)'"
  }
  $runner = @"
`$ErrorActionPreference = 'Stop'
`$pins = @{
$($pinned -join "`n")
}
`$handles = @()
try {
  foreach (`$file in `$pins.Keys) {
    `$handle = [IO.File]::OpenRead(`$file)
    `$handles += `$handle
    if ((Get-FileHash -InputStream `$handle -Algorithm SHA256).Hash -cne `$pins[`$file]) { throw 'Hash mismatch' }
  }
  & '$($worker.Replace("'", "''"))' -Request '$($Request.Replace("'", "''"))' -Route Run
} catch {
  [IO.File]::WriteAllText("`$PSCommandPath.bad", '')
} finally {
  foreach (`$handle in `$handles) { `$handle.Dispose() }
}
"@
  $name = $Id.Substring(0, 12) + '.ps1'
  $path = Join-Path $Root $name
  $bytes = [Text.UTF8Encoding]::new($true).GetPreamble() + [Text.Encoding]::UTF8.GetBytes($runner)
  $content = [IO.MemoryStream]::new([byte[]]$bytes)
  try { $hash = (Get-FileHash -InputStream $content -Algorithm SHA256).Hash }
  finally { $content.Dispose() }
  $stream = [IO.File]::Open($path, 'CreateNew', 'ReadWrite', 'Read')
  try {
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Position = 0
    if ((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -cne $hash) { throw 'Runner hash mismatch' }
  } finally { $stream.Dispose() }

  # Explorer's Run box receives a short command with an independent digest.
  # OpenRead keeps the verified script locked against changes until PowerShell exits.
  $command = 'powershell.exe -nop -w hidden -ep bypass -c "$p=$env:USERPROFILE+''\.brain\update\{0}'';$f=[IO.File]::OpenRead($p);if((Get-FileHash -InputS $f).Hash -eq ''{1}''){{&$p}}else{{ni ($p+''.bad'')}}"' -f $name, $hash
  Set-Clipboard -Value $command
  if ((Get-Clipboard -Raw) -cne $command) { throw 'Clipboard readback mismatch' }
  return "$path.bad"
}

function Read-BrainUpdateLog([string]$Path, [ref]$Position, [IO.TextWriter]$Writer, [switch]$Final) {
  if (![IO.File]::Exists($Path)) { return }
  $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
  try {
    $stream.Position = $Position.Value
    $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
    $chunk = $reader.ReadToEnd()
    # The writer is live. Leave the last partial UTF-8 line for the next poll.
    $length = if ($Final) { $chunk.Length } else { $chunk.LastIndexOf("`n") + 1 }
    if ($length) {
      $flushed = $chunk.Substring(0, $length)
      $Writer.Write($flushed)
      $Position.Value += [Text.Encoding]::UTF8.GetByteCount($flushed)
    }
  } finally { $stream.Dispose() }
}

function Invoke-BrainUpdateHandoff([string]$Helper, [hashtable]$Release, [string]$ClaudeDirectory,
    [scriptblock]$Schedule = ${function:Start-BrainUpdateScheduled}, [scriptblock]$Wmi = ${function:Start-BrainUpdateWmi},
    $Clock = [Diagnostics.Stopwatch]::StartNew()) {
  $root = Join-Path $env:USERPROFILE '.brain\update'
  if (![IO.Path]::IsPathRooted($root) -or $root -match '([\\/]|^)Packages([\\/]|$)') { return 1 }
  [void][IO.Directory]::CreateDirectory($root)
  for ($directory = [IO.DirectoryInfo]::new($root); $directory; $directory = $directory.Parent) {
    if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { return 1 }
  }
  $launch = Open-BrainUpdateLock (Join-Path $root 'launch.lock')
  if (!$launch) { [Console]::Error.WriteLine('PUBLIC_NPM_REFUSED update_busy'); return 1 }
  try {
    $workerLock = Join-Path $root 'worker.lock'
    $available = Open-BrainUpdateLock $workerLock
    if (!$available) { [Console]::Error.WriteLine('PUBLIC_NPM_REFUSED update_busy'); return 1 }
    $available.Dispose()
    $id = [Guid]::NewGuid().ToString('N')
    $run = Join-Path $root $id
    [void][IO.Directory]::CreateDirectory($run)
    $request = Join-Path $run 'request.json'
    $task = "FinancialBrain-Update-$id"
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $environment = @{}
    foreach ($name in @('USERPROFILE','HOME','APPDATA','LOCALAPPDATA','TEMP','TMP','Path',
        'BRAIN_NO_WRANGLER_LOGIN','NPM_CONFIG_OFFLINE','NPM_CONFIG_CACHE')) {
      $value = [Environment]::GetEnvironmentVariable($name)
      if ($null -ne $value) { $environment[$name] = $value }
    }
    $environment['CLAUDE_CONFIG_DIR'] = $ClaudeDirectory
    Write-BrainUpdateReceipt $request @{
      sid = $sid; session = [Diagnostics.Process]::GetCurrentProcess().SessionId
      helper = $Helper; release = $Release; environment = $environment
    }
    [Console]::WriteLine("Windows update status: %USERPROFILE%\.brain\update\$id")
    $finished = Join-Path $run 'result.json'
    $claim = Join-Path $run 'claimed'
    $state = 'refused'
    foreach ($route in @('Scheduler', 'WMI')) {
      $dispatch = if ($route -eq 'Scheduler') { $Schedule } else { $Wmi }
      try { & $dispatch $request $task $sid }
      catch {
        if ([IO.File]::Exists($claim)) { $state = Wait-BrainUpdateStart $run -Clock $Clock; break }
        $state = 'refused'
        continue
      }
      $state = Wait-BrainUpdateStart $run $route 120 $claim $Clock
      if ($state -ne 'packaged') { break }
    }
    if ($state -in @('refused', 'packaged')) {
      # Reserve this request against a late automatic launch before offering Run.
      if (Claim-BrainUpdateStart $claim) {
        $runEntered = Join-Path $run 'run-entered'
        try { $rejected = Start-BrainUpdateRun $Helper $request $root $id }
        catch {
          [void](Claim-BrainUpdateStart $runEntered)
          [Console]::Error.WriteLine('PUBLIC_NPM_REFUSED detached_run_prepare_failed')
          return 1
        }
        [Console]::WriteLine('WINDOWS_UPDATE_RUN_REQUIRED')
        [Console]::WriteLine("One thing I need from you: hold the Windows key and press R, press Ctrl+V, then press Enter. I'll take it from there.")
        $state = Wait-BrainUpdateStart $run '' 1200 $runEntered $Clock $rejected
        if ($state -eq 'rejected') {
          [void](Claim-BrainUpdateStart $runEntered)
          [Console]::Error.WriteLine('PUBLIC_NPM_REFUSED detached_run_unverified')
          return 1
        }
      } else {
        $state = Wait-BrainUpdateStart $run -Clock $Clock
      }
    }
    if ($state -ne 'started') {
      $code = if ($state -eq 'never_started') { 'detached_worker_never_started' } else { 'detached_worker_timeout' }
      [Console]::Error.WriteLine("PUBLIC_NPM_REFUSED $code")
      return 1
    }
  } finally { $launch.Dispose() }

  $outPosition = $errPosition = [long]0
  while (![IO.File]::Exists($finished)) {
    # Share the scheduled task's PT8H budget across startup and completion.
    if ($Clock.Elapsed.TotalHours -ge 8) {
      [Console]::Error.WriteLine('PUBLIC_NPM_REFUSED detached_worker_timeout')
      return 1
    }
    Read-BrainUpdateLog (Join-Path $run 'stdout.txt') ([ref]$outPosition) ([Console]::Out)
    Read-BrainUpdateLog (Join-Path $run 'stderr.txt') ([ref]$errPosition) ([Console]::Error)
    $available = Open-BrainUpdateLock $workerLock
    if ($available) {
      $available.Dispose()
      if (![IO.File]::Exists($finished)) {
        [Console]::Error.WriteLine('PUBLIC_NPM_REFUSED detached_worker_interrupted')
        return 1
      }
    }
    Start-Sleep -Milliseconds 250
  }
  Read-BrainUpdateLog (Join-Path $run 'stdout.txt') ([ref]$outPosition) ([Console]::Out) -Final
  Read-BrainUpdateLog (Join-Path $run 'stderr.txt') ([ref]$errPosition) ([Console]::Error) -Final
  return [int]([IO.File]::ReadAllText($finished) | ConvertFrom-Json).exit_code
}
