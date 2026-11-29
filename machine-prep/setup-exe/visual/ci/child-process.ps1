# Start on an owned .NET Process: its handle survives exit before WaitForExit.
# Start-Process -PassThru can lose ExitCode on Windows PowerShell 5.1.
function Invoke-CiChild([string]$FilePath,[string]$Arguments,[int]$Timeout,[string]$Stdout='', [string]$Stderr=''){
 if($Timeout -le 0){throw 'CI_CHILD_TIMEOUT_INVALID'}
 if([bool]$Stdout -ne [bool]$Stderr){throw 'CI_CHILD_LOG_PAIR_REQUIRED'}
 $process=New-Object Diagnostics.Process
 $process.StartInfo.FileName=$FilePath
 $process.StartInfo.Arguments=$Arguments
 $process.StartInfo.UseShellExecute=$false
 $process.StartInfo.RedirectStandardOutput=[bool]$Stdout
 $process.StartInfo.RedirectStandardError=[bool]$Stderr
 try {
  if(-not $process.Start()){throw 'CI_CHILD_START_FAILED'}
  # Drain both streams asynchronously so neither pipe can block the child.
  if($Stdout){$outTask=$process.StandardOutput.ReadToEndAsync();$errTask=$process.StandardError.ReadToEndAsync()}
  $timedOut=-not $process.WaitForExit($Timeout)
  if($timedOut){$process.Kill()}
  $process.WaitForExit()
  if($Stdout){
   [IO.File]::WriteAllText($Stdout,$outTask.GetAwaiter().GetResult())
   [IO.File]::WriteAllText($Stderr,$errTask.GetAwaiter().GetResult())
  }
  if($timedOut){throw 'CI_OWN_CHILD_TIMEOUT'}
  $code=$process.ExitCode
  if($null -eq $code){throw 'CI_CHILD_EXIT_MISSING'}
  return [int]$code
 } finally {$process.Dispose()}
}
