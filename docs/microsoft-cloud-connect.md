# Cloud Microsoft: owner app and Outlook connection

This is an offline-tested candidate for a deployed D1 Brain with migrations through
0098 and Workers Paid. Live Microsoft/Cloudflare acceptance remains required.
The owner uses their own single-tenant Entra app and Cloudflare Worker. Personal
Outlook.com accounts, OneDrive, SharePoint and calendars are outside this slice.

The source is named `outlook`, with provider kind `microsoft` and immutable
`outlook:message:` IDs. It is separate from any older laptop `microsoft` source;
reconciling older imports requires an explicit reviewed handover. Do not run a
second writer against this source. No existing cursor is adopted or reset by setup.

1. Prepare the reviewed candidate on the intended Brain. Verify its exact
   workers.dev hostname, D1 migrations, Workers Paid plan and existing cron. Disable
   invocation logs, traces, Logpush and tail consumers that could record OAuth
   callback query strings. Never put authorization codes or tokens into a receipt.
2. In the private manifest set `operations.cloud_microsoft_enabled` and
   `operations.cloud_microsoft_observability_reviewed` to `true`, and set
   `operations.cloud_microsoft_tenant_id` to the exact owner Entra tenant GUID.
   Install Azure CLI separately if absent. Run
   `brain connect microsoft --cloud <manifest> --dry-run` to review the exact
   redirect and delegated scopes without credentials, network or writes.
3. Run `brain connect microsoft --cloud <manifest>`. The owner signs in at the
   Microsoft device-code URL shown by Azure CLI, completes MFA, and selects the
   intended tenant. This bootstrap identity must be permitted to register apps
   through Microsoft Graph. If user app registration is disabled, an authorized
   tenant administrator runs setup. A tenant policy that blocks device-code
   authorization or client secrets requires administrator action before proceeding.
4. Setup creates a single-tenant web app with the exact Worker callback and only
   delegated User.Read, offline_access and Mail.Read. It saves the application
   object GUID in the manifest before creating a 24-month password. The client
   ID, client secret and random sealing key go to Worker secrets through Wrangler
   stdin. No secret is printed or stored in the manifest. Keep the saved object
   GUID: reruns verify that exact application and preserve established credentials.
   Partial secret writes stop for explicit custody repair; do not delete an app or
   rotate a seal key as an automatic retry. Setup checks secret names and app
   descriptors; the owner connection verifies the usable credential afterward.
5. An authorized tenant administrator opens the printed admin-consent link and
   grants the read-only permission. If the owner is that administrator, this is the
   same person. Otherwise forward that link to the firm's administrator. An admin
   consent return alone does not connect a mailbox or authorize an ingest.
6. In the Brain, the owner signs in with their passkey, opens Access > Microsoft,
   clicks Connect Microsoft, selects the intended work/school mailbox, completes
   MFA and grants consent if prompted. The callback uses PKCE, one-time state and
   a browser cookie. Returning to the task page enables the exact verified mailbox
   automatically; Enable Outlook refresh is also available as an explicit retry.

Check status and Sources independently. A connected account proves a stored grant,
not complete history or an empty mailbox. Inbox, Sent Items and Archive are read
with per-folder delta links. Initial delta enumeration is resumable, but complete
mailbox/history certification and other folders are not implemented. Missing or
inaccessible folders remain incomplete. A 410 rebaselines only the affected folder;
retained documents are not deleted. Duplicate reads upsert the same canonical D1
record and derived vector outbox through the existing lease/epoch boundary.

Each invocation uses the shared runner's limits: 2 delta pages per source, 10
canonical items per source, 50 provider requests per source, 100 total provider
requests, 200 metered D1 statements, 16 MiB response bytes and a 105-second admission
window. Responses, text and chunks have smaller per-item limits. Large messages
remain visible as incomplete rather than advancing the cursor. A covered round
schedules the next Outlook pass 24 hours later; unfinished work resumes on later
cron ticks. No browser or laptop is needed for those refreshes.

All attachment metadata, including inline attachments, is requested with `$select`
that excludes contentBytes. Attachment contents are missing. That omission is
stored in document metadata/text and remains an incomplete Sources status, even
after a selected-folder pass. Financial completeness cannot be inferred from it.
Provider removals retain evidence and add a provider-status record. Owner removals
are respected. The connector never sends mail or deletes provider content.

Revocation, invalid_grant and claims challenges clear the grant and show
**Reconnect Microsoft**. An invalid/expired client secret instead asks the installer
to renew the credential. Transient failures remain visible in Sources; Retry-After
is stored before the source lease is released. Three failed attempts hold the
source. After resolving the issue, the owner can use Resume Outlook refresh on the
task page without changing its cursor. Disconnect removes the sealed cloud grant;
stored documents remain answerable. A different mailbox cannot inherit the old
mailbox's cursor and requires a separately reviewed source handover.

Before the 24-month credential expiry, the installer must add a replacement secret
on that same Entra application, put it into the Worker's MICROSOFT_CLIENT_SECRET
secret without printing it, prove consent/refresh, then retire the old credential.
Automatic rotation and certificate-only tenants are not implemented in this slice.
The sealing key must be preserved for existing encrypted grants.
