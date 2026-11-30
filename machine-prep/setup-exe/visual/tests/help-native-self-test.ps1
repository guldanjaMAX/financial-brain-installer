param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path (Resolve-Path $Root).Path 'source/setup-exe'
if (!(Test-Path -LiteralPath (Join-Path $source 'SetupHelp.cs'))) {
    'FAIL TARGET: native help delivery'
    exit 1
}
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Force -Path $Output
$harness=@'
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class HelpHarness
{
    private const string RoleAddress = "owner@example.invalid";
    private static int failures;
    private static void Check(string name, bool pass) {
        if (!pass) failures++;
        Console.WriteLine((pass ? "PASS " : "FAIL ") + name);
    }

    private sealed class FakeService : ISetupHelpTransport
    {
        internal int Called, Lookups, Delivered, EnvelopeChecks;
        internal bool Offline, LoseResponse, InvalidReceipt, Pending;
        internal string LastRequest;
        internal string Prohibited;
        internal bool SawProhibited;
        private byte[] receipt;
        public async Task<byte[]> SendAsync(string requestId, byte[] envelope, CancellationToken cancellation) {
            cancellation.ThrowIfCancellationRequested();
            await Task.Yield();
            Called++;
            LastRequest = requestId;
            var json = Encoding.UTF8.GetString(envelope);
            if (Prohibited != null && json.Contains(Prohibited)) SawProhibited = true;
            var note = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(json);
            if (envelope.Length > 4096 || note.Count != 9 || !Equals(note["schema"], 1) ||
                !Equals(note["requestId"], requestId) || !Equals(note["build"], "fixture-build") ||
                !Equals(note["replyTo"], RoleAddress) || !Equals(note["stage"], "launcher") ||
                !Equals(note["reasonCode"], "runtime-missing") || !Equals(note["checkpointClass"], "unknown") ||
                !Equals(note["noteVersion"], 1)) throw new IOException("FAKE_ENVELOPE");
            var platform = (Dictionary<string,object>)note["platform"];
            if (platform.Count != 3 || !Equals(platform["os"], "windows") || !Equals(platform["arch"], "x64") ||
                !(platform["build"] is int) || (int)platform["build"] < 17763) throw new IOException("FAKE_PLATFORM");
            EnvelopeChecks++;
            if (Offline) throw new IOException("FAKE_OFFLINE");
            if (!Pending) Delivered++;
            string body = new JavaScriptSerializer().Serialize(new {
                schema = 1, requestId = requestId, state = Pending ? "accepted" : "delivered",
                receiptId = Pending ? null : new string('4',32), acceptedAt = Pending ? null : "2026-01-01T00:00:00.000Z"
            });
            receipt = Encoding.UTF8.GetBytes(body);
            if (LoseResponse) throw new HelpDeliveryUnconfirmed();
            return InvalidReceipt ? Encoding.UTF8.GetBytes(body.Replace("\"schema\":1", "\"schema\":1,\"schema\":1")) : receipt;
        }
        public Task<byte[]> LookupAsync(string requestId, CancellationToken cancellation) {
            cancellation.ThrowIfCancellationRequested();
            Lookups++;
            return Task.FromResult(requestId == LastRequest && !Offline ? receipt : null);
        }
    }
    private static NativeHelpAction ActionFor(FakeService service) {
        return new NativeHelpAction(new SetupHelp(service), "fixture-build", "launcher", "runtime-missing", "unknown");
    }
    private static DeliveryReceipt Send(NativeHelpAction action, string address = RoleAddress, CancellationToken token = default(CancellationToken)) {
        return action.SendAsync(address, token).GetAwaiter().GetResult();
    }
    [STAThread]
    public static int Main() {
        // No desktop or message loop is used in this harness. The launcher installs the normal UI context at runtime.
        WindowsFormsSynchronizationContext.AutoInstall = false;
        using (var form = new Form()) {
            var original = new Panel();
            form.Controls.Add(original);
            NativeRecovery.AttachTo(form, "sdk-load-failed", new SetupHelp(new FakeService()), "fixture-build", true);
            var close = form.Controls.Find("RecoveryClose", true);
            Check("same_headless_form_native_panel_and_close_state", original.IsDisposed && form.Controls.Count == 1 &&
                !form.Visible && close.Length == 1 && !close[0].Enabled);
            NativeRecovery.EngineStopped(form);
            Check("native_panel_keeps_help_on_child_exit", close[0].Enabled && form.Controls.Count == 1 &&
                form.Controls.Find("RecoveryInstruction", true)[0].Text == NativeRecovery.Instruction("engine-exited"));
        }
        // Neither Node nor WebView is available to this harness; it shares the launcher button action.
        var references = Assembly.GetExecutingAssembly().GetReferencedAssemblies();
        Check("pretool_no_node_or_webview_reference", !references.Any(item => item.Name.IndexOf("WebView", StringComparison.OrdinalIgnoreCase) >= 0));
        var cancelledService = new FakeService();
        using (var cancelled = new CancellationTokenSource()) {
            cancelled.Cancel();
            var cancelledReceipt = Send(ActionFor(cancelledService), token: cancelled.Token);
            Check("cancelled_zero_sends", cancelledReceipt.State == "cancelled" && cancelledService.Called == 0 && cancelledService.Lookups == 0);
        }
        var offline = new FakeService { Offline = true };
        var offlineAction = ActionFor(offline);
        var unsent = Send(offlineAction);
        Check("offline_reaches_service_and_visibly_not_sent", offline.Called == 1 && offline.EnvelopeChecks == 1 &&
            offline.Delivered == 0 && unsent.State == "not-sent" && unsent.UserText.StartsWith("Not sent.", StringComparison.Ordinal));
        var wired = SetupHelp.ForBuild();
        var actual = typeof(SetupHelp).GetField("transport", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(wired);
        Check("production_build_has_pinned_help_intake", actual is PinnedHelpTransport);
        int posts = 0;
        bool validPost = false;
        var pinned = new PinnedHelpTransport((uri, bytes, token) => {
            ++posts;
            var json = new JavaScriptSerializer();
            var body = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes));
            validPost = uri.AbsoluteUri == "https://financialbrain.ai/api/help-intake" && body.Count == 7 &&
                Equals(body["schema_version"], 1) && Equals(body["reply_to"], RoleAddress) &&
                Equals(body["product_version"], "0.4.36") && Equals(body["platform"], "win32") &&
                Equals(body["summary"], "The check did not finish. Help is still needed.") &&
                Equals(body["reference_id"], "FB-5555-5555-5555-5555") &&
                ((string)body["note"]).Contains("Reason claude-checkup-failed.") &&
                !((string)body["note"]).Contains(RoleAddress);
            return Task.FromResult(Encoding.UTF8.GetBytes(json.Serialize(new { ok = true, reference_id = body["reference_id"] })));
        });
        var note = new HelpEnvelope(new string('5',32), RoleAddress, "0.4.36.2", "prepare", "claude-checkup-failed", "unknown", 1);
        var pinnedSender = new SetupHelp(pinned);
        var posted = pinnedSender.SendAsync(note, CancellationToken.None).GetAwaiter().GetResult();
        var postedAgain = pinnedSender.SendAsync(note, CancellationToken.None).GetAwaiter().GetResult();
        Check("pinned_contract_and_reference_acknowledgement", validPost && posted.State == "delivered" &&
            postedAgain.State == "delivered" && posts == 1);
        Check("copy_fallback_contains_only_reviewed_note_fields", note.CopyText.Contains(note.Note) &&
            note.CopyText.Contains(RoleAddress) && note.CopyText.Contains("FB-5555-5555-5555-5555"));
        int unknownPosts = 0;
        var wrong = new SetupHelp(new PinnedHelpTransport((uri, bytes, token) => {
            unknownPosts++;
            return Task.FromResult(Encoding.UTF8.GetBytes("{\"ok\":true,\"reference_id\":\"FB-FFFF-FFFF-FFFF-FFFF\"}"));
        }));
        Check("uncorrelated_intake_receipt_stays_uncertain_and_is_not_reposted",
            wrong.SendAsync(note, CancellationToken.None).GetAwaiter().GetResult().State == "pending" &&
            wrong.SendAsync(note, CancellationToken.None).GetAwaiter().GetResult().State == "pending" && unknownPosts == 1);
        using (var form = new Form()) {
            NativeRecovery.AttachTo(form, "engine-exited", pinnedSender, "0.4.36.2", false, null, RoleAddress);
            var address = (TextBox)form.Controls.Find("RecoveryReplyAddress", true).Single();
            Check("native_reply_field_has_label_border_prefill_and_manual_fallback",
                address.Text == RoleAddress && address.AccessibleName == "Where should we reply?" &&
                address.BorderStyle == BorderStyle.FixedSingle && form.Controls.Find("RecoveryCopy", true).Length == 1 &&
                form.Controls.Find("RecoveryNote", true).Length == 1);
        }

        var service = new FakeService();
        var action = ActionFor(service);
        var receipt = Send(action);
        var duplicate = Send(action);
        Check("idempotent_send_delivered_once", receipt.State == "delivered" && duplicate.RequestId == receipt.RequestId &&
            duplicate.ReceiptId == receipt.ReceiptId && service.Called == 1 && service.Delivered == 1 && service.EnvelopeChecks == 1);
        var concurrent = new FakeService();
        var concurrentAction = ActionFor(concurrent);
        var first = concurrentAction.SendAsync(RoleAddress, CancellationToken.None);
        var second = concurrentAction.SendAsync(RoleAddress, CancellationToken.None);
        Task.WaitAll(first, second);
        Check("concurrent_retry_same_request_single_delivery", first.Result.State == "delivered" &&
            second.Result.RequestId == first.Result.RequestId && concurrent.Delivered == 1);

        var lost = new FakeService { LoseResponse = true };
        var retry = ActionFor(lost);
        var unknown = Send(retry);
        var confirmed = Send(retry);
        Check("lost_ack_looks_up_same_request_no_duplicate", unknown.State == "pending" && confirmed.State == "delivered" &&
            unknown.RequestId == confirmed.RequestId && lost.Called == 1 && lost.Lookups == 1 && lost.Delivered == 1);
        var queued = new FakeService { Pending = true };
        var pending = Send(ActionFor(queued));
        Check("accepted_queued_is_unconfirmed", pending.State == "accepted" && queued.Called == 1 && queued.Delivered == 0 &&
            pending.UserText.StartsWith("Delivery is unconfirmed.", StringComparison.Ordinal));
        var malformed = new FakeService { InvalidReceipt = true };
        Check("malformed_receipt_never_claims_delivered", Send(ActionFor(malformed)).State == "pending" && malformed.Called == 1);

        string canary = "s" + "k" + "-" + new string('w', 22);
        var privacy = new FakeService { Prohibited = canary };
        var privateInput = Send(ActionFor(privacy), canary + "@example.invalid");
        string resultMessage = new JavaScriptSerializer().Serialize(new { state = privateInput.State, text = privateInput.UserText });
        Check("runtime_canary_validated_no_transport_page_or_diagnostic_echo", privateInput.State == "not-sent" &&
            privacy.Called == 0 && !privacy.SawProhibited && !resultMessage.Contains(canary));
        var validControl = Send(ActionFor(privacy));
        Check("ordinary_role_address_control_reaches_send", validControl.State == "delivered" &&
            privacy.Called == 1 && !privacy.SawProhibited && privacy.EnvelopeChecks == 1);

        var reused = new FakeService();
        var sender = new SetupHelp(reused);
        string id = new string('3',32);
        var accepted = new HelpEnvelope(id, RoleAddress, "fixture-build", "launcher", "runtime-missing", "unknown", 1);
        var changed = new HelpEnvelope(id, "reviewer@example.invalid", "fixture-build", "launcher", "runtime-missing", "unknown", 1);
        var firstUse = NativeHelpAction.SendAsync(sender, accepted, CancellationToken.None).GetAwaiter().GetResult();
        var changedUse = NativeHelpAction.SendAsync(sender, changed, CancellationToken.None).GetAwaiter().GetResult();
        Check("same_request_changed_note_rejected_without_send", firstUse.State == "delivered" &&
            changedUse.State == "not-sent" && reused.Called == 1 && reused.Lookups == 0);
        return failures == 0 ? 0 : 1;
    }
}
'@
$fixtureCs=Join-Path $Output 'help-harness.cs'
$exe=Join-Path $Output 'help-harness.exe'
[IO.File]::WriteAllText($fixtureCs,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sources=@('SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$global:LASTEXITCODE=0
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixtureCs @sources
if ($global:LASTEXITCODE -ne 0) { throw 'FIXTURE_COMPILE' }
$global:LASTEXITCODE=0
& $exe
exit $global:LASTEXITCODE

