# Offline Windows PowerShell 5.1 regression. No setup entrypoint, CLI, browser,
# credential lookup or endpoint is invoked. Real kit files are compiled only.
[CmdletBinding()]param([string]$Root='', [Parameter(Mandatory=$true)][string]$Output, [string]$Kit='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
$Root=[IO.Path]::GetFullPath($Root)
if (-not $Kit) { $Kit=Join-Path $Root 'tests/fixtures/engine' }
$source=Join-Path $Root 'source/setup-exe'
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'EXIT_PROBE_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $env:HOME 'local'
$env:BRAIN_NO_WRANGLER_LOGIN='1';$env:BRAIN_SETUP_SESSION=$env:HOME
$env:TEMP=$Output;$env:TMP=$Output
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA -Force
$utf8=[Text.UTF8Encoding]::new($false)
$script:Count=0
function Check([bool]$Value,[string]$Name) {
    if (-not $Value) { throw ('EXIT_PROBE_RED '+$Name) }
    $script:Count++;Write-Host ('PASS '+$Name)
}
. (Join-Path $source 'engine-observer.ps1')

# Fresh child processes reproduce the fatal exit safely, then exercise the real
# production Get-VisualEngineScript path with exactly the same fixture bytes.
$fixture=Join-Path $Output 'steps.ps1'
[IO.File]::WriteAllText($fixture,"Write-Output 'entered'`nexit 0`nWrite-Output 'unreachable'`n",$utf8)
$fixtureHash=(Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash.ToLowerInvariant()
@{schema=1;files=@{'steps.ps1'=@{sha256=$fixtureHash;hooks=@()}}} | ConvertTo-Json -Depth 6 |
    Set-Content (Join-Path $env:BRAIN_SETUP_SESSION 'engine-hooks.json') -Encoding UTF8
$driver=Join-Path $Output 'driver.ps1'
@'
param([string]$Source,[string]$Fixture,[string]$Mode)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$global:LASTEXITCODE=93
if ($Mode -ceq 'fixed') {
    . (Join-Path $Source 'engine-observer.ps1')
    $block=Get-VisualEngineScript $Fixture
} else {
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($Fixture),$Fixture,[ref]$tokens,[ref]$errors)
    if ($errors.Count) { throw 'FIXTURE_PARSE' }
    $block=$ast.GetScriptBlock()
}
& $block
Write-Output ('after/LASTEXITCODE='+$global:LASTEXITCODE)
if ($global:LASTEXITCODE -ne 0) { throw 'FIXTURE_EXIT_NOT_ZERO' }
Write-Output 'setup/verified'
exit 0
'@ | Set-Content -LiteralPath $driver -Encoding UTF8
function Probe([string]$Mode) {
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.FileName=Join-Path $PSHOME 'powershell.exe'
    $info.Arguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$driver+'" -Source "'+$source+'" -Fixture "'+$fixture+'" -Mode '+$Mode
    $info.UseShellExecute=$false;$info.CreateNoWindow=$true
    $info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
    $child=[Diagnostics.Process]::Start($info)
    try {
        if (-not $child.WaitForExit(15000)) { $child.Kill();throw 'FIXTURE_CHILD_TIMEOUT' }
        $stdout=$child.StandardOutput.ReadToEnd();$stderr=$child.StandardError.ReadToEnd()
        [IO.File]::WriteAllText((Join-Path $Output ($Mode+'.stdout.log')),$stdout,$utf8)
        [IO.File]::WriteAllText((Join-Path $Output ($Mode+'.stderr.log')),$stderr,$utf8)
        return @{code=$child.ExitCode;lines=@($stdout -split '\r?\n' | Where-Object { $_ });error=$stderr}
    } finally { $child.Dispose() }
}
$raw=Probe 'raw'
Check ($raw.code -eq 0 -and $raw.error -ceq '' -and ($raw.lines -join '|') -ceq 'entered') 'unfixed-exit-reached-inner-script-and-killed-child-before-status'
$fixed=Probe 'fixed'
Check ($fixed.code -eq 0 -and $fixed.error -ceq '' -and ($fixed.lines -join '|') -ceq 'entered|after/LASTEXITCODE=0|setup/verified') 'rewritten-exit-reached-caller-with-zero-and-setup-verified'

# Check the complete transformed text, including every production hook, against
# the eleven known exits, including early-helper success/failure. No real script is executed here.
Copy-Item (Join-Path $source 'engine-hooks.json') (Join-Path $env:BRAIN_SETUP_SESSION 'engine-hooks.json') -Force
$plan=Get-Content (Join-Path $source 'engine-hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$cases=@(
    @{name='start.ps1';path=(Join-Path $Kit 'start.ps1');lines=@(995,1004,1022,1141,1147)},
    @{name='steps.ps1';path=(Join-Path $Kit 'steps.ps1');lines=@(1573,1577)},
    @{name='setup.ps1';path=(Join-Path $source 'engine/setup.ps1');lines=@(920,924,927,931)}
)
$sites=0
foreach ($case in $cases) {
    $beforeHash=(Get-FileHash -LiteralPath $case.path -Algorithm SHA256).Hash
    $text=[IO.File]::ReadAllText($case.path).Replace("`r`n","`n")
    $matches=[regex]::Matches($text,'(?m)^[ \t]*exit ([01])$')
    $lines=@($matches | ForEach-Object { 1+([regex]::Matches($text.Substring(0,$_.Index),"`n")).Count })
    Check (($lines -join ',') -ceq ($case.lines -join ',') -and $matches.Count -gt 0) ('pinned-exit-lines-'+$case.name)
    $sites+=$matches.Count
    foreach ($hook in $plan.files.PSObject.Properties[$case.name].Value.hooks) {
        Check (([regex]::Matches($text,[regex]::Escape([string]$hook.anchor))).Count -eq [int]$hook.count) ('reached-hook-'+$case.name+'-'+$hook.kind)
        switch -CaseSensitive ($hook.kind) {
            'before' { $replacement=[string]$hook.code+"`n"+[string]$hook.anchor }
            'after' { $replacement=[string]$hook.anchor+"`n"+[string]$hook.code }
            'forward' { $replacement=[string]$hook.code }
            default { throw 'FIXTURE_UNKNOWN_HOOK' }
        }
        $text=$text.Replace([string]$hook.anchor,$replacement)
    }
    Check (([regex]::Matches($text,'(?m)^[ \t]*exit ([01])$')).Count -eq $matches.Count) ('hooks-keep-exit-inventory-'+$case.name)
    $expected=[regex]::Replace($text,'(?m)^([ \t]*)exit ([01])$','$1$global:LASTEXITCODE=$2; return')
    $compiled=Get-VisualEngineScript $case.path
    Check ($compiled.Ast.Extent.Text -ceq $expected -and $compiled.File -ceq [IO.Path]::GetFullPath($case.path)) ('exact-overlay-and-source-location-'+$case.name)
    Check ((Get-FileHash -LiteralPath $case.path -Algorithm SHA256).Hash -ceq $beforeHash) ('pinned-bytes-unchanged-'+$case.name)
}
Check ($sites -eq 11) 'exactly-eleven-real-exit-sites-including-early-helper'

# Adversarial syntax: an anchored regex alone would corrupt these functions,
# strings and deferred script blocks. Only the outer try exits may change.
$scopeFixture=@'
param([switch]$Fail)
function Keep-Function {
    exit 0
}
filter Keep-Filter { exit 1 }
$nested={ exit 0 }
$quoted='exit 0'
$double="exit 1"
$here=@"
exit 0
"@
$literal=@'
exit 1
__LITERAL_END__
$expanded="$(if ($false) { exit 1 })"
# exit 0
<#
exit 1
#>
try {
    $script:Entered++
    if ($Fail) { exit 1 }
    exit 0
} finally { $script:Finalized++ }
$script:Unreachable++
'@
# Construct the nested here-string terminator after parsing this test file.
$scopeFixture=$scopeFixture.Replace("`r`n","`n").Replace('__LITERAL_END__', "'@")
[IO.File]::WriteAllText($fixture,$scopeFixture,$utf8)
$scopeHash=(Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash.ToLowerInvariant()
@{schema=1;files=@{'steps.ps1'=@{sha256=$scopeHash;hooks=@()}}} | ConvertTo-Json -Depth 6 |
    Set-Content (Join-Path $env:BRAIN_SETUP_SESSION 'engine-hooks.json') -Encoding UTF8
$expected=$scopeFixture.Replace('if ($Fail) { exit 1 }','if ($Fail) { $global:LASTEXITCODE=1; return }').Replace("    exit 0`n} finally", "    `$global:LASTEXITCODE=0; return`n} finally")
$block=Get-VisualEngineScript $fixture
Check ($block.Ast.Extent.Text -ceq $expected) 'only-two-outer-exits-change-functions-and-strings-stay-byte-identical'
$script:Entered=0;$script:Finalized=0;$script:Unreachable=0;$global:LASTEXITCODE=93
& $block
Check ($global:LASTEXITCODE -eq 0 -and $script:Entered -eq 1 -and $script:Finalized -eq 1 -and $script:Unreachable -eq 0) 'success-return-reaches-caller-and-finally-with-zero'
& $block -Fail
Check ($global:LASTEXITCODE -eq 1 -and $script:Entered -eq 2 -and $script:Finalized -eq 2 -and $script:Unreachable -eq 0) 'failure-return-reaches-caller-and-finally-with-one'

# Run the real bridge function; only its broker edges are local doubles.
. (Join-Path $source 'visual-bridge.ps1')
$script:Statuses=[Collections.Generic.List[string]]::new();$script:Prompts=0;$script:Action='later'
function Write-VisualClaudeStatus($Operation,$State,$Reason='none') { $script:Statuses.Add($Operation+'/'+$State+'/'+$Reason) }
function Get-SetupBinding($Context) { return ('a'*64) }
function Request-SetupAnswer($Key,$Context,$Revision,$Binding) {
    if ($Key -cne 'claude.checkup' -or $Revision -ne 1 -or $Binding -cne ('a'*64)) { throw 'FIXTURE_PROMPT' }
    $script:Prompts++;return @{action=$script:Action}
}
foreach ($operation in @('claude','doctor')) {
    $script:Statuses.Clear();$env:BRAIN_SETUP_CLAUDE_DEFERRED=$null
    $reply=Request-VisualClaudeRecovery $operation 'unverified'
    Check ($reply -ceq 'later' -and $env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1' -and
        ($script:Statuses -join '|') -ceq ($operation+'/failed/unverified|claude/paused/setup-paused')) ('later-clears-latched-auth-'+$operation)
}
$script:Statuses.Clear();$env:BRAIN_SETUP_CLAUDE_DEFERRED=$null;$script:Action='open'
$reply=Request-VisualClaudeRecovery 'claude' 'unverified'
Check ($reply -ceq 'open' -and -not $env:BRAIN_SETUP_CLAUDE_DEFERRED -and $script:Prompts -eq 3 -and
    ($script:Statuses -join '|') -ceq 'claude/failed/unverified') 'open-control-keeps-failed-status-until-retry'

# Compile and execute the actual Recover method with inert host dependencies.
# The real EngineOutputTail and SetupStop factory come from SetupHelp.cs.
$hostText=[IO.File]::ReadAllText((Join-Path $source 'VisualHost.cs'))
$begin=$hostText.IndexOf('    private void Recover(')
$end=$hostText.IndexOf('    private void ShowRecovery(', $begin)
if ($begin -lt 0 -or $end -le $begin) { throw 'FIXTURE_RECOVER_METHOD_MISSING' }
$recover=$hostText.Substring($begin,$end-$begin)
$harness=@'
internal static class NativeRecovery {
    internal static void EngineStopped(object owner, string reason) { throw new Exception("UNEXPECTED_REFRESH"); }
    internal static bool IsHelpOpen(object owner) { return false; }
}
internal sealed class RecoveryProbe {
    private sealed class Dependency {
        internal bool Active, HasDrained, HasExited = true;
        internal int RecoverCalls, Pauses;
        internal string LastReason;
        internal string PauseReason { get { return LastReason; } }
        internal void Recover() { RecoverCalls++; }
        internal void Pause(string reason) { Pauses++; LastReason = reason; }
        internal void Stop() { }
        internal void Cancel() { }
        internal void RequestPause() { throw new Exception("UNEXPECTED_ENGINE_PAUSE"); }
    }
    private bool IsDisposed, fixtureOnly, recovering, retryApproved, claudeCheckFailed, claudeStatusFailed;
    private bool finishedClaudeActive = false;
    private int fallbackExit, openingGeneration, shown;
    private string RenderError, recoveryReason, specificStopReason;
    private readonly Dependency ownership = new Dependency(), startup = new Dependency(), poll = new Dependency(),
        providers = new Dependency(), broker = new Dependency(), engine = new Dependency();
    private EngineOutputTail engineOutput;
    private object web = new object();
    private void Close() { throw new Exception("UNEXPECTED_CLOSE"); }
    private void StopUnleasedHelper() { throw new Exception("UNEXPECTED_HELPER"); }
    private void ShowRecovery() { shown++; }
    private object recoveryWait;
    private void StartRecoveryRetryWatch() { }
    private void RefreshRecoveryRetry() { throw new Exception("UNEXPECTED_REFRESH"); }
__RECOVER__
    internal static int Run() {
        int count = 0;
        foreach (string reason in new [] { "engine-exited", "control-lost" }) {
            foreach (string stage in new [] { null, "prepare", "tools", "claude", "connection", "create", "google", "finish" }) {
                foreach (bool failed in new [] { false, true }) {
                    var host = new RecoveryProbe { claudeStatusFailed = failed };
                    if (stage != null) {
                        host.engineOutput = new EngineOutputTail();
                        char[] line = ("Engine stage " + stage + "\n").ToCharArray();
                        host.engineOutput.Append(line, line.Length);
                        if (host.engineOutput.Stage != stage) throw new Exception("STAGE_NOT_REACHED");
                    }
                    host.Recover(reason);
                    string expected = failed && stage == "claude" ? "claude-sign-in-failed" : reason;
                    if (host.recoveryReason != expected || !host.recovering || host.ownership.RecoverCalls != 1 ||
                        host.broker.Pauses != 1 || host.broker.LastReason != reason || host.shown != 1)
                        throw new Exception("RECOVER_STAGE_RULE");
                    count++;
                }
            }
        }
        var explicitReason = new RecoveryProbe { claudeStatusFailed = true };
        explicitReason.Recover("progress-io");
        if (explicitReason.recoveryReason != "progress-io" || explicitReason.shown != 1) throw new Exception("SPECIFIC_REASON_LOST");
        count++;
        var doctor = new RecoveryProbe { claudeCheckFailed = true, claudeStatusFailed = true };
        doctor.Recover("engine-exited");
        if (doctor.recoveryReason != "claude-checkup-failed" || doctor.shown != 1) throw new Exception("DOCTOR_PRECEDENCE");
        count++;
        foreach (int engineExit in new [] { 0, 1, 27 }) {
            var auth = SetupStop.ForRecovery("claude-sign-in-failed", "claude", engineExit);
            if (auth == null || auth.ExitCode.HasValue || auth.Line != "Engine stop claude claude-auth -")
                throw new Exception("ENGINE_EXIT_BECAME_AUTH_EXIT");
            var generic = SetupStop.ForRecovery("engine-exited", "finish", engineExit);
            if (generic == null || generic.ExitCode != engineExit) throw new Exception("ENGINE_EXIT_EVIDENCE_LOST");
            count += 2;
        }
        var actualAuth = SetupStop.Parse("Engine stop claude claude-auth 7");
        if (actualAuth == null || actualAuth.ExitCode != 7) throw new Exception("REAL_AUTH_EVIDENCE_LOST");
        return count + 1;
    }
}
public static class ExitRecoveryHarness { public static int Run() { return RecoveryProbe.Run(); } }
'@
$combined=[IO.File]::ReadAllText((Join-Path $source 'SetupHelp.cs'))+"`n"+$harness.Replace('__RECOVER__',$recover)
$combinedFile=Join-Path $Output 'recovery-harness.cs';$dll=Join-Path $Output 'recovery-harness.dll'
[IO.File]::WriteAllText($combinedFile,$combined,$utf8)
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $compiler /nologo /warn:0 /target:library ('/out:'+$dll) /reference:System.Web.Extensions.dll $combinedFile
if ($LASTEXITCODE -ne 0) { throw 'RECOVERY_HARNESS_COMPILE' }
$null=[Reflection.Assembly]::LoadFrom($dll)
$nativeCount=[ExitRecoveryHarness]::Run()
Check ($nativeCount -eq 41) '41-real-recovery-and-stop-factory-decisions'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' PowerShell checks; '+$nativeCount+'/'+$nativeCount+' C# decisions passed')
