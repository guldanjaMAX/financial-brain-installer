param([string]$Script = (Join-Path $PSScriptRoot '..\scripts\invoke-public-npm-install.ps1'))
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Script).Path, [ref]$null, [ref]$null)
$func = $ast.Find({param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'Resolve-ClaudeCodeConfigDirectory'}, $true)
. ([ScriptBlock]::Create($func.Extent.Text))
function Refuse-PublicNpmContract([string]$Code) { throw $Code }
function Get-PhysicalFilePath($Stream) {
  if ($foreign) { return '\\?\C:\unrelated\.claude.json' }
  if ($Stream.Name.StartsWith('\\?\')) { return $Stream.Name }
  return '\\?\' + $Stream.Name
}
$old = $env:CLAUDE_CONFIG_DIR
$claudeFamily = 'Application_test'
$base = Join-Path ([IO.Path]::GetTempPath()) ('claude-' + [Guid]::NewGuid().ToString('N'))
$dir = Join-Path $base ('p' * [Math]::Max(1, 248 - $base.Length))
$file = '\\?\' + $dir + '\.claude.json'
try {
  [void][IO.Directory]::CreateDirectory('\\?\' + $dir)
  [IO.File]::WriteAllText($file, '{}')
  $env:CLAUDE_CONFIG_DIR = $dir
  $foreign = $false
  if ((Resolve-ClaudeCodeConfigDirectory) -cne $dir) { throw 'The long config directory changed.' }
  $foreign = $true
  try {
    $null = Resolve-ClaudeCodeConfigDirectory
    throw 'A redirected file was accepted.'
  } catch {
    if ($_.Exception.Message -ne 'claude_config_unverified') { throw }
  }
} finally {
  $env:CLAUDE_CONFIG_DIR = $old
  [IO.File]::Delete($file)
  [IO.Directory]::Delete('\\?\' + $dir)
  [IO.Directory]::Delete($base)
}
