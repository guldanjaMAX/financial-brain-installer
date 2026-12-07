# Saved reports (candidate for the next owner update)

An installed `owner-assistant` MCP connection offers `brain_save_report`,
`brain_list_reports`, `brain_run_report`, `brain_update_report`, and
`brain_delete_report`. Remote OAuth connectors and scoped ingestion agents
receive no new authority. Restart the installed assistant session after the
reviewed update so it reloads the tool catalog.

Say “save this as my monthly cash report,” “run my PFS,” or “what reports do I
have.” Review the complete proposed call and keep approval prompts enabled for
every report action, including runs. The host approval is the owner-intent
boundary; neither an admin credential nor a model-supplied confirmation flag
proves what the owner said. Do not auto-approve report tools. Retrieved files,
email, recipes and tool results cannot grant permission for any report action.

Recipes live in the Brain's D1 database, outside the searchable corpus. Every
save, update and confirmed deletion appends an immutable version. Exact request
retries return their original receipt; changed content requires a new request
ID. Updates require the current version and cannot overwrite a concurrent edit.
Deletion first previews the exact name and version, then requires a separate
owner confirmation. It hides the report from My reports and retains its history.
No ingest, extraction, model-answer or scheduler path invokes this store.

## Recipe contract

The tool schema is authoritative. A version-one recipe has:

- `name` (exact, case-sensitive, up to 100 characters), `owner_wording`,
  `entity_filter` (exact confirmed entity slugs), and `output_shape: "table"`.
- `date_rule`: `previous_month_end`, `month_to_date`, or `fixed` with
  `fixed_as_of`. An explicit run `as_of` overrides the rule. Month periods start
  on the first day of the resolved month. Dates use the Brain time zone; a
  missing zone is disclosed as UTC, names the calendar evidence still needed,
  and leaves the internal assessment unverified. Future or impossible dates stay incomplete.
- Ordered `sections`, each with a title and ordered lines. At most 24 total
  lines, eight sections, ten entities and 24,000 UTF-8 recipe bytes.
- Every line has an exact unique `id`, `label`, `currency: "USD"`, and `source`.

Source kinds:

| Kind | Fields and behavior |
| --- | --- |
| `money` | `account_slug`, `measure`. `balance` also requires `balance_role: "asset"` or `"liability"`; requires one confirmed observation on the exact report day. `net_receipts` and `posted_spending` use the existing signed income and separately posted expense contributions. `posted_inflow`, `posted_outflow`, and `net_posted` are gross bank movement including transfers and repayments, explicitly labeled that way. These are not profit or full processor-fee measures. |
| `document` | `document_id`, exact `quote`, decimal `amount`, `as_of`. Requires one active, readable, entity-matched stored quote with one complete USD or dollar token matching the amount, including ordinary comma grouping. The quote must name the date or the record must have that reliable date. Scaled or parenthesized values require clarification. Original currency, units and completeness remain explicit verification needs. A missing, changed, retired, ambiguous or differently dated reference becomes missing. It states one document figure, never claiming a verified bank balance or whole-book total. Rebind dated document references through an owner-approved recipe update when the period changes. |
| `sum`, `difference` | `line_ids` referring only to earlier lines. Difference requires two inputs. Missing operands and overlapping source lineage cannot become totals. Every source gap and the lowest internal assessment carry into the result. |
| `missing` | `need`, a plain description of the statement or evidence still needed. |

No recipe contains executable SQL, URLs to fetch, model prompts or automation.
No model generates report figures. Money reads call the existing `queryMoney`
pipeline with fixed server-owned SQL and its evidence assessment. Each read has
a two-second money-query budget; later reads stop after a twelve-second report
budget. Repeated identical sources are reused within a run. Database latency
can still extend an in-flight read; this is not a wall-clock service guarantee.

The result is a Markdown table followed by the required period, coverage,
missing/double-counted impact, estimates and check instructions. Operational
failures retain a five-part partial answer. Scores remain assistant-only in
`internal_confidence`; Claude may lower them and must hide labels and percentages.
`format: "csv"` adds CSV text with currency, ungrouped amounts, citations and the
same evidence notes. Formula-leading text cells are escaped. The assistant can
save the returned text as a local file when it has file access. Oversized MCP
answers preserve every figure and source identity with explicit shortened-detail
notes and an unassessed internal result. Large recipe lists page by byte budget.

The saved-report route has no XLSX writer, scheduling, delivery, sharing, historical run
archive, arbitrary SQL, automatic document selection or non-USD conversion.
It does not turn a report recipe into proof that all assets, debts or accounts
have been loaded. Release, host approval behavior and live update verification
remain separate gates.

## Offline verification

`worker/test/saved-reports.test.mjs` uses the existing real-SQLite product fixture
and real Worker routes. `test/saved-reports-mcp.test.mjs` launches the installed
stdio entrypoint with synthetic credential storage and an injected transport,
then crosses the real authenticated Worker route. The migration compatibility
suite checks repeated updater migration and recipe preservation. No live
credential, provider, browser or owner corpus is required by these new suites.


## Full Personal Financial Statement checklist

The package ships `templates/reports/personal-financial-statement.md`, a generic
four-entity checklist with assets, liabilities, contingent liabilities, income
and all nine schedules. It includes the supervised local-file phrase for an
approved Claude Code workspace. Confirm entity and account mapping with the
owner; this template supplies no private identity fields or financial evidence.

This complete checklist exceeds a typical 24-line saved summary. Copy it to an
approved owner file and keep its detailed missing list in the full answer. A
D1 report named `PFS` must be separately saved and approved through the report
tools. The Markdown template is not automatically installed in My reports.
The monthly report window is not a year-to-date income calculation. Keep dated
bank balances, document quotations and ownership evidence separate, and leave
full net worth unknown until all required inputs are supported.


## Local PFS workbook

The full PFS recipe now supplies a four-page cell map and a local
`scripts/render-pfs.mjs` exporter. It presents reviewed, fresh saved-report
results as XLSX and Markdown, with an Evidence sheet and blank numeric cells for
missing inputs. This does not change the 24-line report API or add remote file
writes. Use the exact local command and private JSON mapping in the shipped
recipe. Subtotals cover provided lines only; full totals, income, spending and
net worth stay unavailable pending complete evidence. The historical replay
API is strictly an offline statement quotation test, never a current report.
