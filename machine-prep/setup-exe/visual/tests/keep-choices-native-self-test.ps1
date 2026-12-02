# Offline Windows PowerShell 5.1 / .NET: actual checkpoint reader and folder identity.
# No UI, browser, product CLI, provider, sign-in or credential helper.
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
public static class KeepChoicesHarness {
    private static int checks, decisions;
    private static void Check(bool ok, string name) {
        decisions++;
        if (!ok) throw new InvalidOperationException("FAIL " + name);
        checks++; Console.WriteLine("PASS " + name);
    }
    private static FolderSelection Restored(SetupOnboarding onboarding) {
        var property = typeof(SetupOnboarding).GetProperty("RetryFolder", BindingFlags.Instance | BindingFlags.NonPublic);
        return property == null ? null : (FolderSelection)property.GetValue(onboarding, null);
    }
    private static void Set(SetupOnboarding onboarding, Dictionary<string, object> choices, FolderSelection folder) {
        typeof(SetupOnboarding).GetProperty("Choices", BindingFlags.Instance | BindingFlags.NonPublic).GetSetMethod(true)
            .Invoke(onboarding, new object[] { choices });
        typeof(SetupOnboarding).GetField("folder", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(onboarding, folder);
    }
    private static void Write(string path, object data) { File.WriteAllBytes(path, ControlJson.Bytes(data)); }
    private static SetupOnboarding New() { return new SetupOnboarding("fixture-build", new string('a', 64)); }
    private static bool Approve(SetupOnboarding onboarding, List<Dictionary<string, object>> frames, Action<object> send) {
        var prompt = frames.Last(frame => Object.Equals(frame["type"], "prompt"));
        return onboarding.Submit(new PromptReply(ControlJson.Obj("v", 2, "type", "reply", "run", prompt["run"],
            "lease", prompt["lease"], "seq", prompt["seq"], "request", prompt["request"], "key", prompt["key"],
            "revision", prompt["revision"], "binding", prompt["binding"], "action", "approve", "value", true)), send);
    }
    public static void Run(string local) {
        var run = Directory.CreateDirectory(Path.Combine(local, "FinancialBrainClient", "0436")).FullName;
        var files = Directory.CreateDirectory(Path.Combine(local, "sample-files")).FullName;
        var selected = FolderSelection.Select(files, 3);
        var choices = ControlJson.Obj("schema", 2, "revision", 3, "displayName", "Sample Books", "slug", "sample-books",
            "ocr", false, "answerModel", "paid-requested", "folderSelection", ControlJson.Obj("mode", "selected", "selectionId", selected.Id));
        var beforeCreate = New(); Set(beforeCreate, choices, selected);
        var draft = beforeCreate.RetryDraft();
        Check(draft != null && ControlJson.Enum(ControlJson.Object(draft["folderSelection"])["mode"], "selected") &&
            Restored(beforeCreate) != null, "before creation retry keeps the actual validated folder");
        Check(Restored(beforeCreate).Id != selected.Id && Object.Equals(draft["revision"], 1), "selection and revision are fresh");
        var checkpoint = ControlJson.Obj("schema", 2, "build", "fixture-build", "arguments", new[] { "setup",
            Path.Combine(run, "brain.manifest.json"), "--cloudflare-callback", "--cloudflare-account", "create", "--path", files },
            "choices", choices, "folderIdentity", selected.Revalidate(), "identity", ControlJson.Obj("accountId", new string('b', 32), "manifestIdentity", new string('c', 64)));
        checkpoint["choicesDigest"] = ControlJson.Binding(ControlJson.Obj("schema", 2, "build", checkpoint["build"],
            "revision", choices["revision"], "choices", choices, "folderIdentity", checkpoint["folderIdentity"]));
        var statePath = Path.Combine(run, "CREATE-STARTED.json");
        var modelPath = Path.Combine(run, "CLAUDE-ANSWERS-SETUP.json");
        Write(statePath, checkpoint);
        var answer = ControlJson.Obj("binding", ControlJson.Binding(ControlJson.Obj("operation", "claude-answers",
            "identity", checkpoint["identity"], "choices", checkpoint["choicesDigest"])), "status", "deferred", "connectionRefreshRequired", false);
        Write(modelPath, answer);
        var bytes = File.ReadAllText(statePath); var modelBytes = File.ReadAllText(modelPath);
        var resumed = New(); draft = resumed.RetryDraft();
        Check(draft != null && Object.Equals(draft["answerModel"], "built-in"), "fresh host uses latest bound in-flow model deferral");
        Check(Restored(resumed) != null && Restored(resumed).Path == files &&
            Restored(resumed).Revalidate() == (string)checkpoint["folderIdentity"], "fresh host restores the durable folder identity");
        bool blocked = false;
        try { resumed.EngineEnvironment(); } catch (InvalidDataException) { blocked = true; }
        Check(blocked && !resumed.Approved, "restoration reaches and fails the approval gate");
        var frames = new List<Dictionary<string, object>>();
        Action<object> send = value => frames.Add(ControlJson.Object(value));
        resumed.Open(send); Approve(resumed, frames, send);
        resumed.Collect(draft, Restored(resumed), send);
        Check(frames.Any(frame => Object.Equals(frame["type"], "prompt") && Object.Equals(frame["key"], "choices.review")),
            "restored choices reach the real review without a picker");
        Check(Approve(resumed, frames, send) && resumed.Approved &&
            Object.Equals(ControlJson.Parse(resumed.EngineEnvironment()["BRAIN_SETUP_FOLDER_SELECTION"])["path"], files) &&
            Object.Equals(ControlJson.Parse(resumed.EngineEnvironment()["BRAIN_SETUP_CHOICES"])["answerModel"], "built-in"),
            "fresh review passes the restored folder and latest model to the engine");
        Check(File.ReadAllText(statePath) == bytes && File.ReadAllText(modelPath) == modelBytes, "restoration leaves both durable records unchanged");
        // Keep the existing legacy-checkpoint cases independent of the newly confirmed early draft.
        // Coexistence and precedence are exercised by relaunch-choices-native-self-test.ps1.
        File.Move(Path.Combine(local, "FinancialBrainSetup", "onboarding-choices-v1.json"),
            Path.Combine(run, "confirmed-presentation-fixture.json"));
        var stale = New();
        var staleChoices = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(choices)));
        staleChoices["slug"] = "earlier-short-name";
        Set(stale, staleChoices, selected);
        draft = stale.RetryDraft();
        Check(Object.Equals(draft["slug"], "sample-books") && Object.Equals(draft["answerModel"], "built-in"), "durable choices supersede stale page choices on Try again");
        var moved = files + "-previous";
        Directory.Move(files, moved); Directory.CreateDirectory(files);
        var changed = New(); draft = changed.RetryDraft();
        Check(draft != null && Restored(changed) == null &&
            ControlJson.Enum(ControlJson.Object(draft["folderSelection"])["mode"], "selected"), "replacement directory requires repicking, never becomes skip");
        Directory.Delete(files); Directory.Move(moved, files);
        Directory.Move(files, moved);
        var missing = New(); draft = missing.RetryDraft();
        Check(draft != null && Restored(missing) == null && Object.Equals(draft["answerModel"], "built-in"), "missing folder does not erase the valid model");
        Directory.Move(moved, files);
        answer["binding"] = new string('0', 64); Write(modelPath, answer);
        Check(Object.Equals(New().RetryDraft()["answerModel"], "paid-requested"), "unrelated model receipt cannot change the saved choice");
        File.WriteAllText(modelPath, "{");
        Check(Object.Equals(New().RetryDraft()["answerModel"], "paid-requested"), "malformed model receipt cannot change the saved choice");
        File.WriteAllText(statePath, "{");
        Check(New().RetryDraft() == null, "malformed checkpoint falls back to collection without throwing");
        File.WriteAllText(statePath, bytes);
        checkpoint["choicesDigest"] = new string('0', 64); Write(statePath, checkpoint);
        Check(New().RetryDraft() == null, "invalid digest is not restored");
        File.WriteAllText(statePath, bytes); checkpoint["build"] = "other-build"; Write(statePath, checkpoint);
        Check(New().RetryDraft() == null, "another build is not restored");
        File.WriteAllText(statePath, new string('x', 16385));
        Check(New().RetryDraft() == null, "oversized checkpoint is not restored");
        File.WriteAllText(statePath, bytes); File.WriteAllText(modelPath, modelBytes);
        var skipChoices = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(choices)));
        skipChoices["folderSelection"] = ControlJson.Obj("mode", "skip");
        checkpoint["build"] = "fixture-build"; checkpoint["choices"] = skipChoices;
        checkpoint["arguments"] = new[] { "setup", Path.Combine(run, "brain.manifest.json"), "--cloudflare-callback", "--cloudflare-account", "create" };
        checkpoint["folderIdentity"] = null;
        checkpoint["choicesDigest"] = ControlJson.Binding(ControlJson.Obj("schema", 2, "build", checkpoint["build"],
            "revision", skipChoices["revision"], "choices", skipChoices, "folderIdentity", null));
        Write(statePath, checkpoint); File.Delete(modelPath);
        var skip = New(); draft = skip.RetryDraft();
        Check(draft != null && Restored(skip) == null &&
            ControlJson.Enum(ControlJson.Object(draft["folderSelection"])["mode"], "skip"), "explicit skip remains skip");
        Check(File.ReadAllText(statePath) == ControlJson.Utf8.GetString(ControlJson.Bytes(checkpoint)), "reader did not mutate checkpoint");
        Console.WriteLine("NATIVE_KEEP_CHOICES " + checks + "/" + decisions);
    }
}
'@
$harnessPath=Join-Path $Output 'KeepChoicesHarness.cs'
[IO.File]::WriteAllText($harnessPath,$harness)
$sources=@('SetupOnboarding.cs','SetupBroker.cs','ProviderSurface.cs','ConPtyEngine.cs') | ForEach-Object { Join-Path $source $_ }
$sources+=@($harnessPath)
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$dll=Join-Path $Output 'KeepChoicesHarness.dll'
& $csc /nologo /target:library /nowarn:0649 ('/out:'+$dll) /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll @sources
if ($LASTEXITCODE -ne 0) { throw 'KEEP_CHOICES_COMPILE_FAILED' }
[void][Reflection.Assembly]::LoadFrom($dll)
[KeepChoicesHarness]::Run($Output)
