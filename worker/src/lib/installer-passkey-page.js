import { randomToken } from "./auth-store.js";

function pageScript() {
  const address = document.getElementById("address");
  const status = document.getElementById("status");
  const button = document.getElementById("continue");
  const fragment = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  const attempt = fragment.get("attempt");
  let code = fragment.get("enroll");
  fragment.delete("enroll");
  addEventListener("pagehide", () => { code = null; });
  address.textContent = location.hostname;

  if (!/^[A-Za-z0-9_-]{24}$/.test(attempt || "") || !/^installer_[A-Za-z0-9_-]{32}$/.test(code || "")) {
    status.textContent = "This page no longer has its private link (a reload removes it). Return to Setup to open a new private page.";
    return;
  }
  if (!window.isSecureContext || !window.PublicKeyCredential || !navigator.credentials) {
    status.textContent = "This window cannot use passkeys. Return to Setup to open the page in your browser.";
    return;
  }

  const decode = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  const encode = (value) => btoa(String.fromCharCode(...new Uint8Array(value)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function post(path, data = {}) {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Brain-App": "1", "X-Brain-Installer": "1" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout?.(30_000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.code || "ceremony_failed");
    return result;
  }

  async function signOut() {
    const result = await post("/api/app/signout");
    if (result.signed_out !== true) throw new Error("signout_failed");
  }

  // A browser or a password-manager extension can leave a device request
  // unanswered and show nothing. After a short wait the page says so and
  // lets the owner press the button again; a new press ends the old request.
  let run = 0;
  let ceremony = null;
  async function device(start) {
    const mine = run;
    const control = ceremony = new AbortController();
    let waiting = true;
    const hint = setTimeout(() => {
      if (!waiting || mine !== run) return;
      status.textContent = "Still waiting for your device. If no passkey window appeared, press the button again. " +
        "If you use a password manager such as 1Password, unlock it first.";
      button.disabled = false;
    }, 20_000);
    try {
      const credential = await Promise.race([start(control.signal), new Promise((_, reject) => {
        control.signal.addEventListener("abort", () => reject(new Error("superseded")), { once: true });
      })]);
      button.disabled = true;
      status.textContent = "";
      return credential;
    } finally {
      waiting = false;
      clearTimeout(hint);
      if (ceremony === control) ceremony = null;
    }
  }

  let step = "enroll";
  let credentialId;
  async function enroll() {
    await signOut();
    let options;
    try {
      options = await post("/auth/register/options", { installerAttempt: attempt, code });
    } catch (error) {
      if (error.message !== "installer_already_enrolled") throw error;
      code = null;
      step = "signout";
      return;
    }
    const credential = await device((signal) => navigator.credentials.create({ signal, publicKey: {
      challenge: decode(options.challenge),
      rp: options.rp,
      user: { id: decode(attempt), name: "owner", displayName: "Owner" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
      timeout: 60_000,
    } }));
    const enrollment = await post("/auth/register/verify", {
      installerAttempt: attempt,
      code,
      clientDataJSON: encode(credential.response.clientDataJSON),
      attestationObject: encode(credential.response.attestationObject),
    });
    if (enrollment.enrolled !== true) throw new Error("ceremony_failed");
    credentialId = enrollment.credential_id;
    code = null;
    step = "signout";
  }

  async function testSignIn() {
    const options = await post("/auth/login/options", { installerAttempt: attempt });
    const credential = await device((signal) => navigator.credentials.get({ signal, publicKey: {
      challenge: decode(options.challenge),
      rpId: options.rp_id,
      userVerification: "required",
      timeout: 60_000,
      ...(credentialId ? { allowCredentials: [{ type: "public-key", id: decode(credentialId) }] } : {}),
    } }));
    const signedIn = await post("/auth/login/verify", {
      installerAttempt: attempt,
      credentialId: credential.id,
      clientDataJSON: encode(credential.response.clientDataJSON),
      authenticatorData: encode(credential.response.authenticatorData),
      signature: encode(credential.response.signature),
    });
    if (signedIn.signed_in !== true) throw new Error("ceremony_failed");
    credentialId = null;
    step = "clear";
  }

  button.disabled = false;
  button.addEventListener("click", async () => {
    const mine = ++run;
    ceremony?.abort();
    button.disabled = true;
    status.textContent = "";
    try {
      if (step === "enroll") await enroll();
      else if (step === "login") await testSignIn();

      if (step === "signout") {
        await signOut();
        step = "login";
        button.textContent = "Test sign-in";
        status.textContent = "Your passkey is ready. Test it now. Your device may ask for approval again.";
      } else if (step === "clear") {
        await signOut();
        step = "done";
        button.hidden = true;
        const title = document.getElementById("page-title");
        const verified = "Sign-in verified";
        if (title) title.textContent = verified;
        status.textContent = (title ? "" : verified + ". ") + "Return to Setup to continue.";
        if (status.dataset) status.dataset.success = "true";
        for (const node of document.querySelectorAll?.("main *") ?? []) {
          if (!node.childElementCount && node.textContent.trim() === "About 1 minute") node.hidden = true;
        }
      }
    } catch (error) {
      if (mine !== run) return;
      if (step === "signout" || step === "clear") button.textContent = "Try signing out again";
      status.textContent = error.name === "NotAllowedError" || error.name === "AbortError"
        ? "Device approval did not finish. You can try again."
        : error.message === "installer_attempt_inactive"
          ? "This attempt has ended. Return to Setup to check your progress."
          : "This step could not finish. Try again or return to Setup for help.";
    } finally {
      if (mine === run && step !== "done") button.disabled = false;
    }
  });
}

export function installerPasskeyPage() {
  const nonce = randomToken(18);
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Create your passkey to open your Brain</title>
<style nonce="${nonce}">
  body { font: 1.125rem/1.5 system-ui, sans-serif; margin: 0; padding: 1rem; }
  main { max-width: 40rem; margin: auto; }
  h1 { font-size: 1.875rem; line-height: 1.15; margin: 0; }
  p { margin: .75rem 0; }
  #address { overflow-wrap: anywhere; }
  button { font: inherit; padding: .65rem 1rem; min-height: 48px; }
</style></head><body><main>
<h1>Create your passkey to open your Brain</h1>
<p>Brain address <strong id="address"></strong></p>
<p>Your device may ask for its PIN, fingerprint, or another approval. After creating the passkey, this page signs out so you can test signing in again.</p>
<button id="continue" type="button" disabled>Create my passkey</button>
<p id="status" role="status" aria-live="polite"></p>
<noscript>Return to Setup and open this page in a browser with JavaScript enabled.</noscript>
</main><script nonce="${nonce}">(${pageScript})();</script></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store, max-age=0",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
