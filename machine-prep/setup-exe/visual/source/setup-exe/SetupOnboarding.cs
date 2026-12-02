using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

// The page uses the same prompt/reply lifecycle before the first engine process exists.
internal sealed class SetupOnboarding
{
    private static readonly Dictionary<string, string> Text = new Dictionary<string, string>(StringComparer.Ordinal) {
        { "welcome", "Install Node, Git and Claude Code and prepare the local skill, startup settings and PATH for a new Financial Brain." },
        { "choices", "Use these names, scanned PDF and folder choices, and install local guides for Setup." },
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
    internal bool Approved { get; private set; }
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
        if (question.Key == "choices.review" && reply.Action == "approve" &&
            !Object.Equals(ReviewBinding, CalculateReviewBinding())) throw new InvalidDataException("CONTROL_FOLDER_CHANGED");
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
    // Presentation only: restore choices, never approvals or provider capabilities.
    // The kit checkpoint supersedes the original page, including an in-flow model deferral.
    internal Dictionary<string, object> RetryDraft()
    {
        var choices = Choices;
        string path = folder == null ? null : folder.Path;
        string identity = null;
        RetryFolder = null;
        try {
            if (folder != null) identity = folder.Revalidate();
        } catch (InvalidDataException) { path = null; }
          catch (IOException) { path = null; }
          catch (UnauthorizedAccessException) { path = null; }
          catch (System.Security.SecurityException) { path = null; }
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        string model = null;
        try {
            var state = ReadRetryRecord(local, "FinancialBrainClient", "0436", "CREATE-STARTED.json");
            if (state != null) {
                ControlJson.Fields(state, "schema", "build", "arguments", "choices", "choicesDigest", "folderIdentity", "identity");
                ControlJson.Require(ControlJson.Integer(state["schema"], 2, 2) && Object.Equals(state["build"], build), "RETRY_STATE");
                var saved = ControlJson.Object(state["choices"]);
                SetupCatalogue.Choices(saved);
                var arguments = state["arguments"] as System.Collections.IList;
                var selected = ControlJson.Enum(ControlJson.Object(saved["folderSelection"])["mode"], "selected");
                ControlJson.Require(arguments != null && arguments.Count == (selected ? 7 : 5) &&
                    arguments.Cast<object>().All(value => value is string) && Object.Equals(arguments[0], "setup") &&
                    Object.Equals(arguments[1], Path.Combine(local, "FinancialBrainClient", "0436", "brain.manifest.json")) &&
                    Object.Equals(arguments[2], "--cloudflare-callback") && Object.Equals(arguments[3], "--cloudflare-account") &&
                    Object.Equals(arguments[4], "create") && (!selected || Object.Equals(arguments[5], "--path")) &&
                    (selected ? ControlJson.Digest(state["folderIdentity"]) : state["folderIdentity"] == null) &&
                    Object.Equals(state["choicesDigest"], ControlJson.Binding(ControlJson.Obj("schema", 2, "build", state["build"],
                        "revision", saved["revision"], "choices", saved, "folderIdentity", state["folderIdentity"]))), "RETRY_STATE");
                var owner = ControlJson.Object(state["identity"]);
                ControlJson.Fields(owner, "accountId", "manifestIdentity");
                ControlJson.Require((owner["accountId"] == null || ControlJson.Id(owner["accountId"])) &&
                    (owner["manifestIdentity"] == null || ControlJson.Digest(owner["manifestIdentity"])), "RETRY_STATE");
                choices = saved;
                path = selected ? (string)arguments[6] : null;
                identity = (string)state["folderIdentity"];
                // A deferred receipt is bound to this checkpoint, not another installation.
                try {
                    var answer = ReadRetryRecord(local, "FinancialBrainClient", "0436", "CLAUDE-ANSWERS-SETUP.json");
                    if (answer != null) {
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
        } catch (InvalidDataException) { return null; }
          catch (IOException) { return null; }
          catch (UnauthorizedAccessException) { return null; }
          catch (System.Security.SecurityException) { return null; }
          catch (System.Text.DecoderFallbackException) { return null; }
        if (choices == null) return null;
        SetupCatalogue.Choices(choices);
        if (path != null) {
            try {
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
    private static Dictionary<string, object> ReadRetryRecord(string local, params string[] parts)
    {
        if (String.IsNullOrEmpty(local)) return null;
        ControlJson.Require(Path.IsPathRooted(local), "RETRY_ROOT");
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
