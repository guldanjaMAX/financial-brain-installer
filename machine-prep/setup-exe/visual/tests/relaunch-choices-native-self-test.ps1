# Offline Windows PowerShell 5.1 / .NET. Real Submit -> disk -> killed child -> new child -> RetryDraft.
# Synthetic files only. No engine, browser, network, product CLI or credential helpers.
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:TEMP=$Output; $env:TMP=$Output; $env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
$harness=@'
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
public static class RelaunchChoicesHarness {
    private static int checks, decisions;
    private static void Check(bool ok, string name) {
        decisions++;
        if (!ok) { Console.Error.WriteLine("FAIL " + name); throw new InvalidOperationException("CHECK_FAILED"); }
        checks++; Console.WriteLine("PASS " + name);
    }
    private static SetupOnboarding New() { return new SetupOnboarding("fixture-build", new string('a', 64)); }
    // Reflection keeps the same test compilable against the supplied baseline for a real red probe.
    private static bool Flag(SetupOnboarding onboarding, string name) {
        var property = typeof(SetupOnboarding).GetProperty(name, BindingFlags.Instance | BindingFlags.NonPublic);
        return property != null && Object.Equals(property.GetValue(onboarding, null), true);
    }
    private static bool Approve(SetupOnboarding onboarding, List<Dictionary<string, object>> frames, Action<object> send) {
        var prompt = frames.Last(frame => Object.Equals(frame["type"], "prompt"));
        return onboarding.Submit(new PromptReply(ControlJson.Obj("v", 2, "type", "reply", "run", prompt["run"],
            "lease", prompt["lease"], "seq", prompt["seq"], "request", prompt["request"], "key", prompt["key"],
            "revision", prompt["revision"], "binding", prompt["binding"], "action", "approve", "value", true)), send);
    }
    private static void Welcome(SetupOnboarding onboarding, List<Dictionary<string, object>> frames, Action<object> send) {
        onboarding.Open(send); Approve(onboarding, frames, send);
        Check(onboarding.CanPickFolder, "actual welcome approval reached");
    }
    private static Dictionary<string, object> Choices(FolderSelection folder) {
        return ControlJson.Obj("schema", 2, "revision", 1, "displayName", "Sample Books", "slug", "sample-books",
            "ocr", true, "answerModel", "built-in", "folderSelection", folder == null ? ControlJson.Obj("mode", "skip") :
                ControlJson.Obj("mode", "selected", "selectionId", folder.Id));
    }
    private static string Record(string local) { return Path.Combine(local, "FinancialBrainSetup", "onboarding-choices-v1.json"); }
    private static void Confirm(string local, bool skip, bool blockWrite) {
        var onboarding = New();
        var frames = new List<Dictionary<string, object>>(); Action<object> send = value => frames.Add(ControlJson.Object(value));
        Welcome(onboarding, frames, send);
        var folder = skip ? null : FolderSelection.Select(Directory.CreateDirectory(Path.Combine(local, "sample-files")).FullName, 1);
        onboarding.Collect(Choices(folder), folder, send);
        Check(frames.Any(frame => frame.ContainsKey("key") && Object.Equals(frame["key"], "choices.review")), "actual review reached");
        Check(!File.Exists(Record(local)), "unconfirmed choices not saved");
        if (blockWrite) Directory.CreateDirectory(Record(local));
        var before = frames.Count;
        bool failed = false;
        try { Approve(onboarding, frames, send); } catch (IOException) { failed = true; } catch (UnauthorizedAccessException) { failed = true; }
        if (blockWrite) {
            Check(failed && Flag(onboarding, "ChoiceSaveFailed") && !onboarding.Approved && frames.Count == before,
                "failed save emits no acknowledgement and grants no engine approval");
            bool blocked = false; try { onboarding.EngineEnvironment(); } catch (InvalidDataException) { blocked = true; }
            Check(blocked, "engine environment gate reached and blocks failed save");
            return;
        }
        Check(!failed && onboarding.Approved && File.Exists(Record(local)), "real review durably saves before engine");
        Check(ControlJson.Parse(onboarding.EngineEnvironment()["BRAIN_SETUP_CHOICES"])["ocr"] is bool,
            "actual engine boundary reached without launching engine");
        var security = File.GetAccessControl(Record(local));
        using (var owner = WindowsIdentity.GetCurrent()) {
            var rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().ToArray();
            Check(security.AreAccessRulesProtected && rules.Length == 1 && rules[0].IdentityReference.Equals(owner.User) &&
                rules[0].AccessControlType == AccessControlType.Allow && rules[0].FileSystemRights == FileSystemRights.FullControl,
                "checkpoint-equivalent current-user-only file ACL");
        }
        var record = ControlJson.Parse(File.ReadAllText(Record(local)));
        Check(record.Keys.OrderBy(key => key).SequenceEqual(new[] { "binding", "build", "checkpointDigest", "choices",
            "folderIdentity", "folderPath", "schema" }), "only presentation choices and integrity metadata persisted");
    }
    private static void Resume(string local, string mode) {
        var onboarding = New(); var draft = onboarding.RetryDraft();
        Check(draft != null, "fresh process reached disk restoration without CREATE-STARTED");
        Check(Object.Equals(draft["displayName"], "Sample Books") && Object.Equals(draft["slug"], "sample-books") &&
            Object.Equals(draft["ocr"], true) && Object.Equals(draft["answerModel"], "built-in"), "all non-folder choices retained");
        bool skip = mode == "skip";
        Check(ControlJson.Enum(ControlJson.Object(draft["folderSelection"])["mode"], skip ? "skip" : "selected"),
            "saved source mode never silently changes");
        bool invalid = mode == "missing" || mode == "replaced";
        Check((onboarding.RetryFolder == null) == (skip || invalid), "folder revalidated against original file identity");
        Check(!onboarding.Approved, "relaunch grants no approvals");
        bool blocked = false; try { onboarding.EngineEnvironment(); } catch (InvalidDataException) { blocked = true; }
        Check(blocked, "real engine gate rejects restored presentation before review");
        if (!invalid) {
            var frames = new List<Dictionary<string, object>>(); Action<object> send = value => frames.Add(ControlJson.Object(value));
            Welcome(onboarding, frames, send);
            onboarding.Collect(draft, onboarding.RetryFolder, send);
            Check(Approve(onboarding, frames, send), "fresh approval resaves restored choices without picker");
        }
    }
    private static void Partial(string local) {
        var record = ControlJson.Parse(File.ReadAllText(Record(local)));
        var choices = ControlJson.Object(record["choices"]); choices["answerModel"] = "retired-model";
        record.Remove("binding"); record["binding"] = ControlJson.Binding(record);
        File.WriteAllBytes(Record(local), ControlJson.Bytes(record));
        var onboarding = New(); var draft = onboarding.RetryDraft();
        Check(draft != null && draft["answerModel"] == null && Object.Equals(draft["displayName"], "Sample Books") &&
            Object.Equals(draft["ocr"], true) && onboarding.RetryFolder != null, "one invalid saved field preserves every valid field");
        File.WriteAllText(Record(local), "{");
        onboarding = New(); draft = onboarding.RetryDraft();
        Check(draft == null && Flag(onboarding, "RetryWarning"), "unreadable record cannot disappear silently");
    }
    private static void Precedence(string local) {
        var run = Directory.CreateDirectory(Path.Combine(local, "FinancialBrainClient", "0436")).FullName;
        var folder = FolderSelection.Select(Path.Combine(local, "sample-files"), 2);
        var choices = Choices(folder); choices["revision"] = 2; choices["slug"] = "revised-short-name";
        choices["answerModel"] = "paid-requested";
        var checkpoint = ControlJson.Obj("schema", 2, "build", "fixture-build", "arguments", new[] { "setup",
            Path.Combine(run, "brain.manifest.json"), "--cloudflare-callback", "--cloudflare-account", "create", "--path", folder.Path },
            "choices", choices, "folderIdentity", folder.Revalidate(),
            "identity", ControlJson.Obj("accountId", new string('b', 32), "manifestIdentity", new string('c', 64)));
        checkpoint["choicesDigest"] = ControlJson.Binding(ControlJson.Obj("schema", 2, "build", checkpoint["build"],
            "revision", choices["revision"], "choices", choices, "folderIdentity", checkpoint["folderIdentity"]));
        string statePath = Path.Combine(run, "CREATE-STARTED.json");
        File.WriteAllBytes(statePath, ControlJson.Bytes(checkpoint));
        var answer = ControlJson.Obj("binding", ControlJson.Binding(ControlJson.Obj("operation", "claude-answers",
            "identity", checkpoint["identity"], "choices", checkpoint["choicesDigest"])), "status", "deferred", "connectionRefreshRequired", false);
        var onboarding = New(); var draft = onboarding.RetryDraft();
        Check(draft != null && Object.Equals(draft["slug"], "revised-short-name") && Object.Equals(draft["answerModel"], "paid-requested"),
            "newer kit checkpoint supersedes early choices");
        var frames = new List<Dictionary<string, object>>(); Action<object> send = value => frames.Add(ControlJson.Object(value));
        Welcome(onboarding, frames, send);
        onboarding.Collect(draft, onboarding.RetryFolder, send); Approve(onboarding, frames, send);
        File.WriteAllBytes(Path.Combine(run, "CLAUDE-ANSWERS-SETUP.json"), ControlJson.Bytes(answer));
        onboarding = New(); draft = onboarding.RetryDraft();
        Check(draft != null && Object.Equals(draft["answerModel"], "built-in"),
            "later bound model deferral applies even when creation checkpoint is unchanged");
        frames = new List<Dictionary<string, object>>(); send = value => frames.Add(ControlJson.Object(value));
        Welcome(onboarding, frames, send);
        draft["slug"] = "latest-confirmed-name";
        onboarding.Collect(draft, onboarding.RetryFolder, send); Approve(onboarding, frames, send);
        draft = New().RetryDraft();
        Check(draft != null && Object.Equals(draft["slug"], "latest-confirmed-name"),
            "old unchanged kit checkpoint cannot overwrite a newer owner confirmation");
        File.WriteAllText(statePath, "{");
        onboarding = New(); draft = onboarding.RetryDraft();
        Check(draft != null && Object.Equals(draft["slug"], "latest-confirmed-name") && Flag(onboarding, "RetryWarning"),
            "broken later checkpoint preserves valid early choices with disclosure");
    }
    public static int Main(string[] args) {
        try {
            string local = Environment.GetEnvironmentVariable("LOCALAPPDATA"), mode = args[0];
            if (mode == "prepare" || mode == "tools") {
                Confirm(local, false, false);
                Check(!File.Exists(Path.Combine(local, "FinancialBrainClient", "0436", "CREATE-STARTED.json")),
                    "kill boundary reached before kit creation checkpoint");
                string boundary = Path.Combine(local, "boundary-reached.txt");
                File.WriteAllText(boundary + ".tmp", mode);
                File.Move(boundary + ".tmp", boundary);
                Thread.Sleep(Timeout.Infinite);
            } else if (mode == "confirm-skip") Confirm(local, true, false);
            else if (mode == "write-failure") Confirm(local, false, true);
            else if (mode == "partial") Partial(local);
            else if (mode == "precedence") Precedence(local);
            else Resume(local, mode);
            Console.WriteLine("NATIVE_RELAUNCH_CHOICES " + checks + "/" + decisions);
            return 0;
        } catch { Console.Error.WriteLine("NATIVE_RELAUNCH_CHOICES_FAILED"); return 1; }
    }
}
'@
$harnessPath=Join-Path $Output 'RelaunchChoicesHarness.cs'
[IO.File]::WriteAllText($harnessPath,$harness)
$sources=@('SetupOnboarding.cs','SetupBroker.cs','ProviderSurface.cs','ConPtyEngine.cs') | ForEach-Object { Join-Path $source $_ }
$sources+=@($harnessPath)
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$exe=Join-Path $Output 'RelaunchChoicesHarness.exe'
& $csc /nologo /target:exe /main:RelaunchChoicesHarness /nowarn:0649 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll @sources
if ($LASTEXITCODE -ne 0) { throw 'RELAUNCH_CHOICES_COMPILE_FAILED' }
function Run-Case([string]$Mode) {
    & $exe $Mode
    if ($LASTEXITCODE -ne 0) { throw ('RELAUNCH_CASE_FAILED_'+$Mode) }
}
foreach ($phase in @('prepare','tools')) {
    $local=[IO.Directory]::CreateDirectory((Join-Path $Output $phase)).FullName
    $env:LOCALAPPDATA=$local
    $child=Start-Process -FilePath $exe -ArgumentList $phase -NoNewWindow -PassThru
    try {
        $boundary=Join-Path $local 'boundary-reached.txt'; $deadline=[DateTime]::UtcNow.AddSeconds(30)
        while (-not (Test-Path -LiteralPath $boundary)) {
            if ($child.HasExited -or [DateTime]::UtcNow -gt $deadline) { throw 'CONFIRMED_KILL_BOUNDARY_NOT_REACHED' }
            Start-Sleep -Milliseconds 50
        }
        if ([IO.File]::ReadAllText($boundary) -cne $phase) { throw 'WRONG_KILL_BOUNDARY' }
        Stop-Process -Id $child.Id -Force; $child.WaitForExit()
    } finally {
        if (-not $child.HasExited) { Stop-Process -Id $child.Id -Force; $child.WaitForExit() }
        $child.Dispose()
    }
    Run-Case 'resume'
    $files=Join-Path $local 'sample-files'; $moved=Join-Path $local 'sample-files-moved'
    [IO.Directory]::Move($files,$moved)
    Run-Case 'missing'
    $null=[IO.Directory]::CreateDirectory($files)
    Run-Case 'replaced'
    [IO.Directory]::Delete($files); [IO.Directory]::Move($moved,$files)
    Run-Case 'precedence'
    Run-Case 'partial'
    Write-Output ('PASS killed-'+$phase+'-fresh-process-relaunch')
}
$env:LOCALAPPDATA=[IO.Directory]::CreateDirectory((Join-Path $Output 'skip')).FullName
Run-Case 'confirm-skip'; Run-Case 'skip'
$env:LOCALAPPDATA=[IO.Directory]::CreateDirectory((Join-Path $Output 'write-failure')).FullName
$null=[IO.Directory]::CreateDirectory((Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup'))
Run-Case 'write-failure'
Write-Output 'PASS both abrupt-exit scenarios, partial invalid values, folder identity, skip, ACL and save-failure approval gate'
