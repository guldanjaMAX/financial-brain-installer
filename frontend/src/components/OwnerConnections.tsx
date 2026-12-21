import type { BankAccount, BankStatus, Connection, SourceRow, SystemStatus } from "../lib/api";
import { bankCatchingUp, bankRowOutcome } from "../lib/bank-outcome";
import { COVERAGE_DIMENSIONS } from "../lib/source-coverage";
import { claudeGrant, GOOGLE_MANAGE, repairLink, sourceGroup, sourceTitle, unassignedCount, type AccountList } from "../lib/owner-screens";
import { bankAction, bankPresentation, CompleteSync } from "./BankConnectionRow";
import { useBankGapCatchUp } from "./Banks";
import { dayPhrase, SourceCoverageDetailView } from "./Home";
import { isLocalRehearsalPage } from "./Settings";
import { ago } from "./ui";

export function ClaudeLine({ connections, link = true }: { connections?: Connection[]; link?: boolean }) {
  const grant = claudeGrant(connections);
  return <p className="slice-claude">{!connections ? "Claude status could not be checked." : grant ?
    <>Claude is connected{grant.last_used_at ? ` · Last used ${ago(grant.last_used_at)}` : ""}</> : "No Claude web connection listed."}
    {link && connections && !grant && <> <a href="?view=signin#connector">Connect Claude</a></>}</p>;
}

export function CloudSetup({ google, microsoft }: { google: boolean; microsoft: boolean }) {
  if (!google && !microsoft) return null;
  return <section className="slice-group"><h2>Cloud connections</h2>
    {google && <a className="slice-row" href={GOOGLE_MANAGE}><span>Google<small>Gmail, Drive and Calendar setup</small></span><span aria-hidden="true">›</span></a>}
    {microsoft && <a className="slice-row" href="/app/connect/microsoft"><span>Microsoft<small>Outlook mail and calendar setup</small></span><span aria-hidden="true">›</span></a>}
  </section>;
}

export function ConnectionSource({ source }: { source: SourceRow }) {
  const shell = typeof document === "undefined" ? undefined : document.getElementById("root")?.dataset;
  const googleCloud = shell?.googleCloud === "1";
  const microsoftCloud = shell?.microsoftCloud === "1";
  const link = repairLink(source);
  const localGoogle = ["gmail", "drive", "calendar"].includes(source.kind) && !googleCloud;
  const localMicrosoft = source.kind === "microsoft" && !microsoftCloud;
  const folder = ["local", "folder", "local_folder", "filesystem"].includes(source.kind);
  const label = sourceTitle(source);
  const coverage = source.coverage;
  const showCoverage = coverage?.counts && coverage.confirmed_range && COVERAGE_DIMENSIONS.every(({ key }) => coverage[key]?.state) &&
    [coverage.confirmed_range.from, coverage.confirmed_range.through, coverage.last_progress_at].every(stamp => !stamp || Number.isFinite(Date.parse(stamp)));
  return <div className="slice-source">
    <div className="slice-line"><strong>{label}</strong>{link && <a href={link} aria-label={`Reconnect ${label}`}>Reconnect</a>}</div>
    <p>{source.owner_status?.sentence || source.reason || "Refresh status could not be confirmed."}</p>
    {(localGoogle || localMicrosoft || folder) && <small>{folder ? "Folder source on your computer" : "Sign-in is managed on your computer"}</small>}
    {typeof source.days_since_ingest === "number" && source.days_since_ingest >= 0 && <small>Last received records · {dayPhrase(source.days_since_ingest)}</small>}
    {source.kind === "upload" && <small>Saved files from folder imports or uploads</small>}
    {Number.isSafeInteger(source.documents) && source.documents > 0 && <small>{source.documents.toLocaleString()} saved {source.documents === 1 ? "record" : "records"}</small>}
    {source.coverage?.waiting_on_owner_machine && <small>Waiting for the owner computer</small>}
    {showCoverage && <SourceCoverageDetailView label={label} coverage={coverage} />}
    {(source.kind === "bank_activity" || (source.kind === "microsoft" ? microsoftCloud : googleCloud)) &&
      source.cloud_checks?.map(check => check.line && <small key={check.label}>{check.label} · {check.line}</small>)}
  </div>;
}

export function OwnerConnections({ banks, system, accounts, connections, summary, pending, check, openAccount }: {
  banks?: BankStatus; system?: SystemStatus; accounts?: AccountList; connections?: Connection[];
  summary: string; pending: boolean; check: () => void; openAccount: (a: BankAccount) => void;
}) {
  const shell = typeof document === "undefined" ? undefined : document.getElementById("root")?.dataset;
  const sources = Array.isArray(system?.sources) ? system.sources : undefined;
  const groups = ["Email", "Documents", "Calendar", "Microsoft 365", "Other sources"];
  const canChangeBanks = (banks?.setup_available ?? banks?.configured) && !banks?.writes_paused && !isLocalRehearsalPage();
  useBankGapCatchUp(canChangeBanks && !pending ? banks : null, check);
  return <section className="slice-page">
    <h1>Your connections.</h1>
    <div className="slice-overview"><p role="status">{pending ? "Checking your connections…" : summary}</p><button onClick={check} disabled={pending}>Check status ↻</button></div>
    <section className="slice-group">
      <div className="slice-line"><h2>Banks</h2>{canChangeBanks && <a href="/app/connect/bank">+ Connect a bank</a>}</div>
      {!banks && <p>{pending ? "Checking your banks…" : "Bank status could not be checked."}</p>}
      {banks?.connections?.length === 0 && <p>{canChangeBanks ? "No banks connected yet." : "No banks are listed."}</p>}
      {banks?.connections?.map(bank => {
        const outcome = bankRowOutcome(bank, Date.now(), banks.needs_attention?.some(row => row.item_ref === bank.item_ref));
        const presentation = bankPresentation(bank, outcome);
        const action = canChangeBanks && bankAction(bank, banks.provider);
        const href = `/app/connect/bank?mode=${action}&item_ref=${encodeURIComponent(bank.item_ref)}`;
        const related = accounts?.accounts.filter(a => a.connection_ref === (bank.connection_ref ?? bank.item_ref));
        const unassigned = related?.filter(a => ["required", "assignment_required"].includes(a.assignment?.state || ""));
        const count = (related?.length ? unassignedCount({ accounts: related }) : null) ?? bank.accounts_needing_owner;
        return <div className="slice-source" id={"bank-" + encodeURIComponent(bank.connection_ref || bank.item_ref)} key={bank.item_ref}>
          <div className="slice-line"><strong>{bank.institution_label || "Bank connection"}</strong>
            {action === "reauthorise" && <a href={href}>Reconnect</a>}
            {canChangeBanks && !action && bank.status !== "removed" && (bank.health?.needs_sign_in || bank.health?.needs_reconnect) && <a href="?view=owner-help">Get help</a>}
            {action === "replace" && <a href={href + (bank.replacement_ref ? `&operation_ref=${encodeURIComponent(bank.replacement_ref)}` : "")}>Review bank replacement</a>}
          </div>
          <p>{!bankCatchingUp(bank, outcome) && `${presentation.label} · `}{presentation.line}</p>
          {bank.refresh_status_line && <small>{bank.refresh_status_line}</small>}
          <CompleteSync bank={bank} now={Date.now()} zone={banks.time_zone} />
          {!!count && <p>{count} unassigned {count === 1 ? "account" : "accounts"} · {unassigned?.length === 1 && count === 1 ?
            <button className="text-accent underline" onClick={() => openAccount(unassigned[0])}>Choose business</button> :
            <a href="?view=businesses">Choose business</a>}</p>}
          <details><summary>Account details and record dates</summary>
            {related?.map(a => <button className="slice-row" key={a.account_ref} onClick={() => openAccount(a)}>{a.masked_identifier}<span aria-hidden="true">›</span></button>)}
            {!related?.length && <p>{related ? "No accounts are listed for this bank." : "Account details are unconfirmed."}</p>}
            <a href="?view=banks">Manage bank connections</a>
          </details>
        </div>;
      })}
    </section>
    {groups.map(group => {
      const rows = sources?.filter(source => sourceGroup(source) === group);
      if (!rows?.length && ["Microsoft 365", "Other sources"].includes(group)) return null;
      return <section key={group} id={group === "Microsoft 365" ? "microsoft-sources" : undefined} className="slice-group"><h2>{group}</h2>
        {rows?.map((source, index) => <ConnectionSource key={index} source={source} />)}
        {!rows?.length && <p>{!sources ? pending ? "Checking sources…" : "Source inventory is unavailable." :
          ["Email", "Calendar"].includes(group) && sources.some(s => s.kind === "microsoft") ? <a href="#microsoft-sources">See Microsoft 365 sources below</a> : "No source listed in this group."}</p>}
      </section>;
    })}
    <CloudSetup google={shell?.googleCloud === "1"} microsoft={shell?.microsoftCloud === "1"} />
    <section className="slice-group"><h2>Claude</h2><ClaudeLine connections={connections} /><small>Ask your money questions in Claude. Claude Code on your computer uses a separate connection.</small></section>
    <a href="?view=sources">Source details and saved records →</a>
  </section>;
}
