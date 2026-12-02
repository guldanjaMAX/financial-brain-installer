# Offline production bridge test. Fake tools adapter only; no CLI, network,
# browser, credentials, provider, or real manifest is opened.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'COLD_TOOLS_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output
$env:USERPROFILE=$Output
$env:LOCALAPPDATA=$Output
$env:TEMP=$Output
$env:TMP=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
. (Join-Path $source 'visual-bridge.ps1')
$stub=@'
using System;
using System.Collections.Generic;
public sealed class ColdToolsResult {
    public string Result;
    public string DiagnosticLine;
}
public static class SetupClaudeProcess {
    public static readonly Queue<string> Results = new Queue<string>();
    public static readonly List<int> Timeouts = new List<int>();
    public static void Reset(string[] results) {
        Results.Clear(); Timeouts.Clear();
        foreach (var result in results) Results.Enqueue(result);
    }
    public static ColdToolsResult RunInstallerToolsWithDiagnostic(string node, string brain,
        string manifest, string directory, int timeout, string claude, bool deferred) {
        Timeouts.Add(timeout);
        if (Timeouts.Count > 4 || Results.Count == 0) throw new Exception("UNBOUNDED_RETRY");
        string result = Results.Dequeue();
        return new ColdToolsResult { Result = result, DiagnosticLine =
            result == "failed" ? "Engine stop tools wrangler 1" : "Engine stop tools tools-timeout -" };
    }
}
'@
$null=Add-Type -TypeDefinition $stub
function Import-VisualClaudeProcess { }
function Initialize-VisualWranglerCache { } # This counted fake-tools suite must never fetch real npm packages.
function Find-Claude { throw 'DEFERRED_CLAUDE_DISCOVERY_FORBIDDEN' }
$script:statuses=[Collections.Generic.List[string]]::new()
function Write-VisualClaudeStatus($Operation,$State,$Reason='none') { $script:statuses.Add("$Operation/$State/$Reason") }
$script:logs=[Collections.Generic.List[string]]::new()
function Write-Host([string]$Object) { $script:logs.Add($Object) }
function Reset([string[]]$Results) {
    [SetupClaudeProcess]::Reset($Results)
    $script:statuses.Clear(); $script:logs.Clear()
    $env:BRAIN_SETUP_CLAUDE_DEFERRED='1'
}
$script:passed=0
function Check([bool]$Ok,[string]$Name) {
    if (-not $Ok) { throw ('FAIL '+$Name) }
    $script:passed++
    Write-Output ('PASS '+$Name)
}
Reset @('verified')
Invoke-InstallerDoctor 'fixture-node' 'fixture-brain' 'fixture-manifest'
Check ([SetupClaudeProcess]::Timeouts.Count -eq 1 -and [SetupClaudeProcess]::Timeouts[0] -eq 600000) 'default tools allowance is ten minutes'
Check (($script:statuses -join '|') -ceq 'doctor/paused/setup-paused') 'deferred success keeps Claude paused'
Reset @('timeout','verified')
Invoke-InstallerDoctor 'fixture-node' 'fixture-brain' 'fixture-manifest'
Check ([SetupClaudeProcess]::Timeouts.Count -eq 2 -and [SetupClaudeProcess]::Timeouts[1] -eq 600000) 'first deferred timeout retries once'
Check ($script:logs.Contains('Engine pending tools tools-timeout -') -and -not $script:logs.Contains('Engine stop tools tools-timeout -')) 'successful retry does not publish a terminal stop'
Check (($script:statuses -join '|') -ceq 'doctor/paused/setup-paused') 'only the verified retry advances'
Reset @('timeout','timeout','verified')
$caught=$false
try { Invoke-InstallerDoctor 'fixture-node' 'fixture-brain' 'fixture-manifest' } catch { $caught=$_.Exception.Message -ceq 'TOOLS_FAILED' }
Check ($caught -and [SetupClaudeProcess]::Timeouts.Count -eq 2 -and [SetupClaudeProcess]::Results.Count -eq 1) 'second timeout stops at the reached decision without a third attempt'
Check ($script:logs.Contains('Engine stop tools tools-timeout -') -and $script:statuses.Count -eq 0) 'exhausted retries retain a terminal diagnostic and no success'
Reset @('failed','verified')
$caught=$false
try { Invoke-InstallerDoctor 'fixture-node' 'fixture-brain' 'fixture-manifest' } catch { $caught=$_.Exception.Message -ceq 'TOOLS_FAILED' }
Check ($caught -and [SetupClaudeProcess]::Timeouts.Count -eq 1 -and [SetupClaudeProcess]::Results.Count -eq 1 -and $script:statuses.Count -eq 0) 'machine failure is reached and remains blocking'
Reset @('timeout','verified')
Invoke-InstallerDoctor 'fixture-node' 'fixture-brain' 'fixture-manifest' 7
Check ([SetupClaudeProcess]::Timeouts.Count -eq 2 -and [SetupClaudeProcess]::Timeouts[0] -eq 7 -and [SetupClaudeProcess]::Timeouts[1] -eq 7) 'injected timeout applies to both attempts'
$recovery=[IO.File]::ReadAllText((Join-Path $source 'NativeRecovery.cs'))
$instruction=[regex]::Match($recovery, '(?s)    internal static string Instruction\(string reason\).*?(?=\r?\n    internal static void AttachTo)').Value
if (-not $instruction) { throw 'RECOVERY_INSTRUCTION_SOURCE_MISSING' }
$null=Add-Type -TypeDefinition ('public static class ColdRecovery { '+$instruction+' public static string Read(string reason) { return Instruction(reason); } }')
Check ([ColdRecovery]::Read('tools-timeout').Contains('10 minutes') -and -not [ColdRecovery]::Read('tools-timeout').Contains('lost track')) 'tools timeout instruction compiles and names the timeout'
Check ([ColdRecovery]::Read('setup-interrupted').Contains('Setup was interrupted.') -and -not [ColdRecovery]::Read('setup-interrupted').Contains('lost track')) 'reopen instruction compiles and names interruption'
Write-Output ('SUMMARY '+$script:passed+'/'+$script:passed+' passed')
