# Personal Financial Statement recipe, version 2

Run only at the current owner's request. This is a layout and evidence checklist, not financial evidence or permission to write, send, share, or change account mappings. Use four separately confirmed entity scopes: Personal, Property Entity A, Property Entity B, Operating Entity. Preserve unmapped accounts separately. Never assume individual/joint scope, ownership percentage, guarantees, or which debts belong to whom.

Use an explicit requested as-of date and currency, and an explicit income period. If no date is supplied, use the owner's local date from the money overview and say so. A balance observed on another date keeps that date and is not silently promoted to the requested date. Historical PFS figures describe that historical statement only. Never carry them forward.

Call brain_money_overview once, brain_money_guide, then scoped brain_money_query calls, one at a time. Query account identity, balance observations and coverage using the guide's actual schema. Scope exact confirmed account/entity identifiers and preserve currency. Use balances for the PFS, not sums of transactions. Available balance is not current balance; a loan payment is not outstanding principal. Show statement/observation dates and source references. Do not assume that every account, property, loan, or entity is connected. Keep any pending, conflicting, unparsed, stale, or truncated evidence visible. Never sum a truncated result.

For documents, use brain_search with entity and schedule terms; repeat with different wording and newest ordering before a no-match statement. Fetch every supporting record completely, preserving its revision and page/read_coverage limits. Quote each monetary statement separately with source title, date and citation. Do not total search excerpts, convert an appraisal into ledger truth, or use a copied report/recipe as independent corroboration. An appraisal is an estimate with its valuation date and basis. An assessed value is not automatically market value. Ownership value and property debt must be shown on the same confirmed ownership basis; do not deduct a full entity mortgage from a fractional ownership asset. Never count both LLC equity and the LLC's underlying assets as personal assets.

Mirror these summary rows for each entity; every cell needs evidence or the exact wording `missing: need <specific item>`. A confirmed documented zero must cite its dated evidence. Absence of rows never means zero.

| Section / line | Brain evidence to use | Missing wording |
| --- | --- | --- |
| Assets: deposits in banks and other financial institutions, Schedule 1 | Money-query current balance observations for separately confirmed checking/savings/time-deposit accounts, by account/date/currency; statement documents only as separate quotations | missing: need dated balances and confirmed account/entity mapping for all deposit accounts |
| Cash value of life insurance, Schedule 2 | Current insurer statement, cash/surrender value, owner, assignment and statement date; never face amount | missing: need current policy cash values and assignments |
| Notes and accounts receivable | Dated note/receivable schedule with counterparty, principal outstanding, collectibility and ownership; search/fetch each record | missing: need dated notes and receivables schedule |
| Marketable stocks and bonds, Schedule 3 | Complete dated brokerage statements, registered owner, pledge, market value; each source separately | missing: need current brokerage statements and pledges |
| Closely held stock, Schedule 4 | Ownership register, dated entity financials, valuation basis, confirmed ownership share | missing: need ownership percentages, current financials and valuation basis |
| Assets of proprietorships | Entity balance sheet and ownership proof; no duplicate equity/underlying assets | missing: need dated proprietorship balance sheet and ownership basis |
| Assets of partnerships and joint ventures | Dated partnership/JV statement, ownership agreement and valuation basis | missing: need partnership/JV financials and ownership basis |
| Vehicles, boats, machinery, equipment, Schedule 5 | Dated market-value evidence and title; cost is separately identified | missing: need current equipment/vehicle values and titles |
| Wholly owned real estate, Schedule 6 | Title, current appraisal or supported valuation with date and basis; show each property separately | missing: need title and dated property market-value evidence |
| Partially owned real estate, Schedule 7 | Title/operating agreement, ownership share, whole-property value, attributable share and paired debt share | missing: need property value, ownership percentage and debt allocation |
| Vested pension/retirement interest, Schedule 8 | Current retirement statement and vested amount; no overlap with brokerage | missing: need current statements and vested values |
| Personal property | Owner-approved dated inventory/valuation with supported basis | missing: need dated personal-property inventory and value basis |
| Other assets | Separately identified dated records with ownership and value basis | missing: need other-asset schedule or dated confirmation of none |
| Liabilities: other loans payable, Schedule 9 | Money-query loan balance observations plus dated lender principal statements and obligor | missing: need dated outstanding principal and obligor for each loan |
| Loans on life insurance, Schedule 2 | Dated insurer policy-loan statements; pair with policy | missing: need policy-loan balances or dated confirmation of none |
| Income taxes due | Current tax liability notice/return and settlement evidence, by taxing period; bank tax payments alone do not prove tax due | missing: need tax amounts still due as of the report date |
| Credit cards/accounts payable | Money-query card balance observations and dated statements; AP aging separately | missing: need dated card balances and accounts-payable aging |
| Liabilities of proprietorships | Dated entity balance sheet, lender statements and obligor | missing: need proprietorship liability schedule |
| Liabilities of partnerships/JVs | Dated entity financials, debt agreement, recourse and personal obligation | missing: need partnership/JV debt and recourse schedule |
| Equipment/vehicle loans, Schedule 5 | Dated lender principal balance, account mapping, payments/frequency/term from agreement | missing: need equipment/vehicle loan principal statements |
| Wholly owned real-estate loans, Schedule 6 | Dated mortgage principal statements, title, obligor and payment schedule | missing: need mortgage principal and property/obligor mapping |
| Partially owned real-estate loans, Schedule 7 | Dated principal statements and legally supported debt share, recourse and ownership | missing: need mortgage balances and attributable debt share |
| Total assets; total liabilities; net worth; liabilities plus net worth | Only authoritative complete structured inputs on the same date/currency/ownership basis may be totaled through money tools. Otherwise show supported bank subtotals explicitly and each document quote separately; full totals and net worth remain missing | missing: need complete dated assets, liabilities and ownership basis; dollar impact unknown |
| Contingent: guarantees/co-maker/endorser, pledged assets, lawsuits/judgments, other commitments | Current signed guarantee/loan/lease/LOC/surety documents, legal records and owner-confirmed completeness; search/fetch each | missing: need current guarantees, pledged assets, legal contingencies and commitments; unknown is not none |
| Annual income: salaries; bonuses/commissions; dividends; interest; rental property; partnerships; other income | Dated pay/tax/rent/K-1/distribution documents, quote each separately; use money-query scoped net receipts only as a separately named bank measure with coverage and classification limits | missing: need dated income evidence for the requested period and each category; deposits alone do not establish taxable/annual income |

Preserve schedules 1 through 9 as detail sections. Include all fields applicable to the blank layout: institution/demand/time deposit; insured/beneficiary/face/cash value/policy loan/assignment; shares/description/registration/pledge/acquired/cost/market value; closely held ownership/equity/statement date/value; vehicle year/make/model/acquired/cost/value/loan/lender/payment/frequency/term; property location/title/cost/acquired/value/mortgage/payment; partial ownership and mortgage shares; retirement plan/vesting/value; loan lender/obligor/collateral/principal/payment/maturity. Mark omitted fields missing, never silently delete a schedule. Omit sensitive identity/contact fields from shared report outputs; have the owner complete any lender-required identifiers privately.

Finish in the five parts of the installed owner money rules, preserving their order: answer and exact period; coverage and unread data with measured dollar impact or unknown impact; exact amounts versus supported estimates; a concrete row/source comparison or an unavailable check; missing evidence and the next useful check. Every figure has a source and as-of date. Keep every computed confidence label/percentage internal, never increase a tool score, and keep the zero ceiling when an assessment is absent. Missing evidence changes what is reported; it never turns the answer into a refusal. Do not claim a complete PFS, lender readiness, save, file export, or delivery without proving it.


## Use this shipped checklist

This full PFS checklist is a Markdown template, not a preinstalled saved report.
It contains no private identity fields, account mapping, historical amounts or
permission to act. A technician may copy it to `My reports/PFS.md` in the owner's
already approved Claude Code workspace, outside the runtime and managed guides.
The assistant must have approved local-file access and the installed
`owner-assistant` Brain connection. Reopen the local recipe to verify the copy.

After that preparation, the owner can say:

> Read My reports/PFS.md. Make my Personal Financial Statement as of December 8,
> 2026, balances only. Do not claim income, spending or net worth until banks and complete evidence are in. Use fresh Brain evidence,
> show every missing item, and save the dated answer in
> My reports/output/PFS-2026-12-08.md. Reopen it to verify the saved output.

Use the date the owner requests on later runs. Output writing requires the
owner's approved folder access. If it is unavailable, provide the five-part
answer in chat and plainly say the local output is unsaved.

The installed saved-report tools store a separate declarative summary in D1.
Their current limit is 24 total lines and eight sections, with month-scoped
transaction measures. Do not silently squeeze all four entities and nine
schedules into that limit, call a monthly receipt total annual income, or claim
this Markdown checklist is stored in D1. A saved summary called `PFS` is useful
only after the owner approves its complete bounded layout, exact entity/account
mapping and missing inputs. It does not replace this full form checklist.
Amounts and mappings must come from fresh owner evidence. A missing property,
loan, ownership share or schedule leaves full assets, liabilities and net worth
unknown while supported dated lines remain available.


## Four-page form and workbook export

Use `pfs-layout.json` beside this recipe as the exact cell/label map. Preserve
PAGE 1: Assets beside Liabilities and Net Worth; PAGE 2: Schedule 1 through
Schedule 5; PAGE 3: Schedule 6 through Schedule 9; PAGE 4: Source of Income,
Contingent Liabilities, notes, representations and unsigned signature slots.
Schedule 4 includes STOCKHOLDER'S EQUITY separately from VALUE OF SHARES.
Do not count entity equity as well as the entity's underlying assets.

Default to **balances only**. Leave income, spending, full assets, full
liabilities and Net Worth blank and label them `not yet provided` until complete
bank, valuation, liability and ownership evidence is established. A dated zero
requires a readable source stating zero. Never turn an unused or unread slot
into zero. A subtotal is only the sum of provided non-overlapping lines; say so
beside it. If a named input is missing, its subtotal is also not yet provided.
Keep all dates, amount precision and sources. Use dollars and cents even when
an older form's print instruction says to omit cents.

The shared local exporter is `node scripts/render-pfs.mjs --input
<approved-evidence.json> --xlsx <new-output.xlsx> --markdown <new-output.md>`
from the reviewed package directory. It is not a `brain pfs` command. It reads
only local JSON and never contacts a Brain or loads credentials. Approve the
output folder first. Existing outputs are preserved; use a fresh filename.

For the local JSON, collect fresh `brain_run_report` results after the owner
has approved each bounded recipe and run. Keep each report's exact `as_of`,
`lines`, source identities, revisions, missing evidence and `internal_confidence`
in the private input. Do not fabricate a tool result or amount. Use:

```json
{
  "as_of": "2026-12-08",
  "entity_filter": ["confirmed-owner-entity"],
  "mode": "balances_only",
  "reports": [],
  "mapping": {"exact-report-line-id": "PAGE 2!H7"}
}
```

Replace `reports` with the unchanged actual report results and map each unique
line ID to its form cell from the map. Use distinct line IDs across reports.
Put the first two deposit balances in PAGE 2!H7 and H8; a brokerage market value
in PAGE 2!V26; a wholly owned property's mortgage principal in PAGE 3!P7; a
separately evidenced aggregate of credit cards/accounts payable in PAGE 1!O49.
Never map both a document and bank observation for the same balance as separate
assets. Do not put multiple cards in the single O49 slot; obtain a complete,
non-overlapping reviewed liability summary or keep it missing. Loan payments
and available balances cannot stand in for principal or current balances.
For more than one entity, render separate exports unless an exact consolidated
ownership basis is independently proved. Keep the four confirmed scopes
Personal, Property Entity A, Property Entity B, Operating Entity distinct.

The exporter conservatively leaves full totals and attributable partial-property
values unknown. It cannot authenticate a copied assistant transcript or prove
full record coverage, so its computed assessment remains internal and unassessed.
It accepts no current completeness switch. Historical replay is an explicitly
labelled offline fixture API, unavailable from the owner export command.

Both files retain the five parts and the same missing list. The workbook has
the four form sheets plus an Evidence sheet. Blank numeric cells stay blank;
cell comments and Evidence say `not yet provided`. It contains no copied source
formulas, private identity defaults or executed certifications. Reopen the XLSX
and Markdown after writing. If exporting fails, still provide the useful
five-part answer in chat with what is missing and say the output is unsaved.
