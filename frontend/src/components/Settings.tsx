import { useEffect, useState, type ReactNode } from "react";
import { ApiError, PASSKEY_NOT_SAVED, PASSKEY_REFUSED, api, apiGet, chatSummaryPolicy, type Device, type Connection, type BankStatus, type BankAccountStatus } from "../lib/api";
import { enroll } from "../lib/passkey";
import { Section, Row, Note, Empty, Attention, Badge, Confirm, EditableName, ago } from "./ui";
import { OwnerPreferences } from "./OwnerPreferences";
import { DocumentAccess } from "./DocumentAccess";
import { PasskeyDiagnostics } from "./PasskeyDiagnostics";
import { bankRowOutcome } from "../lib/bank-outcome";
import { dateLabel } from "../lib/finance";
import { BANK_BUTTON, EverydayBankConnectionRow as BankConnectionRow, bankPresentation } from "./BankConnectionRow";
export { DISCONNECT_BANK_QUESTION } from "./BankConnectionRow";

const REHEARSAL_PASSKEY_NOTICE = "Adding a passkey is intentionally unavailable in this local rehearsal. No passkey will be added, and nothing will change. To add a real passkey, open Access at your Brain's normal web address.";

export function addPasskeyFailure(error: unknown, rehearsal: boolean): { message: string; unavailable: boolean } {
  if (error instanceof ApiError && error.body.error === PASSKEY_REFUSED) {
    return { message: PASSKEY_NOT_SAVED, unavailable: false };
  }
  if (!(error instanceof ApiError) || error.status !== 404) {
    return {
      message: error instanceof Error ? error.message : String(error),
      unavailable: false,
    };
  }
  return {
    message: rehearsal
      ? REHEARSAL_PASSKEY_NOTICE
      : "This Brain could not start or finish adding a passkey. No passkey was added to this Brain, and nothing changed here. Reload Access once. If it is still unavailable, ask your installer to check that the Brain is up to date before trying again.",
    unavailable: true,
  };
}

export function isLocalRehearsalPage(): boolean {
  if (typeof location === "undefined") return false;
  const loopback = location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.hostname === "::1";
  return loopback && new URLSearchParams(location.search || "").has("state");
}

function isOwnerAccessRehearsalPage(): boolean {
  if (!isLocalRehearsalPage()) return false;
  return new URLSearchParams(location.search || "").get("state") === "owner-access";
}

export type BankStatusReadState = "loading" | "ready" | "unavailable";

export function BankConnectionsSection({ readState, banks, busy, rehearsal = false, everyday = false, summary = false, afterStatus, onDisconnect }: {
  readState: BankStatusReadState;
  banks: BankStatus | null;
  busy: boolean;
  rehearsal?: boolean;
  everyday?: boolean;
  summary?: boolean;
  afterStatus?: ReactNode;
  onDisconnect: (itemRef: string) => void;
}) {
  const bankRows = banks?.connections || [];
  const now = Date.now();
  const outcomes = new Map(bankRows.map((bank) => [bank.item_ref, bankRowOutcome(bank, now)]));
  // Keep every member of the original attention set: calmer words must never
  // reveal Disconnect while a new bank is loading or waiting on owner choices.
  const attention = new Set((banks?.needs_attention || []).map((bank) => bank.item_ref));
  for (const bank of bankRows) {
    if ((bank.health && bank.health.state !== 'healthy') || bank.health?.overdue ||
        bank.health?.needs_sign_in || ['reauth_required','permission_revoked'].includes(bank.status) ||
        (bank.accounts_needing_owner || 0) > 0 || bank.replacement_state==='history_review' ||
        outcomes.get(bank.item_ref) !== 'CURRENT' ||
        (everyday && bankPresentation(bank, outcomes.get(bank.item_ref)!).label !== "Connected")) attention.add(bank.item_ref);
  }
  return (
    <Section
      title="Banks"
      headerInCard
      blurb={everyday ? "Your Brain reads records from your banks. It cannot move money." : "Banks your Brain reads transactions from. Your installer sets up bank connections separately."}
      action={!summary && readState === "ready" && (banks?.configured || bankRows.length > 0) && !(rehearsal && bankRows.length > 0) ? (
        <div className="w-full sm:w-auto">
          {everyday ? <AddBank /> : <a className={`${BANK_BUTTON} border-line-strong bg-card text-ink`} href="/app/connect/bank">+ Connect a bank</a>}
        </div>
      ) : undefined}
    >
      {readState === "loading" ? (
        <Note>Checking your banks…</Note>
      ) : readState === "unavailable" ? (
        <>
          <Attention inset>
            {everyday ? "Bank status could not be checked. Previously saved records keep their dates." : "Bank connection status could not be read, so this page cannot say whether a bank is linked. This is not the same as no bank. Do not reconnect or disconnect anything here. Ask your installer to check the Brain and then reload Access."}
          </Attention>
          {everyday && bankRows.map((bank) => {
            const checked = bank.health?.last_successful_sync_at;
            return <Row key={bank.item_ref}>
              <div className="min-w-0 break-words">
                <p className="font-medium">{bank.institution_label || "Bank"}</p>
                {checked && Number.isFinite(Date.parse(checked)) &&
                  <p className="text-sm text-ink-soft">Last complete check {new Date(checked).toLocaleString()}</p>}
              </div>
            </Row>;
          })}
        </>
      ) : !banks?.configured && bankRows.length === 0 ? (
        <Empty>
          Bank connections aren't set up for this Brain yet. Your installer can turn them on.
        </Empty>
      ) : (
        <>
          {!banks?.configured && (
            <Attention inset>Bank syncing is not configured. Ask your installer to restore the bank feed settings. Your saved bank status and history remain available below.</Attention>
          )}
          {!everyday && rehearsal && bankRows.length > 0 ? (
            <Note>
              Bank review and repair are intentionally unavailable in this local rehearsal. This row
              is synthetic, no real bank is connected, and no provider page will open. On a real
              approved pilot Brain, those controls appear on its normal Access page.
            </Note>
          ) : null}
          {bankRows.length === 0 ? (
            <Empty>No bank is connected yet.</Empty>
          ) : [...bankRows].sort((a, b) => everyday
            ? Number(bankPresentation(b, outcomes.get(b.item_ref)!).urgent) - Number(bankPresentation(a, outcomes.get(a.item_ref)!).urgent)
            : 0).map((bank) => (
            <BankConnectionRow
              key={bank.item_ref}
              bank={bank}
              outcome={outcomes.get(bank.item_ref)!}
              attention={attention.has(bank.item_ref)}
              busy={busy}
              rehearsal={rehearsal}
              everyday={everyday}
              summary={summary}
              onDisconnect={onDisconnect}
            />
          ))}
        </>
      )}
      {afterStatus}
    </Section>
  );
}

function AddBank() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="rounded-xl bg-accent px-4 text-white" aria-expanded={open} onClick={() => setOpen(!open)}>Add a bank</button>
      {open && <section aria-label="Add a bank" className="mt-3 max-w-lg rounded-xl border border-line bg-white p-4">
        <h2 className="font-semibold">Choose your bank</h2>
        <p className="my-2 text-sm text-ink-soft">Open the secure bank connection page to find your bank and review what your Brain can read. Your Brain can read records only.</p>
        <a className={BANK_BUTTON + " border-accent text-accent"} href="/app/connect/bank">Open bank connection</a>
      </section>}
    </>
  );
}

export function Banks({ summary = false, actionAfterStatus, onReview }: { summary?: boolean; actionAfterStatus?: ReactNode; onReview?: () => void }) {
  const [banks, setBanks] = useState<BankStatus | null>(null);
  const [readState, setReadState] = useState<BankStatusReadState>("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [accounts, setAccounts] = useState<BankAccountStatus[] | null>(null);
  const [disconnected, setDisconnected] = useState<NonNullable<BankStatus["connections"]>>([]);
  const rehearsal = isLocalRehearsalPage();

  async function load() {
    setReadState("loading");
    try {
      const result = await apiGet<BankStatus>("/api/bank-feed/status");
      if (!Array.isArray(result.connections) && result.configured !== false) throw new Error();
      setBanks(result);
      setReadState("ready");
      if (!summary && result.connections?.length) {
        try {
          const inventory = await apiGet<{ accounts?: BankAccountStatus[]; unavailable?: boolean }>("/api/bank-feed/accounts");
          setAccounts(!inventory.unavailable && Array.isArray(inventory.accounts) ? inventory.accounts : null);
        } catch {
          setAccounts(null);
        }
      }
    } catch {
      setReadState("unavailable");
    }
  }

  useEffect(() => { void load(); }, []);

  async function disconnect(itemRef: string) {
    setBusy(true);
    setError(false);
    try {
      const result = await api<{ ok?: boolean; history_kept?: boolean; revocation_state?: string }>("/api/bank-feed/disconnect", { item_ref: itemRef });
      if (!result.ok || !result.history_kept) throw new Error();
      const bank = banks?.connections?.find((connection) => connection.item_ref === itemRef);
      if (bank && (!result.revocation_state || result.revocation_state === "confirmed")) {
        setDisconnected((previous) => [...previous.filter((entry) => entry.item_ref !== itemRef), { ...bank, status: "removed" }]);
      }
    } catch {
      setError(true);
    } finally {
      await load();
      setBusy(false);
    }
  }

  const visibleBanks = banks && { ...banks, connections: [
    ...(banks.connections || []),
    ...disconnected.filter((bank) => !banks.connections?.some((entry) => entry.item_ref === bank.item_ref)),
  ] };
  return (
    <div>
      {!summary && <h1 className="page-title mb-5">Banks</h1>}
      {error && <Attention>We could not confirm the disconnect. Check the saved bank status before trying again.</Attention>}
      {summary && readState === "ready" && visibleBanks?.connections.map((bank) => {
        const status = bankPresentation(bank, bankRowOutcome(bank, Date.now()));
        if (!status.urgent) return null;
        return <div key={bank.item_ref} className="mb-3 rounded-xl border border-act-line border-l-4 p-4">
          <p className="font-semibold">{bank.institution_label || "A bank"} needs a look</p>
          <p className="mt-1 text-ink-soft">{status.line}</p>
          <button className="text-accent underline" onClick={onReview}>Review bank</button>
        </div>;
      })}
      {summary && readState === "ready" && actionAfterStatus}
      <BankConnectionsSection everyday summary={summary} afterStatus={readState === "ready" ? undefined : actionAfterStatus}
        readState={readState} banks={visibleBanks} busy={busy} rehearsal={rehearsal} onDisconnect={disconnect} />
      {!summary && (readState === "ready" || accounts !== null) && Boolean(visibleBanks?.connections?.length) && (
        <Section title="Saved bank accounts" blurb="Dates show the records available for each account.">
          {accounts === null ? <Note>Account details could not be confirmed yet.</Note> :
            accounts.length === 0 ? <Note>No account details have arrived yet.</Note> :
              accounts.map((account) => {
                const from = dateLabel(account.coverage?.covered_from || account.coverage?.from);
                const through = dateLabel(account.coverage?.covered_to || account.coverage?.to);
                return (
                  <Row key={account.account_ref}>
                    <div className="min-w-0 break-words">
                      <p className="font-medium">{account.masked_identifier || "Bank account"}</p>
                      <p className="text-sm text-ink-soft">{account.institution_label}</p>
                      <p className="text-sm">{account.assignment?.entity_label ? "Belongs to " + account.assignment.entity_label : "Owner needs to be chosen"}</p>
                      <p className="text-sm">{through ? (from ? "Saved records from " + from + " through " + through : "Saved records through " + through) : "Saved dates are not confirmed yet."}</p>
                      {account.history?.partial && <p className="text-sm text-ink-soft">Older records are still being checked.</p>}
                    </div>
                  </Row>
                );
              })}
        </Section>
      )}
      {readState === "unavailable" && <button type="button" className="px-4 text-accent" onClick={load}>Check again</button>}
      {summary && readState === "ready" && banks?.configured && !rehearsal &&
        <div className="mt-4"><AddBank /></div>}
    </div>
  );
}

export function AddPasskeyContext({ busy, hostname, onContinue, onCancel }: {
  busy: boolean;
  hostname: string;
  onContinue: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="region" aria-label="Add an owner passkey" className="mb-4 rounded-xl border border-line bg-paper px-4 py-4">
      <p className="text-[14.5px] font-semibold">Before your device opens a passkey window</p>
      <p className="mt-2 text-[14px] leading-relaxed text-ink-soft">
        Continuing will ask your device or security key to create another owner sign-in for
        <strong className="text-ink"> {hostname}</strong>. It may use Face ID, Touch ID, a fingerprint,
        a security key, or your device PIN. Complete that system step yourself only if the address is correct.
      </p>
      <p className="mt-2 text-[14px] leading-relaxed text-ink-soft">
        Your biometric data and device PIN never go to Financial Brain. The private passkey stays with
        your device or passkey provider. This Brain stores only public verification data and cannot use
        the passkey to read other files on your device.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          disabled={busy}
          onClick={onContinue}
          className="rounded-lg bg-accent px-3.5 py-2 text-[13.5px] font-medium text-white disabled:opacity-50"
        >
          {busy ? "Waiting for your device…" : "Continue to my device"}
        </button>
        <button
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg px-3.5 py-2 text-[13.5px] text-ink-soft hover:bg-card disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ChatSummarySetting() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [readAttempt, setReadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    chatSummaryPolicy(undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setEnabled(value);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Your Brain couldn’t read the chat summary setting.");
    });
    return () => controller.abort();
  }, [readAttempt]);

  async function toggle() {
    if (enabled === null || saving) return;
    setSaving(true);
    try {
      setEnabled(await chatSummaryPolicy(!enabled));
    } catch {
      setEnabled(null);
      setError("Your Brain couldn’t confirm the change. Check the current setting before trying again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Row>
      <div>
        <p id="chat-summary-label" className="font-medium">Save chat summaries</p>
        <p id="chat-summary-description" className="mt-1 text-sm text-ink-soft">Assistants with save access can automatically save short chat summaries without asking each time. Your chat app may still ask for approval. Turn this off to stop all new summaries.</p>
        {error && <p role="alert" className="mt-2 text-sm text-act">{error}</p>}
      </div>
      {enabled !== null ? (
        <button type="button" role="switch" aria-checked={enabled} aria-labelledby="chat-summary-label"
          aria-describedby="chat-summary-description" disabled={saving} onClick={toggle}
          className="min-h-11 inline-flex items-center gap-2 rounded-lg px-2 font-semibold disabled:opacity-60">
          <span aria-hidden="true" className={`inline-flex w-10 items-center rounded-full p-1 ${enabled ? "justify-end bg-accent" : "justify-start bg-ink-soft"}`}>
            <span className="h-4 w-4 rounded-full bg-white" />
          </span>
          {enabled ? "On" : "Off"}
        </button>
      ) : error ? (
        <button type="button" className="min-h-11 font-semibold text-accent" onClick={() => {
          setError("");
          setReadAttempt(attempt => attempt + 1);
        }}>Check again</button>
      ) : <span role="status" className="text-sm text-ink-soft">Checking your chat summary setting…</span>}
    </Row>
  );
}

// Keep access management available even when the separate bank inventory is unreadable.
export function Settings({ devices, connections, onChange, onBanks, workspace = false, microsoftCloudEnabled = false, signInOnly = false, intro }: {
  intro?: ReactNode;
  signInOnly?: boolean;
  workspace?: boolean;
  microsoftCloudEnabled?: boolean;
  devices: Device[];
  connections: Connection[];
  onChange: () => void;
  onBanks?: () => void;
}) {
  const [error, setError] = useState<{ area: "passkeys" | "apps" | "signout"; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPasskeyContext, setShowPasskeyContext] = useState(false);
  const [connectorCopied, setConnectorCopied] = useState(false);
  const [passkeyUnavailable, setPasskeyUnavailable] = useState<string | null>(() =>
    isLocalRehearsalPage() ? REHEARSAL_PASSKEY_NOTICE : null,
  );
  const hostname = typeof location === "undefined" ? "this Brain's address" : location.hostname;
  const connectorOrigin = typeof location === "undefined"
    ? ""
    : location.origin || (location.hostname ? `https://${location.hostname}` : "");
  const connectorAddress = `${connectorOrigin}/mcp`;

  async function run(area: NonNullable<typeof error>["area"], work: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      await work();
      onChange();
    } catch (e) {
      setError({ area, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function addPasskey() {
    setError(null);
    setBusy(true);
    try {
      await enroll();
      setShowPasskeyContext(false);
      onChange();
    } catch (next) {
      const failure = addPasskeyFailure(next, isLocalRehearsalPage());
      if (failure.unavailable) {
        setPasskeyUnavailable(failure.message);
        setShowPasskeyContext(false);
      } else {
        setError({ area: "passkeys", message: failure.message });
      }
    } finally {
      setBusy(false);
    }
  }

  const areaError = (area: NonNullable<typeof error>["area"]) => error?.area === area && (
    <p role="alert" className="border-b border-act-line bg-act-bg px-4 py-3 text-sm text-act">{error.message}</p>
  );

  return (
    <div className="mx-auto max-w-5xl">
      <header className="mb-6 max-w-2xl">
        <h1 className="page-title">{signInOnly ? "Sign-in & Claude." : "Access"}</h1>
        {intro || <p className="page-intro">
          Manage who and what can open your Brain.
        </p>}
      </header>
      {!workspace && isOwnerAccessRehearsalPage() && (
        <section role="note" aria-labelledby="guest-access-rehearsal-title" className="mb-6 max-w-3xl rounded-2xl border border-amber-300 bg-amber-50 px-4 py-4 text-amber-950 sm:px-5">
          <p className="eyebrow">Synthetic owner walkthrough</p>
          <h2 id="guest-access-rehearsal-title" className="mt-1.5 text-lg font-semibold">What real guest access needs</h2>
          <p className="mt-2 text-[13.5px] leading-relaxed">
            This rehearsal creates no access. On a real Brain, first open its normal HTTPS address,
            sign in as the owner with your owner passkey, and confirm that this Shared document access
            section is available. If it is missing or unavailable, stop and ask your installer to update the Brain.
          </p>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-[13.5px] leading-relaxed">
            <li>Have at least one owner-confirmed financial entity and at least one searchable document assigned to that exact entity.</li>
            <li>Choose the entity below, search for the documents, select only the exact documents to share, and enter a clear label for the intended person.</li>
            <li>Choose <strong>Create exact document access</strong>, then send the private, expiring enrollment link only to that person.</li>
            <li>The recipient must open the link at the same Brain address before it expires and create their own passkey on their device.</li>
          </ol>
          <p className="mt-3 text-[13px] leading-relaxed">
            The recipient gets only the selected documents and their shared Explore view, never owner controls or the whole entity. A new link replaces an earlier unused link. Revoke ends the access and its current passkey session.
          </p>
        </section>
      )}
      {!signInOnly && microsoftCloudEnabled && <Section title="Microsoft" headerInCard children={null}
        blurb="Read your Outlook email and calendar. Your Brain never sends, changes or deletes anything."
        action={<a className={BANK_BUTTON} href="/app/connect/microsoft">Connect Microsoft</a>}
      />}
      <div id={signInOnly ? "passkeys" : undefined} className={signInOnly ? "grid gap-4" : "grid gap-4 md:grid-cols-2 [&>section]:mt-0"}>
      <Section
        title="Your passkeys"
        headerInCard
        blurb="These passkeys let you sign in as the owner."
        action={
          <button
            disabled={busy || Boolean(passkeyUnavailable)}
            aria-describedby={passkeyUnavailable ? "passkey-action-unavailable" : undefined}
            onClick={() => setShowPasskeyContext((shown) => !shown)}
            className={BANK_BUTTON}
          >
            {passkeyUnavailable ? "Passkey setup unavailable" : "Add a passkey"}
          </button>
        }
      >
        {areaError("passkeys")}
        {passkeyUnavailable && (
          <p
            id="passkey-action-unavailable"
            role="status"
            className="px-4 py-3.5 text-[14px] leading-relaxed text-amber-900 bg-amber-50 border-b border-amber-200"
          >
            {passkeyUnavailable}
          </p>
        )}
        {showPasskeyContext && (
          <AddPasskeyContext
            busy={busy}
            hostname={hostname}
            onContinue={addPasskey}
            onCancel={() => setShowPasskeyContext(false)}
          />
        )}
        {devices.length === 0 ? (
          <Empty>No devices yet.</Empty>
        ) : devices.map((device) => (
          <Row key={device.credential_id}>
            <span className="min-w-0">
              <span className="break-words text-[14.5px] font-semibold">{device.nickname || "Unnamed device"}</span>
              <span className="block text-[13px] text-ink-soft mt-0.5">
                Added {ago(device.created_at)}
                {device.last_used_at ? ` · last used ${ago(device.last_used_at)}` : " · not used yet"}
              </span>
            </span>
            <details className="min-w-0 text-sm">
              <summary className="min-h-11 cursor-pointer content-center font-semibold text-accent" aria-label={`Manage passkey ${device.nickname || "unnamed device"}`}>Manage</summary>
              <EditableName
                value={device.nickname || ""}
                placeholder="unnamed device"
                disabled={busy}
                onSave={(nickname) => run("passkeys", () => api("/api/app/devices/rename", {
                  credential_id: device.credential_id, nickname,
                }))}
              />
              <Confirm
              label="Remove"
              question="Remove this device?"
              disabled={busy}
              onConfirm={() => run("passkeys", async () => {
                const result = await api<{ removed: boolean; reason?: string }>(
                  "/api/app/devices/revoke", { credential_id: device.credential_id },
                );
                // Removing the last passkey is refused by the brain, not by
                // this button. The reason it gives is the useful part.
                if (result.reason) setError({ area: "passkeys", message: result.reason });
              })}
              />
            </details>
          </Row>
        ))}
      </Section>

      <Section
        title="Connected AI"
        headerInCard
        blurb="Apps you’ve approved to use your Brain."
      >
        {!signInOnly && <ChatSummarySetting />}
        {areaError("apps")}
        <details id={signInOnly ? "connector" : undefined} open={signInOnly || undefined} className="border-b border-line px-4 text-[13px] leading-relaxed text-ink-soft">
          <summary className="min-h-11 cursor-pointer content-center font-semibold text-accent">Connect an app</summary>
          <div className="flex items-center gap-2 rounded-lg border border-line bg-paper px-3 py-2">
            {signInOnly ? <input readOnly aria-label="Claude connection address" value={connectorAddress} onFocus={e => e.target.select()} className="min-w-0 flex-1 text-ink" /> :
              <code className="min-w-0 flex-1 break-all text-ink">{connectorAddress}</code>}
            <button
              type="button"
              className="shrink-0 text-accent font-medium"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(connectorAddress);
                  setConnectorCopied(true);
                  setError(null);
                } catch {
                  setError({ area: "apps", message: "Couldn’t copy the address. Select and copy it from the field." });
                }
              }}
            >
              {connectorCopied ? "Copied" : "Copy"}
            </button>
          </div>
          <ol className="mt-3 list-decimal space-y-1 pl-5">
            <li>In Claude on the web, open Settings, then Connectors, then Add custom connector.</li>
            <li>Paste this address.</li>
            <li>When your Brain asks, approve with your passkey. It then works in the Claude phone app too.</li>
          </ol>
          <p className="mt-3">Apps can search your Brain. An app needs your approval to add or correct information.</p>
          <p className="mt-3 pb-4">Claude Code and Codex on your computer use a separate connection.</p>
        </details>
        {connections.length === 0 ? (
          <Empty>
            No remote connector is connected yet. Add this Brain to Claude on the web or phone,
            or ChatGPT, to ask questions there.
          </Empty>
        ) : connections.map((connection) => (
          <Row key={connection.client_id}>
            <span className="min-w-0">
              <span className="text-[14.5px] flex items-center gap-2 flex-wrap">
                {connection.name}
                <Badge tone={connection.can_write ? "accent" : "muted"}>
                  {connection.can_write ? "Can save notes with your approval" : "Reads only"}
                </Badge>
              </span>
              <span className="block text-[13px] text-ink-soft mt-0.5">
                Connected {ago(connection.connected_at)}
                {connection.last_used_at
                  ? ` · last used ${ago(connection.last_used_at)}`
                  : " · not used yet"}
              </span>
            </span>
            <details className="min-w-0 text-sm">
              <summary className="min-h-11 cursor-pointer content-center font-semibold text-accent" aria-label={`Manage app ${connection.name}`}>Manage</summary>
              <Confirm
                label="Disconnect"
                question="Disconnect?"
                disabled={busy}
                onConfirm={() => run("apps", () => api("/api/app/connections/revoke", {
                  client_id: connection.client_id,
                }))}
              />
            </details>
          </Row>
        ))}
      </Section>

        {!signInOnly && <div className="md:col-span-2"><DocumentAccess compact /></div>}
      </div>

      {!signInOnly && <section className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-card px-4 py-3.5">
        <div><h2 className="font-semibold">Bank connections</h2><p className="text-sm text-ink-soft">Review your linked banks and last sync times.</p></div>
        <a className={BANK_BUTTON} href="/app?view=banks" onClick={onBanks ? (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onBanks();
        } : undefined}>Manage banks</a>
      </section>}

      <div className="mt-5 divide-y divide-line rounded-2xl border border-line bg-card">
        {!signInOnly && <details className="px-4">
          <summary className="min-h-11 cursor-pointer content-center text-[14px] font-semibold">Preferences</summary>
          <div className="pb-4"><OwnerPreferences /></div>
        </details>}
        <details id={signInOnly ? "signout" : undefined} className="px-4">
          <summary className="min-h-11 cursor-pointer content-center text-[14px] font-semibold">Sign out</summary>
          <div className="pb-4">
      <Section
        title="Signing out"
        blurb="Signing out never deletes anything. You come back in with your passkey."
      >
        {areaError("signout")}
        <Row>
          <span className="min-w-0">
            <span className="text-[14.5px]">Sign out on this device</span>
            <span className="block text-[13px] text-ink-soft mt-0.5">
              Your other devices and connected apps keep working.
            </span>
          </span>
          <Confirm
            label="Sign out"
            question="Sign out here?"
            tone="quiet"
            disabled={busy}
            onConfirm={() => run("signout", async () => { await api("/api/app/signout"); location.reload(); })}
          />
        </Row>
        <Row>
          <span className="min-w-0">
            <span className="text-[14.5px]">Sign out everywhere</span>
            <span className="block text-[13px] text-ink-soft mt-0.5">
              Ends every device's session and every AI connection above, in one
              move. Use this if a device is lost. It does not remove anything
              from your device list, does not disconnect a bank, and does not
              affect the operator key.
            </span>
          </span>
          <Confirm
            label="Sign out everywhere"
            question="Sign out everywhere, including AI?"
            disabled={busy}
            onConfirm={() => run("signout", async () => { await api("/api/app/signout-all"); location.reload(); })}
          />
        </Row>
      </Section>
          </div>
        </details>

        <details className="px-4">
        <summary className="min-h-11 cursor-pointer content-center text-[14px] font-semibold">Technical details for your installer</summary>
        <div className="pb-4"><PasskeyDiagnostics />
        <Section
          title="Recovery key"
          blurb="This separate installation capability is for your installer, not normal owner sign-in."
        >
          <Note>
            If someone else set up your Brain, ask them to replace the recovery key at handoff and tell you where the new one is kept.
          </Note>
        </Section>
        </div>
        </details>
      </div>
    </div>
  );
}
