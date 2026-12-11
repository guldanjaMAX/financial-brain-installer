# Cloud Microsoft: owner app and Outlook connection

This is an offline-tested candidate for a deployed D1 Brain with migrations through
0099 and Workers Paid. Live Microsoft/Cloudflare acceptance remains required.
The owner uses their own single-tenant Entra app and Cloudflare Worker. Personal
Outlook.com accounts, OneDrive, SharePoint and shared calendars are outside this slice.

The mail source is `outlook`; the default-calendar source is `outlook-calendar`.
Both use provider kind `microsoft` and immutable IDs (`outlook:message:` and
`outlook:event:` respectively). It is separate from any older laptop `microsoft` source;
reconciling older imports requires an explicit reviewed handover. Do not run a
second writer against either source. No existing cursor is adopted or reset by setup.

1. Prepare the reviewed candidate on the intended Brain. Verify its exact
   workers.dev hostname, D1 migrations, Workers Paid plan and existing cron. Disable
   invocation logs, traces, Logpush and tail consumers that could record OAuth
   callback query strings. Never put authorization codes or tokens into a receipt.
2. Install Azure CLI separately if absent. After verifying callback logging is
   disabled, review the setup with
   `brain connect microsoft --cloud <manifest> --tenant <tenant GUID> --observability-reviewed --dry-run`.
   The tenant must be the exact owner Entra tenant GUID. The preview shows the
   redirect and delegated scopes without credentials, network or writes.
   `--observability-reviewed` records the operator's explicit logging review;
   it does not disable logging itself. Do not hand-edit the cloud Microsoft flags.
3. Run the same command without `--dry-run`. Setup saves the reviewed cloud flags
   through the daily-task transaction, preserving the existing task and its
   approved sources. The owner completes Azure CLI browser sign-in on the same
   computer, completes MFA, and selects the intended tenant. This bootstrap
   identity must be permitted to register apps through Microsoft Graph. If user
   app registration is disabled, an authorized tenant administrator runs setup.
   A tenant policy that blocks browser authorization or client secrets requires
   administrator action before proceeding. If the flags were already hand-edited
   and the task is stale, review its existing source scope and run
   `brain schedule <manifest> --install --all-configured` before retrying setup.
4. Setup creates a single-tenant web app with the exact Worker callback and only
   delegated User.Read, offline_access, Mail.Read and Calendars.Read. It saves the application
   object GUID in the manifest before creating a 24-month password. The client
   ID, client secret and random sealing key go to Worker secrets through the
   authenticated Cloudflare API. No secret is printed or stored in the manifest. Keep the saved object
   GUID: reruns verify that exact application and preserve established credentials.
   Partial secret writes stop for explicit custody repair; do not delete an app or
   rotate a seal key as an automatic retry. Setup checks secret names and app
   descriptors; the owner connection verifies the usable credential afterward.
5. An authorized tenant administrator opens the printed admin-consent link and
   grants the read-only permission. If the owner is that administrator, this is the
   same person. Otherwise forward that link to the firm's administrator. An admin
   consent return alone does not connect a mailbox or authorize an ingest.
6. At the Brain's normal web address, the owner signs in with their passkey and
   opens Access. Use its in-app Connect Microsoft button to open the task page;
   do not email a task-page deep link (the owner session is same-site only). The owner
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

Calendar consent is an addition to the existing cloud permission. An existing
mail-only grant keeps mail working and shows one line: "Reconnect Microsoft to
add calendar access. Existing records remain available." Reconnect with the same
work/school mailbox, granting Calendars.Read. For an existing app whose declared
permissions still list only mail, the tenant administrator must explicitly add the
delegated Calendars.Read permission to that exact app and approve it first. Setup
verifies the exact declared permission set; it does not silently rewrite an existing
app or rotate credentials. A token refresh cannot invent the missing scope.

The default-calendar reader uses `/me/calendarView/delta` and immutable occurrence
IDs. Its initial window is UTC midnight 30 days before through 90 days after the
current day. It follows opaque next links without rebuilding their query and stores
only event IDs, status observations and continuation metadata in the checkpoint.
A saved partial window finishes before the range rolls. Each later day's window
starts a fresh baseline. Full events use the same civil-time/date/provenance
conversion as the local Outlook connector; all-day events are reread in their
original recognized zone. An ambiguous or unknown civil date holds the checkpoint.

Cancellation and removal observations retain stored event text, chunks and vectors.
A first-seen cancellation keeps dated details when readable; an ID-only observation
is retained without inventing an event date, with missing details stated plainly.
An explicit cancellation says the meeting is not upcoming. An ID-only removal says
its current location or schedule is unknown, without claiming cancellation. A later
live event clears the retained status. A 410 restarts this calendar cursor without
resetting mail. After a rebaseline or range change, an unseen old event remains
historical with unverified current status until reread; absence never proves deletion.
A completed calendar window proves history only within that configured window;
it does not certify mailbox history or dates outside the window. A partial new
window clears that completion proof. A partial or failed calendar pass also leaves retained active schedules unverified
until the next complete pass. The existing data-derived confidence ceiling applies
internally to that retained schedule evidence. Owner answers keep the five-part contract and show missing
evidence in words, without confidence labels or percentages.

Each invocation uses the shared runner's limits: 2 delta pages per source, 10
canonical items per source, 50 provider requests per source, 100 total provider
requests, 200 metered D1 statements, 16 MiB response bytes and a 105-second admission
window. Responses, text and chunks have smaller per-item limits. Large messages
remain visible as incomplete rather than advancing the cursor. A covered round
schedules the next Outlook pass 24 hours later; unfinished work resumes on later
cron ticks. No browser or laptop is needed for those refreshes.

All attachment metadata, including inline attachments, is requested with `$select`
that excludes contentBytes. Attachment contents are missing. That omission is
stored in document metadata/text and shown as a coverage note. A completed
selected-folder pass is ready; this expected attachment limit is not a sync error.
Complete mailbox history and financial completeness cannot be inferred from it.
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

Calendar readiness is an offline candidate claim only. Before owner use, MAIN must
verify the Graph calendarView delta request/continuation contract and delegated
Calendars.Read permission descriptor against the official Microsoft Graph samples,
then prove consent, a fresh event, an edit, a cancellation, token refresh and a cited
answer through deployed cron with the laptop off. Check Access and Sources at
desktop and mobile widths on the host. No live or rendered-page proof is included
in the offline lane. The existing cloud Microsoft switch remains off by default.
