param([string]$XmlPath)
$ErrorActionPreference = 'Stop'
$private = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
if (![IO.Path]::GetFullPath($XmlPath).StartsWith($private, [StringComparison]::OrdinalIgnoreCase)) { throw 'Bad task path' }
$task = [xml][IO.File]::ReadAllText($XmlPath)
$action = $task.Task.Actions.Exec
$hostPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
if ($action.Command -ne $hostPath -or !$action.Arguments.Contains('record.mjs')) { throw 'Bad action' }
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = $hostPath
$info.Arguments = $action.Arguments
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$child = [Diagnostics.Process]::Start($info)
$child.WaitForExit()
if ($child.ExitCode -ne 0) { throw 'The test action failed' }
[Console]::Write($PSVersionTable.PSVersion.ToString(2))
