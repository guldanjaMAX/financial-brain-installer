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
    status.textContent = "Return to Setup to open a private enrollment page.";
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
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.code || "ceremony_failed");
    return result;
  }

  async function signOut() {
    const result = await post("/api/app/signout");
    if (result.signed_out !== true) throw new Error("signout_failed");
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
    const credential = await navigator.credentials.create({ publicKey: {
      challenge: decode(options.challenge),
      rp: options.rp,
      user: { id: decode(attempt), name: "owner", displayName: "Owner" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
      timeout: 60_000,
    } });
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
    const credential = await navigator.credentials.get({ publicKey: {
      challenge: decode(options.challenge),
      rpId: options.rp_id,
      userVerification: "required",
      timeout: 60_000,
      ...(credentialId ? { allowCredentials: [{ type: "public-key", id: decode(credentialId) }] } : {}),
    } });
    const signedIn = await post("/auth/login/verify", {
      installerAttempt: attempt,
      credentialId: credential.id,
      clientDataJSON: encode(credential.response.clientDataJSON),
      authenticatorData: encode(credential.response.authenticatorData),
      signature: encode(credential.response.signature),
    });
    if (signedIn.signed_in !== true) throw new Error("ceremony_failed");
    credentialId = null;
    // Setup opens the Brain in this browser. Keep the session earned by the
    // tested passkey so that navigation can use it.
    step = "done";
  }

  button.disabled = false;
  button.addEventListener("click", async () => {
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
      } else if (step === "done") {
        button.hidden = true;
        status.textContent = "You’re signed in. Return to Setup to continue.";
      }
    } catch (error) {
      if (step === "signout") button.textContent = "Try signing out again";
      status.textContent = error.name === "NotAllowedError" || error.name === "AbortError"
        ? "Device approval did not finish. You can try again."
        : error.message === "installer_attempt_inactive"
          ? "This attempt has ended. Return to Setup to check your progress."
          : "This step could not finish. Try again or return to Setup for help.";
    } finally {
      if (step !== "done") button.disabled = false;
    }
  });
}

export function installerPasskeyPage() {
  const nonce = randomToken(18);
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Create your passkey to open your Brain</title>
<style nonce="${nonce}">
  body { font: 1.125rem/1.5 system-ui, sans-serif; margin: 0; padding: 2rem; }
  main { max-width: 38rem; margin: auto; }
  h1 { line-height: 1.15; }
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
