// The dispatcher supplies an admin-authenticated HTTP adapter for the proved
// manifest. Only openPrivate receives the enrollment navigation.
const route = "/api/admin/auth/installer-attempt";
const page = "/installer/passkey";
const attemptId = /^[A-Za-z0-9_-]{24}$/;
const states = new Map([
  ["pending", new Set(["pending"])],
  ["verified", new Set(["pending", "verified", "expired"])],
  ["expired", new Set(["expired"])],
  ["revoked", new Set(["revoked"])],
]);
const transports = new WeakMap();

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function bindManifest(manifest, hostname, account, http) {
  const labels = typeof hostname === "string" ? hostname.split(".") : [];
  if (labels.length < 2 || hostname.length > 253 ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/[a-z]/.test(labels.at(-1)) || manifest?.brain?.domain !== hostname ||
      typeof account !== "string" || !/^[A-Fa-f0-9]{32}$/.test(account) ||
      manifest?.infrastructure?.cloudflare?.account_id !== account ||
      typeof http !== "function") {
    throw failure("INSTALLER_PASSKEY_BINDING_INVALID");
  }
  return { rpId: hostname, account, http };
}

function bindAttempt(binding, id) {
  if (typeof id !== "string" || !attemptId.test(id)) throw failure("INSTALLER_PASSKEY_BINDING_INVALID");
  const attempt = Object.freeze({ attempt: id, rpId: binding.rpId });
  transports.set(attempt, binding);
  return attempt;
}

async function request(binding, path, init) {
  try {
    const response = await binding.http("https://" + binding.rpId + path, {
      ...init, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404 && init.method === "GET") {
      throw failure("INSTALLER_PASSKEY_ATTEMPT_UNKNOWN");
    }
    if (!response.ok || response.redirected) throw failure("INSTALLER_PASSKEY_UNAVAILABLE");
    return await response.json();
  } catch (error) {
    const code = error?.code === "INSTALLER_PASSKEY_ATTEMPT_UNKNOWN"
      ? error.code
      : "INSTALLER_PASSKEY_UNAVAILABLE";
    throw failure(code);
  }
}

export async function beginInstallerPasskey({ manifest, hostname, account, openPrivate, http, onAttempt }) {
  const binding = bindManifest(manifest, hostname, account, http);
  if (typeof openPrivate !== "function") throw failure("INSTALLER_PASSKEY_OPEN_UNAVAILABLE");
  const started = await request(binding, route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hostname, account }),
  });
  const attempt = bindAttempt(binding, started?.attempt);
  const prefix = `https://${hostname}${page}#attempt=${attempt.attempt}&enroll=installer_`;
  if (started.rpId !== hostname || !Number.isSafeInteger(started.expiresAt) || started.expiresAt <= 0 ||
      typeof started.url !== "string" || !started.url.startsWith(prefix) ||
      !/^[A-Za-z0-9_-]{32}$/.test(started.url.slice(prefix.length))) {
    throw failure("INSTALLER_PASSKEY_BINDING_INVALID");
  }
  try {
    await onAttempt?.(attempt);
    await openPrivate(started.url);
  } catch {
    // The operation may already have opened. Preserve only the public handle.
    throw Object.assign(failure("INSTALLER_PASSKEY_OPEN_UNAVAILABLE"), { attempt });
  }
  return attempt;
}

/** Rebind a nonsecret checkpoint to a freshly proved manifest and admin transport. */
export function resumeInstallerPasskey({ manifest, hostname, account, http, attempt }) {
  const binding = bindManifest(manifest, hostname, account, http);
  if (attempt?.rpId !== binding.rpId) throw failure("INSTALLER_PASSKEY_BINDING_INVALID");
  return bindAttempt(binding, attempt.attempt);
}

export async function readInstallerPasskeyStatus(attempt) {
  const binding = transports.get(attempt);
  if (!binding) throw failure("INSTALLER_PASSKEY_BINDING_INVALID");
  const receipt = await request(binding, `${route}/${attempt.attempt}/status`, {
    method: "GET", headers: { "X-Installer-Account": binding.account },
  });
  if (receipt?.attempt !== attempt.attempt || receipt.rpId !== binding.rpId ||
      !states.get(receipt.enrollment)?.has(receipt.testSignIn) ||
      !Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt <= 0) {
    throw failure("INSTALLER_PASSKEY_BINDING_INVALID");
  }
  const { rpId, enrollment, testSignIn, expiresAt } = receipt;
  return Object.freeze({ attempt: attempt.attempt, rpId, enrollment, testSignIn, expiresAt });
}
