[CmdletBinding()]
param([Parameter(Mandatory)][string]$ConfigPath, [string]$ServerName = '')

$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -CommandType Application
$path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ConfigPath)

# Keep the JSON in Node. Windows PowerShell 5.1 folds property name case.
& $node.Path -e @'
const { readFileSync } = require('node:fs');
const [path, name] = process.argv.slice(1);
try {
  const config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(config) || (config.projects !== undefined && !isObject(config.projects)) ||
      (config.mcpServers !== undefined && !isObject(config.mcpServers))) throw new Error();
  const projects = Object.keys(config.projects ?? {});
  const caseVariants = new Set(projects.map(key => key.toLowerCase())).size < projects.length;
  console.log('Claude config read: PASS');
  console.log('Case-only project paths: ' + (caseVariants ? 'present' : 'none'));
  if (name) {
    const present = Object.hasOwn(config.mcpServers ?? {}, name);
    console.log('Requested user MCP entry: ' + (present ? 'present' : 'missing'));
    if (!present) process.exitCode = 1;
  }
} catch {
  console.error('Claude config read: FAILED');
  process.exitCode = 1;
}
'@ -- $path $ServerName
exit $LASTEXITCODE
