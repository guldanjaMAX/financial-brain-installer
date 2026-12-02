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
    // A retry draft is presentation only. Never carry approvals, provider identity,
    // folder handles or paths into the new run; collect and review them again.
    internal Dictionary<string, object> RetryDraft()
    {
        if (Choices == null) return null;
        SetupCatalogue.Choices(Choices);
        return ControlJson.Obj("schema", 2, "revision", 1, "displayName", Choices["displayName"],
            "slug", Choices["slug"], "ocr", Choices["ocr"], "answerModel", Choices["answerModel"],
            "folderSelection", ControlJson.Obj("mode", "skip"));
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
