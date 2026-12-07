# Cloud Google: installer preparation and owner connection

This procedure is for a deployed D1 Brain with the cloud migrations through 0085,
a working owner passkey and the existing scheduled runner. It is a staged flow;
real Google, mobile and joined-answer acceptance remain separate field checks.

**Installer, once per owner project**

1. In the owner's Google Cloud project, enable Gmail API and Google Drive API.
   Enable Google Calendar API for a reviewed Calendar source.
   Configure the OAuth consent screen for that owner. Create an OAuth client of
   type **Web application**. Add exactly
   `https://<brain-host>/api/oauth/google/callback` as its authorized redirect URI.
   Use the deployed Brain hostname, without another callback, query or fragment.
   The owner flow requests Gmail and Drive read-only. A reviewed Calendar plan
   also requests Calendar events read-only. An External app in Testing
   needs the owner as a test user; its grant can expire after seven days. Review
   Google's publishing/verification requirements before promising ongoing use.
2. Stop and verify all older local/daily/Drive refresh tasks for the selected
   sources, and wait for in-flight writers to finish. Review the exact Drive
   folder roots and exclusions. Existing Drive cursor conversion is held; do not
   reset an old cursor. Gmail needs a complete, reviewed baseline for the exact
   mailbox and date floor, with its retained `history_id` checkpoint. The existing
   laptop ingest path keeps this checkpoint privately; a present D1 marker must
   agree. Never substitute today's profile marker for an unread mailbox. A fresh
   Gmail mailbox has no cloud baseline loader in this path and remains missing.
3. In the private manifest set `operations.cloud_google_enabled: true`. Disable
   callback invocation logging, traces, Logpush and tails, then set
   `operations.cloud_google_observability_reviewed: true`. Stage only reviewed
   sources in `operations.cloud_google_sources` (omit an unprepared source):

   ```json
   { "gmail": { "mailbox": "owner@example.invalid", "history_id": "123",
       "since": null, "baseline_reviewed": true, "writers_quiescent": true },
     "drive": { "scope": { "root_folder_ids": ["reviewed-folder"],
       "exclude_file_ids": [] }, "writers_quiescent": true },
     "calendar": { "scope": { "id": "primary", "key": "primary",
       "account": "owner@example.invalid", "since": "2026-01-01T00:00:00.000Z" },
       "writers_quiescent": true } }
   ```

   Replace synthetic values privately. Enable the corresponding `corpora` entry;
   Gmail `since` and Drive scope must match the manifest exactly. A retained Gmail
   source must have a ready baseline receipt. Unsupported Drive exclusions remain
   held. The switches attest completed review; they do not stop tasks themselves.
   Calendar covers one reviewed calendar in the standard `calendar` source. The
   calendar ID and stable key must match its retained events, and the account
   must match the Google account receiving consent. The Worker lists the reviewed
   window from `since` and saves its own provider checkpoint. A cancellation keeps
   the stored text and marks the event cancelled.
4. Have the owner's secret manager inject `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET` into the installer's environment, then run
   `brain connect google --cloud <manifest>`. Never put values in argv, chat,
   source, shell history or logs. The command uses the manifest's Cloudflare
   custody, writes four secrets through Wrangler stdin, creates a random 32-byte
   seal key only on first configuration, patches the reviewed vars and reads
   back names/settings. It never opens a browser or contacts Google. Existing
   secret values are preserved; a partial inventory needs installer custody
   repair. Repeated configuration does not rotate the seal key. Dashboard changes
   to an existing client or callback need separate review; secret-name readback
   cannot verify existing secret values.

After a settled Drive connection, an updated reviewed plan may add folder IDs
while keeping its existing roots and exclusions. The next managed refresh walks
the new folders and keeps the saved change cursor and indexed copies. Existing
Google consent remains in use.

**Owner**

Open the printed Brain link, sign in with your passkey, and choose **Access >
Google**, then **Connect Google**. Choose the reviewed Google account and approve
read-only access. The clean return page takes you back to Google settings; the
page enables prepared sources through the owner session and reads back status.
For an existing Gmail and Drive grant, choose **Update Google access** when the
reviewed Calendar source is added. The same Google account must approve the
expanded grant to preserve the existing source checkpoints.
If automatic return is blocked, use its Return link. If browser storage is blocked,
choose **Enable reviewed sources** after consent. **Check status** retries a read;
**Disconnect Google** removes the sealed cloud grant and leaves stored records.

“Connected” proves consent. “Cloud refresh enabled” proves enrollment, not a full
import or fresh answers. Review Sources after the scheduled refresh. Missing Gmail
baseline, unsupported files, attachments, expired history, removal decisions or
unverified Drive cursor conversion stay visible and need their existing recovery
path. Keep the cloud ownership integration enabled when returning to laptop work;
turning the switch off alone does not transfer source ownership.
After an explicit Calendar return, daily refresh uses the retained checkpoint
with the matching Calendar selection and a local Google grant for Calendar and
Gmail read-only. Gmail profile access verifies the selected Google account.

Drive reconnects require migration 0094.
Each source retains Google's stable Drive user permission ID and its accepted
grant generation. Email addresses are display information only. A different
account cannot replace that Drive's connection; Access > Google explains the
mismatch and asks for the original account. Same-account reconnects retain folder
selection and checkpoints, including the companion Gmail checkpoint in a combined
prepared plan. Disconnecting keeps source ownership as well as stored records.

An older cloud grant can establish its own Drive identity before reconnect. If
that original grant cannot be read or renewed, the source stays unchanged and
asks for the original connection; a newly selected grant cannot prove who owned
old progress. Ordinary local ingestion records the same identity on the Brain
before changing a checkpoint, so another computer cannot relabel a named source.
Returned managed sources use the existing fenced laptop bridge. This does not
add a multi-account Google connection manager.
