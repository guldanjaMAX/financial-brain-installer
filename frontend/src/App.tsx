import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, OWNER_SIGNED_OUT_EVENT, api, type Me } from "./lib/api";
import { Gate, type EnrollmentKind } from "./components/Gate";
import { Ask, ScopedAsk, writeAskDraft } from "./components/Ask";
import { Settings, isLocalRehearsalPage } from "./components/Settings";
import { Banks } from "./components/Banks";
import { BrandLogo } from "./components/BrandLogo";
import { Home, SourcesStatus } from "./components/Home";
import { Documents } from "./components/Documents";
import { ThisYear } from "./components/ThisYear";
import { AddReview } from "./components/AddReview";
import {
  FinanceScopeBar, FinanceScopeProvider, useFinanceScope, type EntityScopeState,
} from "./components/FinanceScope";
import { ScopedDocuments } from "./components/ScopedDocuments";
import { FinancialMap } from "./components/FinancialMap";
import { Attention } from "./components/ui";
import { grantWorkspaceConfirmed } from "./lib/security";
import { isClassicView, NEW_OWNER_VIEWS, type NewOwnerView } from "./lib/owner-screens";
import { OwnerScreens, OwnerTabs } from "./components/OwnerScreens";
import "./owner-screens.css";

export type EnrollmentInvite = Readonly<{ code: string; kind: EnrollmentKind }>;
export const SIGNED_OUT_NOTICE = "Your sign-in ended. Sign in again to pick up where you left off.";

/**
 * Owner and exact-document invitations have separate, non-secret fragment
 * names. The document code also carries an opaque `doc_` class prefix that is
 * part of the one-time secret stored by the Brain. Moving a code to the other
 * fragment therefore fails closed instead of changing the explanation shown
 * before WebAuthn.
 */
export function enrollmentInviteFromHash(hash: string): EnrollmentInvite | null {
  const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const ownerCodes = params.getAll("enroll");
  const documentCodes = params.getAll("document-enroll");
  if (ownerCodes.length + documentCodes.length !== 1) return null;

  const kind: EnrollmentKind = documentCodes.length === 1 ? "document" : "owner";
  const code = (kind === "document" ? documentCodes[0] : ownerCodes[0]) || "";
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(code)) return null;
  if ((kind === "document") !== code.startsWith("doc_")) return null;
  return Object.freeze({ code, kind });
}

// The owner's name comes from the server-rendered shell, not from /api/app/me.
// A signed-out visitor cannot call that endpoint, and the FIRST screen a client
// ever sees is the one that most needs to greet them by name.
const root = typeof document === "undefined" ? null : document.getElementById("root");
const shellOwner = root?.dataset.owner || "";

export type View = "home" | "banks" | "access" | "sources" | "help" | "advanced" | "year" | "financial-map" | "documents" | "ask" | "review" | "tax" | "history" | "setup" | NewOwnerView;
const MORE_VIEWS = [
  ["ask", "Ask & Explore"], ["documents", "Documents"], ["year", "This Year"], ["review", "Add & Review"],
  ["financial-map", "Financial Map"], ["tax", "Tax evidence"], ["history", "Activity & summaries"], ["setup", "Set up your financial list"],
] as const;
export const OWNER_VIEWS: readonly View[] = ["home", "banks", "access", "sources", "help", "advanced", ...MORE_VIEWS.map(([view]) => view)];
export const GRANT_VIEWS: readonly View[] = ["documents", "ask"];
const ALL_OWNER_VIEWS = [...OWNER_VIEWS, ...NEW_OWNER_VIEWS];
const ENTITY_REQUIRED_VIEWS: readonly View[] = ["year", "review"];
const SCOPE_CHOICE_VIEWS: readonly View[] = ["documents", "sources", "ask", "history", "tax"];

export function ownerViewRequiresEntity(view: View): boolean {
  return ENTITY_REQUIRED_VIEWS.includes(view);
}

export function ownerViewScopeGate(
  view: View,
  scopeChoiceMade: boolean,
  entityScopeState: EntityScopeState,
  hasOwnedEntities = true,
): "entity" | "choice" | "checking" | null {
  // These pages contain entity-scoped writes, so a stale saved choice or an
  // unavailable inventory never opens them. The backend validates any owned
  // financial entity, not businesses alone.
  if (ownerViewRequiresEntity(view) && entityScopeState !== "selected") return "entity";
  // A brand-new owner has no meaningful scope choice yet. Open Home so it can
  // explain the next step and offer one obvious path to the reviewed first-
  // entity form instead of trapping them behind an empty scope chooser.
  if ((view === "home" || view === "history") && entityScopeState === "required" && !hasOwnedEntities) return null;
  if (SCOPE_CHOICE_VIEWS.includes(view) && !scopeChoiceMade) {
    if (entityScopeState === "checking") return "checking";
    if (entityScopeState === "required") return "choice";
    // Whole-Brain reads remain useful when the optional financial ledger is
    // absent or temporarily unavailable. Their own read boundaries still say
    // whether the requested data was available.
    return null;
  }
  return null;
}

export function scopeGateRequiresEntity(scopeGate: ReturnType<typeof ownerViewScopeGate>): boolean {
  return scopeGate === "entity";
}

export function initialOwnerView(): View {
  if (typeof location === "undefined") return "home";
  const requested = new URLSearchParams(location.search).get("view") as View | null;
  return requested && ALL_OWNER_VIEWS.includes(requested) ? requested : "home";
}

export function visibleView(kind: "owner" | "grant", requested: View): View {
  const allowed = kind === "grant" ? GRANT_VIEWS : ALL_OWNER_VIEWS;
  return allowed.includes(requested) ? requested : allowed[0];
}

export function App() {
  // The one-time code stays in the fragment: it is never sent in the page
  // request, an access log, or a referrer header. Re-read it on render so the
  // history replacement after enrollment also removes its UI classification.
  const enrollmentInvite = typeof location === "undefined"
    ? null
    : enrollmentInviteFromHash(location.hash || "");
  const [me, setMe] = useState<Me | null>(null);
  const [view, setView] = useState<View>(initialOwnerView);
  const [ready, setReady] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [passkeyNotice, setPasskeyNotice] = useState<string | null>(null);
  const signedInRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setMe(await api<Me>("/api/app/me"));
      setAuthNotice(null);
    } catch (next) {
      const sessionEnded = signedInRef.current && next instanceof ApiError && next.status === 401;
      setMe(null);
      setPasskeyNotice(null);
      setAuthNotice(sessionEnded
        ? SIGNED_OUT_NOTICE
        : next instanceof ApiError && next.status === 403 && typeof next.body.recovery === "string"
          ? next.body.recovery
          : null);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    signedInRef.current = me?.signed_in === true;
  }, [me]);
  useEffect(() => {
    const signedOut = () => {
      if (!signedInRef.current) return;
      setMe(null);
      setPasskeyNotice(null);
      setAuthNotice(SIGNED_OUT_NOTICE);
    };
    window.addEventListener(OWNER_SIGNED_OUT_EVENT, signedOut);
    return () => window.removeEventListener(OWNER_SIGNED_OUT_EVENT, signedOut);
  }, []);
  useEffect(() => {
    const restoreView = () => {
      setView(initialOwnerView());
      setPasskeyNotice(null);
    };
    window.addEventListener("popstate", restoreView);
    return () => window.removeEventListener("popstate", restoreView);
  }, []);

  // Keep the opening state neutral until the session is known so an already
  // signed-in owner never sees a flash of the sign-in screen.
  if (!ready) return (
    <main className="min-h-dvh flex items-center justify-center px-4 py-8">
      <div role="status" className="text-center">
        <div aria-hidden="true" className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-ink text-sm font-semibold text-white">FB</div>
        <p className="text-ink-soft">Opening your Brain…</p>
      </div>
    </main>
  );

  if (!me?.signed_in) {
    return (
      <Gate
        owner={me?.owner || shellOwner}
        inviteCode={enrollmentInvite?.code || null}
        enrollmentKind={enrollmentInvite?.kind || null}
        notice={authNotice}
        onIn={async (notice) => {
          setPasskeyNotice(notice || null);
          if (notice) setView("home");
          await refresh();
        }}
      />
    );
  }

  if (me.principal?.kind === "grant") {
    if (!grantWorkspaceConfirmed(me.workspace)) {
      return <UnavailableSession message="The brain did not return the exact shared-workspace allowlist. No owner or document surface is being opened." />;
    }
    return <GrantWorkspace me={me} onAccessEnded={refresh} />;
  }

  if (me.principal?.kind !== "owner") {
    return <UnavailableSession message="The brain could not prove whether this is an owner or document-only session. No workspace is being opened." />;
  }

  const owner = me.owner || shellOwner;

  return (
    <FinanceScopeProvider>
      <OwnerWorkspace
        owner={owner}
        me={me}
        view={view}
        setView={(next) => {
          if (next === view) return;
          if (next !== "home") setPasskeyNotice(null);
          if (typeof history !== "undefined") {
            const url = new URL(location.href);
            url.searchParams.set("view", next);
            url.hash = "";
            history.pushState(null, "", url);
            window.scrollTo(0, 0);
          }
          setView(next);
        }}
        notice={passkeyNotice}
        refresh={refresh}
      />
    </FinanceScopeProvider>
  );
}

export function OwnerWorkspace({ owner, me, view, setView, refresh, notice }: {
  owner: string;
  me: Me;
  view: View;
  setView: (view: View) => void;
  refresh: () => Promise<void>;
  notice?: string | null;
}) {
  const { entityScopeState, scopeChoiceMade, entities } = useFinanceScope();
  const scopeGate = ownerViewScopeGate(
    view,
    scopeChoiceMade,
    entityScopeState,
    entities.some((entity) => !entity.counterparty),
  );
  const guardedTitle = MORE_VIEWS.find(([id]) => view === id)?.[1] || "Home";
  const showingAsk = (view === "ask" || view === "tax") && scopeGate === null;
  const ownerPasskey = me.principal?.kind === "owner" && me.principal.grant_id === null;
  const classic = typeof location !== "undefined" && isClassicView(location.search);
  const slice = (view === "home" && !classic) || NEW_OWNER_VIEWS.some(id => id === view);
  const [questionDraft, setQuestionDraft] = useState<{ words: string } | null>(null);

  return (
    <div className={`min-h-dvh bg-white${slice ? " owner-slice" : ["banks", "access", "advanced"].includes(view) ? " owner-settings" : ""}`}
      onClick={slice ? event => {
        if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const href = (event.target as Element).closest("a")?.getAttribute("href");
        const target = href?.match(/^\?view=([a-z-]+)$/)?.[1] as View | undefined;
        if (target && ALL_OWNER_VIEWS.includes(target)) { event.preventDefault(); setView(target); }
      } : undefined}>
      {slice ? <OwnerTabs view={view} goHome={() => setView("home")} /> : <OwnerHeader owner={owner} now={view} go={setView} />}
      <main className={slice ? "slice-main" : "max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-7 sm:py-9 pb-24"}>
        {view === "home" && notice && (
          <p role="status" className="mb-6 max-w-2xl rounded-xl border border-good-line bg-good-bg px-4 py-3 text-sm leading-relaxed text-good">{notice}</p>
        )}
        {view === "sources" && <SourcesStatus />}
        {slice ? <OwnerScreens key={view} view={view} me={me} refresh={refresh} ask={words => {
          writeAskDraft(words); setQuestionDraft({ words }); setView("ask");
        }} /> : scopeGate ? (
          <section className="max-w-2xl" aria-labelledby={view === "sources" ? undefined : "scope-required-title"}>
            {view !== "sources" && <h1 id="scope-required-title" className="page-title">
              {guardedTitle}
            </h1>}
            <div className="mt-6">
              <FinanceScopeBar requireEntity={scopeGateRequiresEntity(scopeGate)} />
            </div>
            {view === "home" && <Banks summary onOpen={() => setView("banks")} />}
          </section>
        ) : (
          <>
            {view === "home" && <Home onNavigate={setView} everyday />}
            {view === "year" && <ThisYear />}
            {view === "financial-map" && <FinancialMap />}
            {view === "documents" && <Documents />}
            {view === "review" && <AddReview />}
            {view === "banks" && <Banks rehearsal={isLocalRehearsalPage()} />}
            {view === "sources" && <Documents embedded />}
            {view === "help" && <OwnerHelp go={setView} />}
            {view === "advanced" && <OwnerMore go={setView} />}
            {view === "history" && <Home onNavigate={setView} />}
            {view === "setup" && <section className="max-w-3xl">
              <h1 className="page-title">Set up your financial list</h1>
              <div className="mt-5"><FinanceScopeBar requireEntity /></div>
              {entityScopeState === "selected" && <button className="mt-3 min-h-11 font-semibold text-accent" onClick={() => setView("review")}>Open Add &amp; Review</button>}
            </section>}
            {view === "access" && (
              <Settings workspace
                microsoftCloudEnabled={typeof document !== "undefined" && document.getElementById("root")?.dataset.microsoftCloud === "1"}
                devices={me.devices || []}
                connections={me.connections || []}
                onChange={refresh}
                onBanks={() => setView("banks")}
              />
            )}
          </>
        )}
        {/* Keep an answer in place while the owner checks another page,
            including a page waiting for a financial-entity choice. */}
        {(scopeChoiceMade || showingAsk) && (
          <div className={showingAsk ? "" : "hidden"}>
            <Ask owner={ownerPasskey} showTax={view === "tax"} taxOnly={view === "tax"}
              draft={questionDraft} onDraftApplied={() => setQuestionDraft(null)} />
          </div>
        )}
      </main>
      {!slice && <footer className="mx-auto max-w-5xl px-4 py-4"><a className="text-sm text-accent" href="?view=home">Owner Home</a></footer>}
    </div>
  );
}

export function OwnerHeader({ owner, now, go }: {
  owner: string;
  now: View;
  go: (view: View) => void;
}) {
  return (
    <header className="sticky top-0 z-20 border-b border-line bg-card px-4 sm:px-6 lg:px-8">
      <div className="mx-auto flex min-h-16 max-w-5xl flex-col gap-2 py-2 sm:gap-3 lg:flex-row lg:items-center lg:justify-between">
        <button type="button" title={owner ? `Owner workspace · ${owner}` : undefined} onClick={() => go("home")}
          className="flex min-h-10 w-fit items-center">
          <BrandLogo />
        </button>
        <nav aria-label="Primary" className="grid grid-cols-3 gap-1 lg:flex lg:items-center">
          <Tab now={now} go={go} to="home">Home</Tab>
          <Tab now={now} go={go} to="banks">Banks</Tab>
          <Tab now={now} go={go} to="access">Access</Tab>
          <Tab now={now} go={go} to="sources">Sources</Tab>
          <Tab now={now} go={go} to="help">Help</Tab>
          <Tab now={now} go={go} to="advanced" sectionActive={MORE_VIEWS.some(([view]) => view === now)}>More</Tab>
        </nav>
      </div>
    </header>
  );
}

function OwnerMore({ go }: { go: (view: View) => void }) {
  return <section className="mx-auto max-w-5xl">
    <h1 className="page-title">More</h1>
    <ul className="mt-5 grid gap-3 sm:grid-cols-2">
      {MORE_VIEWS.map(([view, label]) => <li key={view}>
        <button type="button" onClick={() => go(view)}
          className="flex min-h-12 w-full items-center justify-between rounded-xl border border-line bg-card px-4 py-3 text-left font-semibold hover:border-accent hover:text-accent">
          {label}<span aria-hidden="true">›</span>
        </button>
      </li>)}
    </ul>
  </section>;
}

function OwnerHelp({ go }: { go: (view: View) => void }) {
  return <section className="mx-auto max-w-5xl">
    <h1 className="page-title">Help</h1>
    <p className="mt-3">Say "Help with my Brain" or "Check my Brain" in your connected assistant. Tell it what you were trying to do and what happened.</p>
    <p className="mt-2 text-sm text-ink-soft"><span aria-hidden="true">🔒</span>{" "}
      <strong>When you choose encrypted diagnostics</strong><br />
      A sealed copy of your Brain's technical logs is included. Only the Financial Brain team can open it. It contains no passwords, keys, documents, emails or transactions.</p>
    <p className="mt-2"><a className="text-accent underline" href="?view=ask" onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      go("ask");
    }}>Ask &amp; Explore</a></p>
    <div className="mt-5 divide-y divide-line rounded-2xl border border-line bg-card">
      <div className="p-4">
        <h2 className="font-semibold">Bank connections</h2>
        <p className="mt-1 text-sm text-ink-soft">Open Banks to check the last complete sync or find the next step for a connection. Ask your installer for help if a retry fails.</p>
        <button className="min-h-11 font-semibold text-accent" onClick={() => go("banks")}>Open Banks</button>
      </div>
      <div className="p-4">
        <h2 className="font-semibold">Passkeys and access</h2>
        <p className="mt-1 text-sm text-ink-soft">Manage devices, connected AI apps and shared documents. Access also has passkey details your installer can use.</p>
        <button className="min-h-11 font-semibold text-accent" onClick={() => go("access")}>Open Access</button>
      </div>
      <div className="p-4">
        <h2 className="font-semibold">Questions about your records</h2>
        <button className="min-h-11 font-semibold text-accent" onClick={() => go("ask")}>Ask &amp; Explore</button>
      </div>
    </div>
  </section>;
}

export function GrantWorkspace({ me, onAccessEnded }: { me: Me; onAccessEnded: () => void }) {
  const principal = me.principal;
  const [requested, setRequested] = useState<View>("documents");
  if (principal?.kind !== "grant") return null;
  const view = visibleView("grant", requested);
  const title = me.brain ? `${me.brain} · shared access` : "Shared brain access";
  return (
    <div className="min-h-dvh">
      <header className="px-4 sm:px-6 lg:px-8 border-b border-line bg-card/90 backdrop-blur sticky top-0 z-20">
        <div className="max-w-6xl mx-auto min-h-16 flex flex-col justify-center gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <button onClick={() => setRequested("documents")} className="flex items-center gap-2 text-[14.5px] text-ink-soft hover:text-ink shrink-0">
            <span className="w-7 h-7 rounded-lg bg-ink text-white grid place-items-center text-[12px] font-semibold" aria-hidden="true">FB</span>
            <span>{title}</span>
          </button>
          <nav aria-label="Shared workspace" className="flex items-center gap-1 text-[13.5px]">
            <Tab now={view} go={setRequested} to="documents">Documents</Tab>
            <Tab now={view} go={setRequested} to="ask">Explore</Tab>
          </nav>
        </div>
      </header>
      <main className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-7 sm:py-9 pb-24">
        {view === "documents" && <ScopedDocuments principal={principal} onAccessEnded={onAccessEnded} />}
        <div className={view === "ask" ? "" : "hidden"}>
          <ScopedAsk principal={principal} onAccessEnded={onAccessEnded} />
        </div>
      </main>
    </div>
  );
}

function UnavailableSession({ message }: { message: string }) {
  return (
    <main className="max-w-2xl mx-auto px-4 py-12">
      <Attention>{message}</Attention>
    </main>
  );
}

function Tab({ now, to, go, children, sectionActive = false }: {
  now: View;
  to: View;
  go: (v: View) => void;
  children: ReactNode;
  sectionActive?: boolean;
}) {
  const active = now === to;
  return (
    <button
      type="button"
      onClick={() => go(to)}
      aria-current={active ? "page" : sectionActive ? "location" : undefined}
      className={`min-h-11 w-full rounded-lg px-3 py-2 text-[14px] whitespace-nowrap lg:w-auto ${
        active || sectionActive ? "bg-accent-soft font-semibold text-accent" : "text-ink-soft hover:bg-paper hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}
