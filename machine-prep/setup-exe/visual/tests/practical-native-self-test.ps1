# Host-only offline test. No browser, provider, CLI, credential helper or power API is called.
param([string]$Source = (Join-Path $PSScriptRoot '..\source\setup-exe'))
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$recovery = [IO.File]::ReadAllText((Join-Path $Source 'NativeRecovery.cs'))
$awake = [regex]::Match($recovery, '(?s)internal sealed class SetupAwake : IDisposable.*?(?=\r?\ninternal sealed class HostOwnership)').Value
if (-not $awake) { throw 'POWER_LEASE_SOURCE_MISSING' }
$instruction = [regex]::Match($recovery, '(?s)    internal static string Instruction\(string reason\).*?(?=\r?\n    internal static void AttachTo)').Value
if (-not $instruction) { throw 'RECOVERY_INSTRUCTION_SOURCE_MISSING' }
$harness = @'
using System;
using System.Collections.Generic;
public static class PracticalNativeChecks
{
    private static void Check(bool value, string code) { if (!value) throw new Exception(code); }
    public static string[] Run()
    {
        var passed = new List<string>();
        var calls = new List<uint>();
        var good = new SetupAwake(flags => { calls.Add(flags); return 0x80000000u; });
        Check(calls.Count == 1 && calls[0] == 0x80000001u, "ACQUIRE_NOT_REACHED");
        good.Dispose(); good.Dispose();
        Check(calls.Count == 2 && calls[1] == 0x80000000u, "RELEASE_NOT_ONCE");
        passed.Add("idle request acquired and released once");
        calls.Clear();
        using (var failed = new SetupAwake(flags => { calls.Add(flags); return 0u; })) { }
        Check(calls.Count == 1 && calls[0] == 0x80000001u, "FAILED_API_NOT_REACHED");
        passed.Add("API failure leaves no release or success claim");
        calls.Clear();
        using (var previous = new SetupAwake(flags => { calls.Add(flags); return 0x80000003u; })) { }
        Check(calls.Count == 2 && calls[1] == 0x80000003u, "PRIOR_STATE_LOST");
        passed.Add("prior thread requirements restored");
        calls.Clear();
        try { using (var broken = new SetupAwake(flags => { calls.Add(flags); return 0x80000000u; })) { throw new InvalidOperationException(); } }
        catch (InvalidOperationException) { }
        Check(calls.Count == 2 && calls[1] == 0x80000000u, "EXCEPTION_RELEASE_MISSING");
        passed.Add("exception releases the request");
        Check(Instruction("first-files-timeout").Contains("15 minutes"), "SPECIFIC_STOP_LOST");
        Check(!Instruction("engine-exited").Contains("15 minutes"), "GENERIC_STOP_FABRICATED");
        passed.Add("specific timeout and generic exit stay distinct");
        return passed.ToArray();
    }
INSTRUCTION
}
'@
$harness = $harness.Replace('INSTRUCTION', $instruction)
$null = Add-Type -TypeDefinition ("using System;`nusing System.Collections.Generic;`n" + $awake + "`n" + $harness.Replace('using System;', '').Replace('using System.Collections.Generic;', '')) -ReferencedAssemblies @('System.dll') -ErrorAction Stop
# The harness uses the production classes compiled above with an injected delegate, never kernel32.
$results = [PracticalNativeChecks]::Run()
foreach ($result in $results) { Write-Output ('PASS ' + $result) }
Write-Output ('SUMMARY ' + $results.Count + '/' + $results.Count + ' passed')
