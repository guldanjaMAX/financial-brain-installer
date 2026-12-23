import { useState } from "react";
import { ApiError, PASSKEY_NOT_SAVED, PASSKEY_REFUSED } from "../lib/api";
import { enroll, signIn, passkeysSupported, PasskeyPromptError } from "../lib/passkey";
import { BrandLogo } from "./BrandLogo";
import { HelpDraft } from "./HelpDraft";

export type EnrollmentKind = "owner" | "document";

const primaryButtonClass = "mt-6 w-full px-4 py-3 font-bold text-white enabled:hover:brightness-95 disabled:opacity-55";
const primaryButtonStyle = { minHeight: 54, borderRadius: 16, backgroundColor: "#2359b8" };

function rehearsalPasskeyNotice(kind: EnrollmentKind | null): string {
  return kind === "document"
    ? "Shared-access passkey creation is intentionally unavailable in this local rehearsal. No passkey or document access was created, and nothing changed. A real recipient uses the private shared-access link from the Brain owner at that Brain's normal web address."
    : "Passkey creation is intentionally unavailable in this local rehearsal. No passkey was enrolled in a Brain, and nothing changed. To create a real passkey, use the private setup link from your technician at your Brain's normal web address.";
}

export function gatePasskeyFailure(error: unknown, {
  enrolling,
  enrollmentKind = null,
  rehearsal,
}: {
  enrolling: boolean;
  enrollmentKind?: EnrollmentKind | null;
  rehearsal: boolean;
}): { message: string; unavailable: boolean; allowSignIn?: boolean } {
  const serverError = error instanceof ApiError && typeof error.body.error === "string"
    ? error.body.error
    : "";
  const invalidEnrollment = serverError === "a valid enrollment link is required" ||
    serverError === "the enrollment link is invalid, expired, or already used";
  if (enrolling && enrollmentKind !== "document" && invalidEnrollment) {
    return {
      message: "This setup link has expired or was already used. Links work once and expire 15 minutes after they're made. If you already made a passkey on this device, choose Sign in instead. Otherwise say “I need a new passkey for my Brain” in Claude on the computer where your Brain was set up.",
      unavailable: true,
      allowSignIn: true,
    };
  }
  if (enrolling && error instanceof PasskeyPromptError && error.code === "PASSKEY_ALREADY_SAVED") {
    return { message: error.message, unavailable: true, allowSignIn: true };
  }
  if (serverError === PASSKEY_REFUSED) {
    return {
      message: enrolling
        ? PASSKEY_NOT_SAVED
        : "That sign-in didn't work. Please try again, or use another passkey. If it still doesn't work, say “I need a new passkey for my Brain” in Claude on the computer where your Brain was set up.",
      unavailable: false,
    };
  }
  if (!enrolling && serverError === "unknown passkey") {
    return {
      message: "This Brain doesn't recognize this passkey. Try another passkey. If you have no other, say “I need a new passkey for my Brain” in Claude on the computer where your Brain was set up.",
      unavailable: false,
    };
  }
  if (!enrolling && (serverError === "unknown or expired challenge" ||
      serverError === "unknown, expired, or already used challenge")) {
    return {
      message: "This sign-in expired before it finished. Choose “Use your passkey” to try again.",
      unavailable: false,
    };
  }
  if (!(error instanceof ApiError) || error.status !== 404) {
    return {
      message: error instanceof Error ? error.message : String(error),
      unavailable: false,
    };
  }
  if (rehearsal) {
    return {
      message: rehearsalPasskeyNotice(enrollmentKind),
      unavailable: true,
    };
  }
  return {
    message: enrolling
      ? enrollmentKind === "document"
        ? "This private shared-access link could not start or finish passkey creation. No passkey was created, no document was opened, and nothing changed here. Ask the Brain owner for a fresh private shared-access link, then open it at this Brain's normal web address."
        : "This private setup link could not start or finish passkey creation. No passkey was enrolled in this Brain, and nothing changed here. Say “I need a new passkey for my Brain” in Claude on the computer where your Brain was set up."
      : "Passkey sign-in is unavailable at this address. Nothing changed. Open your Brain at its normal web address and try again. If you are already there, say “Help with my Brain” in Claude.",
    unavailable: true,
    allowSignIn: enrolling,
  };
}

function isLocalRehearsalPage(): boolean {
  if (typeof location === "undefined") return false;
  const loopback = location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.hostname === "::1";
  return loopback && new URLSearchParams(location.search || "").has("state");
}

/**
 * The first screen a client ever sees, usually on a phone, from a text
 * message. It has to answer "what is this and why should I tap" before it
 * asks for anything, which is why the copy leads and the button follows.
 */
export function Gate({ owner, inviteCode, enrollmentKind, notice, onIn }: {
  owner: string;
  inviteCode: string | null;
  enrollmentKind: EnrollmentKind | null;
  notice?: string | null;
  onIn: (notice?: string) => void;
}) {
  const enrolling = Boolean(inviteCode);
  const documentEnrollment = enrolling && enrollmentKind === "document";
  const rehearsal = isLocalRehearsalPage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => rehearsal ? rehearsalPasskeyNotice(enrollmentKind) : null);
  const [unavailable, setUnavailable] = useState(rehearsal);
  const [allowSignIn, setAllowSignIn] = useState(false);
  const [errorCode, setErrorCode] = useState(rehearsal ? "PASSKEY_REHEARSAL" : "");
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const supported = passkeysSupported();
  const setupUnavailable = enrolling && (unavailable || allowSignIn);
  const showInstructions = supported && !setupUnavailable;
  const possessive = owner ? (/s$/i.test(owner) ? `${owner}'` : `${owner}'s`) : "Your";
  const hostname = typeof location === "undefined" ? "this Brain's address" : location.hostname;
  // The rehearsal card describes the real setup page, so it must not name the
  // loopback host it happens to be served from as the address to check.
  const enrollmentAddress = rehearsal
    ? documentEnrollment ? "that Brain's normal web address" : "your Brain's normal web address"
    : hostname;
  // A first-name greeting welcomes the owner without turning the setup page
  // into a formal account record.
  const firstName = owner.trim().split(/\s+/)[0] || "";
  const enrollmentButton = documentEnrollment
    ? "Create my passkey for shared access"
    : "Create my owner passkey";

  function finishSignIn() {
    // The query carries a closed intent, never a caller-supplied destination.
    // Read it before clearing the URL, including an expired invite fragment.
    const connectBank = new URLSearchParams(location.search || "").get("then") === "connect-bank";
    history.replaceState(null, "", "/app");
    if (connectBank) {
      // The bank page is served by the Worker, so changing SPA history alone
      // would leave the owner in the app instead of loading that page.
      location.assign("/app/connect/bank");
      return;
    }
    onIn();
  }

  async function go() {
    setError(null);
    setBusy(true);
    try {
      if (enrolling) {
        await enroll(inviteCode!, enrollmentKind || "owner");
        history.replaceState(null, "", "/app");
        onIn(documentEnrollment ? undefined : "✓ Passkey saved. Use it to sign in from now on.");
      } else {
        await signIn();
        finishSignIn();
      }
    } catch (e) {
      // Surface the real reason. "Something went wrong" on a security screen
      // is how someone decides the product is broken rather than that they
      // cancelled their device's passkey prompt.
      const failure = gatePasskeyFailure(e, { enrolling, enrollmentKind, rehearsal });
      showFailure(e, failure);
      setUnavailable(failure.unavailable);
      setAllowSignIn(failure.allowSignIn === true);
    } finally {
      setBusy(false);
    }
  }

  async function signInInstead() {
    setError(null);
    setBusy(true);
    try {
      await signIn();
      finishSignIn();
    } catch (e) {
      const failure = gatePasskeyFailure(e, { enrolling: false, rehearsal });
      showFailure(e, failure);
      setUnavailable(failure.unavailable);
    } finally {
      setBusy(false);
    }
  }

  function showFailure(cause: unknown, failure: ReturnType<typeof gatePasskeyFailure>) {
    setError(failure.message);
    const providerCode = cause instanceof ApiError ? cause.body.code : null;
    setErrorCode(cause instanceof PasskeyPromptError ? cause.code
      : typeof providerCode === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(providerCode) ? providerCode
      : failure.unavailable ? "PASSKEY_LINK_UNAVAILABLE" : "PASSKEY_FAILED");
    setErrorDetails(cause instanceof PasskeyPromptError ? cause.details || null : null);
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopyNotice("Link copied. Open it in Safari or Chrome.");
    } catch {
      setCopyNotice("Copy the link from your address bar, then open it in Safari or Chrome.");
    }
  }

  return (
    <main
      className="min-h-dvh flex items-center justify-center px-4 py-8 sm:px-6"
      style={{
        backgroundColor: "#fff",
        color: "#0b1f3a",
        fontFamily: 'Inter, "SF Pro Display", "Helvetica Neue", "Segoe UI", system-ui, sans-serif',
      }}
    >
      <div className="w-full max-w-[560px]">
        <header className="mb-5 px-1">
          <BrandLogo size={38} />
          {owner && <p className="ml-12 wrap-break-word text-[13px] text-[#52647d]">{possessive} Brain</p>}
        </header>

        <section aria-labelledby="passkey-heading" className="rounded-[24px] border border-[#dbe4f0] p-5 sm:p-9">
          <h1
            id="passkey-heading"
            className="text-balance leading-[1.08] tracking-[-0.04em]"
            style={{
              fontFamily: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif',
              fontSize: "clamp(2rem, 5vw, 2.75rem)",
            }}
          >
            {setupUnavailable
              ? "This setup link can't be used"
              : documentEnrollment
              ? "Set up your shared document access"
              : enrolling
              ? firstName ? `${firstName}, your Brain is ready` : "Your Brain is ready"
              : "Sign in to your Financial Brain"}
          </h1>
          <p className="mt-3 text-base leading-relaxed text-[#52647d]">
            {setupUnavailable
              ? documentEnrollment ? "Ask the Brain owner for a fresh shared-access link, or sign in with a saved passkey." : "Sign in with a saved passkey, or ask Claude on the setup computer for help creating a new passkey."
              : documentEnrollment
              ? "The Brain owner invited you to a private workspace containing only the exact documents they chose. You will not get owner controls or anything else in this Brain."
              : enrolling
              ? "Last step: save your passkey (about 10 seconds)."
              : "Your passkey opens the part of this Brain you can access."}
          </p>

          {enrolling && !documentEnrollment && !setupUnavailable && (
            <p className="mt-3 text-sm leading-relaxed text-ink-soft">
              A private place to ask about the material connected to your Brain. Each answer shows
              its sources and calls out coverage it cannot prove.
            </p>
          )}

          {notice && (
            <p role="status" className="mt-4 text-[14px] text-amber-900 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-3 leading-relaxed">
              {notice}
            </p>
          )}
          {error && (
            <div role="alert" className={`mt-4 rounded-xl border px-4 py-3 text-sm leading-relaxed break-words ${unavailable || errorCode === "PASSKEY_CANCELLED" || errorCode === "PASSKEY_INTERRUPTED" || errorCode === "PASSKEY_BROWSER_UNSUPPORTED"
              ? "border-act-line bg-act-bg text-act" : "border-bad-line bg-bad-bg text-bad"}`}>
              <p>{error}</p>
              {errorDetails && <details className="mt-2 text-ink-soft">
                <summary className="min-h-11 cursor-pointer py-3 font-medium">Passkey details</summary>
                <p>{errorDetails}</p>
              </details>}
            </div>
          )}

          {showInstructions && (enrolling ? (
            <div role="note" className="mt-4 rounded-2xl border border-[#dbe4f0] bg-[#f7faff] p-4">
              <h2 className="text-[15px] font-semibold">
                {rehearsal
                  ? documentEnrollment ? "What happens on the real shared-access page" : "What happens on the real setup page"
                  : "Here is what happens next"}
              </h2>
              <p className="mt-2 text-[14.5px] leading-6">
                Tap the button below. Your device will open its secure passkey window and ask for Face ID, Touch ID, or your screen lock. No password is needed.
              </p>
              {/* The scope, privacy and Cancel sentences stay in view before the
                  device prompt, not inside the collapsed section below. */}
              <p className="mt-3 text-[13.5px] leading-relaxed text-ink-soft">
                {documentEnrollment
                  ? "Your passkey protects only this shared-document workspace and does not make you an owner of the Brain. It unlocks only the exact shared documents already chosen by the Brain owner. "
                  : "This verifies that you are the owner and protects your private owner area. "}
                Financial Brain and your guide cannot see or store your passkey, Face ID, fingerprint, or device PIN.
              </p>
              <p className="mt-2 text-[13.5px] leading-relaxed text-ink-soft">
                Check that this page is at <strong>{enrollmentAddress}</strong>. If the address or secure window looks unexpected, choose Cancel. Nothing is enrolled.
              </p>
              <details className="mt-3 text-[13.5px] leading-relaxed text-ink-soft">
                <summary className="min-h-11 cursor-pointer py-3 font-medium text-ink">How this keeps you safe</summary>
                <p className="mt-2">
                  Your biometric data and device PIN never go to Financial Brain. The private passkey stays with your device or passkey provider. The Brain keeps only the public sign-in record needed to recognize that passkey.
                </p>
                <p className="mt-2">
                  This passkey step does not connect your files, messages, accounts, or other device data. Canceling the device prompt does not use it, so you can try again before this private link expires.
                </p>
              </details>
            </div>
          ) : (
            <p role="note" className="mt-4 rounded-2xl border border-[#dbe4f0] bg-[#f7faff] p-4 text-sm leading-relaxed text-[#52647d]">
              Your device will open its normal passkey window only after you choose the button
              below. Check that this page is at <strong className="wrap-break-word">{hostname}</strong>, then answer the system
              prompt yourself.
            </p>
          ))}

          {supported ? (
            <>
              {!allowSignIn && <button
                type="button"
                onClick={go}
                disabled={busy || unavailable}
                className={primaryButtonClass}
                style={primaryButtonStyle}
              >
                {busy
                  ? "Waiting for your device…"
                  : unavailable
                    ? enrolling ? "Passkey setup unavailable here" : "Passkey sign-in unavailable"
                    : enrolling
                      ? enrollmentButton
                      : "Use your passkey"}
              </button>}
              {allowSignIn && (
                <button
                  type="button"
                  onClick={signInInstead}
                  disabled={busy}
                  className={primaryButtonClass}
                  style={primaryButtonStyle}
                >
                  Sign in instead
                </button>
              )}
            </>
          ) : (
            <div className="mt-4 rounded-xl border border-act-line bg-act-bg px-4 py-3 text-sm text-act">
              <p role="status">△ This browser cannot use passkeys. Open this link in Safari or Chrome on a device with a screen lock.</p>
              <button type="button" onClick={copyLink} className="mt-3 min-h-11 rounded-[10px] border border-line-strong bg-card px-4 py-3 font-semibold text-ink">Copy this link</button>
              {copyNotice && <p role="status" className="mt-3">{copyNotice}</p>}
            </div>
          )}

          <span role="status" className="sr-only">{busy ? "Waiting for your device…" : ""}</span>

          {!enrolling && (
            <div className="mt-5 text-sm leading-relaxed text-[#52647d]">
              <p><strong className="font-semibold text-[#0b1f3a]">Trouble signing in?</strong></p>
              <p className="mt-1">New computer? In the passkey window choose to use your phone, then scan the code with the phone you set up. Lost your phone? Say “I need a new passkey for my Brain” in Claude on the computer where your Brain was set up.</p>
              <details className="owner-slice mt-2">
                <summary className="cursor-pointer py-3 font-medium">Can't sign in?</summary>
                <p>Write what happened, then paste it into Claude. If you received a private recovery link, open it on this device.</p>
                <HelpDraft signedOut />
              </details>
              <p className="mt-4 border-t border-[#dbe4f0] pt-4 text-[13px]">Financial Brain never receives your biometric data or device PIN.</p>
            </div>
          )}

          {enrolling && showInstructions && (
            <p className="mt-3 text-[13px] text-ink-soft">
              {rehearsal ? "On the real page, this usually" : "Usually"} takes about ten seconds. The private link expires 15 minutes after it was
              created and works once. You stay in control of the secure device window, and your
              passkey may sync through your chosen passkey provider.
            </p>
          )}
        </section>
      </div>
    </main>
  );
}
