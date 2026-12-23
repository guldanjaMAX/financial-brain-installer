// Windows Script Host (GUI subsystem). Run waits and propagates the exit
// status. A console executable as the task action flashes Windows Terminal
// before PowerShell can hide itself. Headless conhost loses the exit status.
var shell = new ActiveXObject("WScript.Shell");
var args = WScript.Arguments(0).replace(/~[~q]/g, function (s) { return s === "~~" ? "~" : '"'; });
// Run expands environment references even in quoted paths. Expand once
// from a variable so percent signs in the generated command stay literal.
shell.Environment("PROCESS")("BRAIN_DAILY_ARGS") = args;
WScript.Quit(shell.Run('"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" %BRAIN_DAILY_ARGS%', 0, true));
