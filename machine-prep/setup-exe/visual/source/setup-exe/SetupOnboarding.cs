using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;

// The page uses the same prompt/reply lifecycle before the first engine process exists.
internal sealed class SetupOnboarding
{
    private static readonly Dictionary<string, string> Text = new Dictionary<string, string>(StringComparer.Ordinal) {
        { "welcome", "Install Node and Claude Code and prepare the local skill, startup settings and PATH for a new Financial Brain." },
        { "choices", "Use these choices and local guides. Refresh chosen sources daily, including new or changed files in your folder and subfolders." },
        { "cost", "Cloudflare Workers Paid is required. Scanned PDFs and Claude by Anthropic can add usage charges." },
        { "smoke", "Add one public test note to check your Brain. This uses a small amount of your plan's allowance." },
        { "first-files", SetupBroker.FirstFilesDisclosure }
    };
    internal readonly Dictionary<string, object> Scopes = Text.ToDictionary(item => item.Key,
        item => (object)ControlJson.Binding(item.Value), StringComparer.Ordinal);
    internal readonly string Run = Guid.NewGuid().ToString("N");
    private readonly string lease = Guid.NewGuid().ToString("N");
    private readonly string build, catalog;
    private bool ready, welcomed, stopped;
    private int sequence = 1;
    private int revision = 1;
    private PromptRequest pending;
    private FolderSelection folder;
    internal FolderSelection RetryFolder { get; private set; }
    internal bool RetryWarning { get; private set; }
    internal bool ChoiceSaveFailed { get; private set; }
    internal bool Approved { get; private set; }
    internal bool Welcomed { get { return welcomed && !stopped; } }
    internal bool Stopped { get { return stopped; } }
    internal int NextSequence { get { return sequence; } }
    internal int Revision { get { return revision; } }
    internal bool CanPickFolder { get { return welcomed && pending == null && !stopped && !Approved; } }
    internal Dictionary<string, object> Choices { get; private set; }
    internal string ReviewBinding { get; private set; }
    internal string WelcomeBinding {
        get { return ControlJson.Binding(ControlJson.Obj("scopeDigest", Scopes["welcome"])); }
    }

    internal SetupOnboarding(string build, string catalog)
    {
        this.build = build;
        this.catalog = catalog;
    }
    internal object Boot(Dictionary<string, object> flow, Dictionary<string, object> catalogue, Dictionary<string, object> contract)
    {
        var enums = ControlJson.Object(contract["enums"]);
        return new {
            type = "boot", flow = flow, run = Run, build = build, catalog = catalog,
            catalogue = new {
                promptKeys = ControlJson.Object(catalogue["prompts"]).Keys.ToArray(),
                disclosures = Text.Select(item => new { digest = Scopes[item.Key], text = item.Value }).ToArray(),
                doctorStates = new object[0], reasons = ((System.Collections.IList)enums["reason"]).Cast<string>()
                    .Select(reason => new { id = reason, text = ReasonCopy(reason) }).ToArray()
            },
            allowedOperations = new object[0],
            readiness = new { publisherVerified = false, insuranceVerified = false, technicalReview = (string)null,
                helpNoteVersion = 1, certificateNoteVersion = (int?)null,
                welcomeCosts = new[] { Text["cost"] } }
        };
    }
    private static string ReasonCopy(string reason)
    {
        switch (reason) {
            case "offline": return "The connection is unavailable.";
            case "cancelled": return "The operation was cancelled.";
            case "expired": case "timed-out": return "The operation timed out.";
            case "awaiting-input": return "Setup is waiting for your answer.";
            case "awaiting-provider": return "Setup is waiting for sign-in to finish.";
            case "none": return "Setup is working.";
            default: return "Setup paused. Open the help note for the next step.";
        }
    }
    internal void Open(Action<object> send)
    {
        if (ready) return;
        ready = true;
        send(ControlJson.Obj("v", 2, "type", "hello-ack", "run", Run, "build", build, "catalog", catalog,
            "lease", lease, "nextSeq", sequence));
        Ask("setup.welcome", ControlJson.Obj("scopeDigest", Scopes["welcome"]), WelcomeBinding, send);
    }
    internal void Collect(Dictionary<string, object> choices, FolderSelection selection, Action<object> send)
    {
        ControlJson.Require(CanPickFolder && ControlJson.Integer(choices["revision"], revision, revision), "CONTROL_CHOICES_REVISION");
        SetupCatalogue.Choices(choices);
        Choices = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(choices)));
        var mode = ControlJson.Object(Choices["folderSelection"]);
        folder = null;
        if (ControlJson.Enum(mode["mode"], "selected")) {
            ControlJson.Require(selection != null && Object.Equals(mode["selectionId"], selection.Id), "CONTROL_FOLDER");
            folder = selection;
        }
        ReviewBinding = CalculateReviewBinding();
        Ask("choices.review", ControlJson.Obj("choices", Choices, "scopeDigest", Scopes["choices"], "costRevision", Scopes["cost"]),
            ReviewBinding, send);
    }
    internal string CalculateReviewBinding()
    {
        return CalculateReviewBinding(Choices);
    }
    private string CalculateReviewBinding(Dictionary<string, object> choices)
    {
        return ControlJson.Binding(ControlJson.Obj("schema", 2, "build", build, "revision", choices["revision"],
            "choices", choices, "folderIdentity", folder == null ? null : folder.Revalidate()));
    }
    internal bool AllowsRevisedReview(PromptRequest prompt)
    {
        var choices = ControlJson.Object(prompt.Context["choices"]);
        return Approved && ControlJson.Integer(choices["revision"], revision + 1L, Int32.MaxValue) &&
            new[] { "displayName", "ocr", "answerModel", "folderSelection" }.All(key => ControlJson.Same(choices[key], Choices[key])) &&
            Object.Equals(Scopes["choices"], prompt.Context["scopeDigest"]) && Object.Equals(Scopes["cost"], prompt.Context["costRevision"]) &&
            Object.Equals(CalculateReviewBinding(choices), prompt.Frame["binding"]);
    }
    private void Ask(string key, Dictionary<string, object> context, string binding, Action<object> send)
    {
        pending = new PromptRequest(ControlJson.Obj("v", 2, "type", "prompt", "run", Run, "lease", lease,
            "seq", sequence, "request", Guid.NewGuid().ToString("N"), "key", key, "revision", revision,
            "binding", binding, "context", context));
        send(pending.Frame);
    }
    internal bool Submit(PromptReply reply, Action<object> send)
    {
        if (pending == null || !SetupCatalogue.Reply(pending, reply, null)) return false;
        var question = pending;
        if (question.Key == "choices.review" && reply.Action == "approve") {
            if (!Object.Equals(ReviewBinding, CalculateReviewBinding())) throw new InvalidDataException("CONTROL_FOLDER_CHANGED");
            // Do not acknowledge confirmation or start prepare/tools until the choices are durable.
            ChoiceSaveFailed = true;
            SaveConfirmedChoices();
            ChoiceSaveFailed = false;
        }
        pending = null;
        string outcome = "accepted";
        if (reply.Action == "pause" || reply.Action == "decline") {
            stopped = true;
            outcome = reply.Action == "pause" ? "paused" : "declined";
        } else if (question.Key == "setup.welcome") welcomed = true;
        else if (reply.Action == "edit") {
            revision++;
            Choices = null;
            ReviewBinding = null;
        } else Approved = true;
        send(ControlJson.Obj("v", 2, "type", "consumed", "run", Run, "lease", lease, "seq", sequence,
            "request", question.Frame["request"], "outcome", outcome));
        sequence++;
        if (!stopped) send(ControlJson.Obj("v", 2, "type", "lease-ready", "run", Run, "lease", lease, "nextSeq", sequence));
        return Approved;
    }
    private void SaveConfirmedChoices()
    {
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        ControlJson.Require(!String.IsNullOrEmpty(local) && Path.IsPathRooted(local), "RETRY_ROOT");
        // Walk every ancestor before reading or creating anything below it.
        var parents = new Stack<DirectoryInfo>();
        for (var parent = new DirectoryInfo(local); parent != null; parent = parent.Parent) parents.Push(parent);
        foreach (var parent in parents) ControlJson.Require((File.GetAttributes(parent.FullName) &
            (FileAttributes.ReparsePoint | FileAttributes.Directory)) == FileAttributes.Directory, "RETRY_PATH");
        string directory = Path.Combine(local, "FinancialBrainSetup");
        Directory.CreateDirectory(directory);
        ControlJson.Require((File.GetAttributes(directory) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) ==
            FileAttributes.Directory, "RETRY_PATH");
        string path = Path.Combine(directory, "onboarding-choices-v1.json");
        string checkpointDigest = null;
        try {
            var checkpoint = ReadRetryRecord(local, "FinancialBrainClient", SetupClientLayout.RunDirectory, "CREATE-STARTED.json");
            if (checkpoint != null) checkpointDigest = ControlJson.Binding(checkpoint);
        } catch (InvalidDataException) { } catch (IOException) { } catch (UnauthorizedAccessException) { }
          catch (System.Security.SecurityException) { } catch (System.Text.DecoderFallbackException) { }
        var state = ControlJson.Obj("schema", 1, "build", build, "choices", Choices,
            "folderPath", folder == null ? null : folder.Path, "folderIdentity", folder == null ? null : folder.Revalidate(),
            "checkpointDigest", checkpointDigest);
        state["binding"] = ControlJson.Binding(state);
        byte[] bytes = ControlJson.Bytes(state);
        ControlJson.Require(bytes.Length <= ControlJson.Limit, "RETRY_SIZE");
        var security = new FileSecurity();
        security.SetAccessRuleProtection(true, false);
        using (var user = WindowsIdentity.GetCurrent())
            security.AddAccessRule(new FileSystemAccessRule(user.User, FileSystemRights.FullControl, AccessControlType.Allow));
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileSystemRights.Write, FileShare.None,
                4096, FileOptions.WriteThrough, security)) {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
            if (File.Exists(path)) {
                ControlJson.Require((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) == 0, "RETRY_PATH");
                File.Replace(temporary, path, null);
                // Replace can retain the destination DACL. Apply the same owner-only protection.
                File.SetAccessControl(path, security);
            } else File.Move(temporary, path);
        } finally {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }
    // Presentation only: restore choices, never approvals or provider capabilities.
    // The kit checkpoint supersedes the original page, including an in-flow model deferral.
    internal Dictionary<string, object> RetryDraft()
    {
        var choices = Choices;
        string path = folder == null ? null : folder.Path;
        string identity = null;
        RetryFolder = null;
        RetryWarning = false;
        try {
            if (folder != null) identity = folder.Revalidate();
        } catch (InvalidDataException) { path = null; }
          catch (IOException) { path = null; }
          catch (UnauthorizedAccessException) { path = null; }
          catch (System.Security.SecurityException) { path = null; }
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        string model = null;
        var early = ReadOnboardingDraft(local);
        if (early != null) {
            choices = DraftChoices(ControlJson.Object(early["choices"]));
            path = early["folderPath"] as string;
            identity = early["folderIdentity"] as string;
            // A bad folder affects only this choice; never silently change it to Add files later.
            if (!ControlJson.Digest(identity) || String.IsNullOrEmpty(path) ||
                choices["folderSelection"] == null ||
                !ControlJson.Enum(ControlJson.Object(choices["folderSelection"])["mode"], "selected")) path = null;
        }
        try {
            var state = ReadRetryRecord(local, "FinancialBrainClient", SetupClientLayout.RunDirectory, "CREATE-STARTED.json");
            // An unchanged checkpoint predates this confirmation. A new/updated kit checkpoint
            // supersedes it, including a revised short name or a later model deferral.
            if (state != null) {
                bool useCheckpoint = early == null || !Object.Equals(ControlJson.Binding(state), early["checkpointDigest"]);
                ControlJson.Fields(state, "schema", "build", "arguments", "choices", "choicesDigest", "folderIdentity", "identity");
                ControlJson.Require(ControlJson.Integer(state["schema"], 2, 2) && Object.Equals(state["build"], build), "RETRY_STATE");
                var saved = ControlJson.Object(state["choices"]);
                SetupCatalogue.Choices(saved);
                var arguments = state["arguments"] as System.Collections.IList;
                var selected = ControlJson.Enum(ControlJson.Object(saved["folderSelection"])["mode"], "selected");
                ControlJson.Require(arguments != null && arguments.Count == (selected ? 7 : 5) &&
                    arguments.Cast<object>().All(value => value is string) && Object.Equals(arguments[0], "setup") &&
                    Object.Equals(arguments[1], Path.Combine(local, "FinancialBrainClient", SetupClientLayout.RunDirectory, "brain.manifest.json")) &&
                    Object.Equals(arguments[2], "--cloudflare-callback") && Object.Equals(arguments[3], "--cloudflare-account") &&
                    Object.Equals(arguments[4], "create") && (!selected || Object.Equals(arguments[5], "--path")) &&
                    (selected ? ControlJson.Digest(state["folderIdentity"]) : state["folderIdentity"] == null) &&
                    Object.Equals(state["choicesDigest"], ControlJson.Binding(ControlJson.Obj("schema", 2, "build", state["build"],
                        "revision", saved["revision"], "choices", saved, "folderIdentity", state["folderIdentity"]))), "RETRY_STATE");
                var owner = ControlJson.Object(state["identity"]);
                ControlJson.Fields(owner, "accountId", "manifestIdentity");
                ControlJson.Require((owner["accountId"] == null || ControlJson.Id(owner["accountId"])) &&
                    (owner["manifestIdentity"] == null || ControlJson.Digest(owner["manifestIdentity"])), "RETRY_STATE");
                string savedPath = selected ? (string)arguments[6] : null;
                if (useCheckpoint) {
                    choices = saved;
                    path = savedPath;
                    identity = (string)state["folderIdentity"];
                }
                bool modelMatches = useCheckpoint || (new[] { "displayName", "slug", "ocr", "answerModel" }
                    .All(key => ControlJson.Same(choices[key], saved[key])) &&
                    choices["folderSelection"] != null &&
                    ControlJson.Same(ControlJson.Object(choices["folderSelection"])["mode"],
                        ControlJson.Object(saved["folderSelection"])["mode"]) &&
                    Object.Equals(path, savedPath) && Object.Equals(identity, state["folderIdentity"]));
                // A deferred receipt is bound to this checkpoint, not another installation.
                try {
                    var answer = ReadRetryRecord(local, "FinancialBrainClient", SetupClientLayout.RunDirectory, "CLAUDE-ANSWERS-SETUP.json");
                    if (answer != null && modelMatches) {
                        ControlJson.Fields(answer, "binding", "status", "connectionRefreshRequired");
                        ControlJson.Require(Object.Equals(answer["binding"], ControlJson.Binding(ControlJson.Obj(
                            "operation", "claude-answers", "identity", owner, "choices", state["choicesDigest"]))) &&
                            answer["connectionRefreshRequired"] is bool && ControlJson.Enum(answer["status"], "verified", "deferred"), "RETRY_MODEL");
                        model = ControlJson.Enum(answer["status"], "deferred") ? "built-in" : (string)saved["answerModel"];
                    }
                } catch (InvalidDataException) { } catch (IOException) { } catch (UnauthorizedAccessException) { }
                  catch (System.Security.SecurityException) { }
                  catch (System.Text.DecoderFallbackException) { }
            }
        } catch (InvalidDataException) { RetryWarning = true; }
          catch (IOException) { RetryWarning = true; }
          catch (UnauthorizedAccessException) { RetryWarning = true; }
          catch (System.Security.SecurityException) { RetryWarning = true; }
          catch (System.Text.DecoderFallbackException) { RetryWarning = true; }
        if (choices == null) return null;
        if (path != null) {
            try {
                ControlJson.Require(Path.IsPathRooted(path), "RETRY_PATH");
                var restored = FolderSelection.Select(path, 1);
                if (Object.Equals(restored.Revalidate(), identity)) RetryFolder = restored;
            } catch (InvalidDataException) { } catch (IOException) { } catch (UnauthorizedAccessException) { }
              catch (ArgumentException) { } catch (NotSupportedException) { }
              catch (System.Security.SecurityException) { }
        }
        var draft = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(choices)));
        draft["revision"] = 1;
        if (model != null) draft["answerModel"] = model;
        // Keep an invalid selected choice unresolved; never silently turn it into skip.
        if (RetryFolder != null) draft["folderSelection"] = ControlJson.Obj("mode", "selected", "selectionId", RetryFolder.Id);
        return draft;
    }
    private static Dictionary<string, object> DraftChoices(Dictionary<string, object> saved)
    {
        // Nullable values are presentation only. Collect still requires the full strict contract.
        object value;
        saved.TryGetValue("displayName", out value);
        var name = SetupCatalogue.Text(value) && !String.IsNullOrWhiteSpace(value as string) ? value : null;
        saved.TryGetValue("slug", out value); var slug = SetupCatalogue.Slug(value) ? value : null;
        saved.TryGetValue("ocr", out value); var ocr = value is bool ? value : null;
        saved.TryGetValue("answerModel", out value);
        var model = ControlJson.Enum(value, "built-in", "paid-requested") ? value : null;
        saved.TryGetValue("folderSelection", out value); var selection = value as Dictionary<string, object>;
        if (selection != null) {
            object mode, id;
            selection.TryGetValue("mode", out mode); selection.TryGetValue("selectionId", out id);
            if (!(selection.Count == 1 && ControlJson.Enum(mode, "skip")) &&
                !(selection.Count == 2 && ControlJson.Enum(mode, "selected") && ControlJson.Id(id))) selection = null;
        }
        return ControlJson.Obj("schema", 2, "revision", 1, "displayName", name, "slug", slug,
            "ocr", ocr, "answerModel", model, "folderSelection", selection);
    }
    private Dictionary<string, object> ReadOnboardingDraft(string local)
    {
        try {
            var state = ReadRetryRecord(local, "FinancialBrainSetup", "onboarding-choices-v1.json");
            if (state == null) return null;
            ControlJson.Fields(state, "schema", "build", "choices", "folderPath", "folderIdentity", "checkpointDigest", "binding");
            var payload = state.Where(item => item.Key != "binding").ToDictionary(item => item.Key, item => item.Value, StringComparer.Ordinal);
            ControlJson.Require(ControlJson.Integer(state["schema"], 1, 1) && ControlJson.Build(state["build"]) &&
                Object.Equals(state["binding"], ControlJson.Binding(payload)) &&
                (state["checkpointDigest"] == null || ControlJson.Digest(state["checkpointDigest"])), "RETRY_DRAFT");
            ControlJson.Object(state["choices"]);
            return state;
        } catch (InvalidDataException) { RetryWarning = true; }
          catch (IOException) { RetryWarning = true; }
          catch (UnauthorizedAccessException) { RetryWarning = true; }
          catch (System.Security.SecurityException) { RetryWarning = true; }
          catch (System.Text.DecoderFallbackException) { RetryWarning = true; }
        return null;
    }
    private static Dictionary<string, object> ReadRetryRecord(string local, params string[] parts)
    {
        if (String.IsNullOrEmpty(local)) return null;
        ControlJson.Require(Path.IsPathRooted(local), "RETRY_ROOT");
        var parents = new Stack<DirectoryInfo>();
        for (var parent = new DirectoryInfo(local).Parent; parent != null; parent = parent.Parent) parents.Push(parent);
        foreach (var parent in parents) ControlJson.Require((File.GetAttributes(parent.FullName) &
            (FileAttributes.ReparsePoint | FileAttributes.Directory)) == FileAttributes.Directory, "RETRY_PATH");
        string path = local;
        for (int index = -1; index < parts.Length; index++) {
            if (index >= 0) path = Path.Combine(path, parts[index]);
            FileAttributes attributes;
            try { attributes = File.GetAttributes(path); }
            catch (FileNotFoundException) { return null; }
            catch (DirectoryNotFoundException) { return null; }
            ControlJson.Require((attributes & FileAttributes.ReparsePoint) == 0 &&
                ((attributes & FileAttributes.Directory) != 0) == (index < parts.Length - 1), "RETRY_PATH");
        }
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var reader = new StreamReader(stream, ControlJson.Utf8)) {
            ControlJson.Require(stream.Length <= 16384, "RETRY_SIZE");
            return ControlJson.Parse(reader.ReadToEnd());
        }
    }
    internal Dictionary<string, string> EngineEnvironment()
    {
        ControlJson.Require(Approved && Object.Equals(ReviewBinding, CalculateReviewBinding()), "CONTROL_REVIEW_REQUIRED");
        var result = new Dictionary<string, string>(StringComparer.Ordinal) {
            { "BRAIN_SETUP_CONTROL_RUN", Run }, { "BRAIN_SETUP_CONTROL_BUILD", build },
            { "BRAIN_SETUP_CONTROL_CATALOG", catalog },
            { "BRAIN_SETUP_SCOPE_DIGESTS", ControlJson.Utf8.GetString(ControlJson.Bytes(Scopes)) },
            { "BRAIN_SETUP_CHOICES", ControlJson.Utf8.GetString(ControlJson.Bytes(Choices)) },
            { "BRAIN_SETUP_APPROVED_REVIEW", ReviewBinding },
            { "BRAIN_SETUP_APPROVED_WELCOME", WelcomeBinding }
        };
        if (folder != null) result.Add("BRAIN_SETUP_FOLDER_SELECTION", ControlJson.Utf8.GetString(ControlJson.Bytes(
            ControlJson.Obj("selectionId", folder.Id, "path", folder.Path))));
        return result;
    }
}
