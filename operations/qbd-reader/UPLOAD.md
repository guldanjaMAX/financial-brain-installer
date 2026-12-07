# QuickBooks Desktop report upload

Use the sender in the approved Windows user session that can read the private
report spool. The Brain CLI and Worker can run elsewhere. The sender requires
Node 22 or later and Windows PowerShell. Run it against one company per grant.

## Provision on the owner's computer

1. Register the approved report source as `upload` or `custom_api` on the
   intended Brain. Use the company-to-source map to choose its exact source
   type, report ID prefix, client label and entity slug.
2. Use the existing grant command with `--can source_ingest`, `--source`,
   `--id-prefix`, `--client-label`, `--entity` and a short future `--until`.
   Use a dedicated prefix of the form `<company-id>/report/`. The grant is
   scoped to that Brain's credential database and the four binding fields.
3. Install the once-shown grant directly into the destination Windows user's
   Credential Manager as the password of a Generic Credential. The owner's
   administrative access stays on the owner's computer. Use `brain grants`
   with the manifest and `--revoke <grant-id>` to revoke the upload grant.
   Rotation uses a replacement grant for the same binding. Confirm a new
   delivery, then revoke the old grant and remove its Windows entry.

## Prepare and send a batch

Keep the configuration and report batches in the sender's private, local
spool. The configuration is JSON with these fields.

| Field | Value |
| --- | --- |
| `brainOrigin` | The approved exact HTTPS origin, without a path or trailing slash |
| `credentialTarget` | Local Credential Manager reference, set only in this private config |
| `binding` | `source_type`, `source_id_prefix`, `client_label`, and `entity_slug` exactly as granted |

After verifying the company and capture, the capture or report-pack adapter
publishes a finalized UTF-8 `{ "docs": [...] }` file atomically. Its entries
use the existing Brain ingest-envelope schema. Set each `source_type` to the
mapped report source and each `source_id` to the granted prefix plus the report
key. The key uses slash-separated segments of letters, digits, dots, underscores
and hyphens, each starting with a letter or digit. Set `metadata.client_name`
and `metadata.entity_slug` to the mapped values. Include report period, basis,
currency, scale, revision and cell or page locations when verified by the
producer. Use false for the transport reliability flags. Supply only report
envelopes, with original files and the rest of the capture retained separately.
The scoped route expects no original-byte, lineage or part attestations.

Set `$configPath` and `$batchPath` to the two private filenames in the
sender's Windows session.

```powershell
node operations/source-ingest.mjs "$configPath" "$batchPath"
```

For a completed daily reader capture, the sender can prepare the report
envelope directly from the protected copy of `quickbooks-vendor-closing.md`.
Use the reader company ID as the grant's entity slug and prefix stem. Keep a
fixed copy of the exact capture when retrying an unconfirmed receipt.

```powershell
node operations/source-ingest.mjs "$configPath" --capture "$capturePath"
```

Each request carries at most 50 distinct report keys and at most 1,048,576
UTF-8 bytes after revision IDs are added. The Worker also enforces its D1
statement budget. For a batch over budget, submit smaller batches from the same
finalized report pack. The sender appends a SHA-256 of each canonical envelope
to the report ID. This lets identical retry calls resolve to the same D1
document UID and lets corrected reports retain separate evidence. The
report-pack integration advances its current revision after verifying all
required delivery receipts. The exported `prepareSourceReports` function
provides the exact IDs that the pack can use for citations.

The sender reports aggregate counts after validating every receipt. Keep the
same finalized batch after a timeout or unconfirmed receipt, and rerun that
batch. Inspect the Brain and source binding or grant status after a denial.
Confirmed upload is the D1 delivery checkpoint. Verify indexing, reconciliation
and the cited owner answer independently before relying on freshness.
