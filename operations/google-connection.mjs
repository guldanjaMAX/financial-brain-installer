import { createTokenProvider, loadTokensReadOnly } from "../connectors/google-auth.mjs";

const DAY_MS = 86_400_000;
const TESTING_LIFETIME_MS = 7 * DAY_MS;
const RECONNECT = 'Tell Claude “Reconnect my Google sources.” Choose the same Google account in your browser.';

// Bound each read and request only the fields needed to confirm access.
const sources = [
  ["drive", "Drive", "https://www.googleapis.com/drive/v3/about?fields=kind"],
  ["gmail", "Gmail", "https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=messagesTotal"],
  ["calendar", "Calendar", "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1&fields=kind"],
];

export function googleTestingReminder(record, now, { announce = false, rejected = false } = {}) {
  if (record?.oauth_testing !== true) return null;
  const deadline = Date.parse(record.connected_at) + TESTING_LIFETIME_MS;
  if (!Number.isFinite(deadline) || (!announce && now < deadline - DAY_MS)) return null;
  // Pre-import callers have no fresh exchange result. Past the deadline
  // only an actual rejection warrants the saved Testing explanation.
  if (now >= deadline && !rejected) return null;
  const date = new Date(deadline).toISOString();
  const timing = now < deadline ? `is expected to expire by ${date}` : `reached its expected expiry at ${date}`;
  return `Google Testing access ${timing}. Check the app’s Testing status with your installer. ` +
    "If confirmed, reconnecting can last just seven days. Ask your installer to arrange longer-lived access. " +
    `If access stops, ${RECONNECT}`;
}

export async function cmdGoogleConnection(args, {
  loadStore = loadTokensReadOnly,
  storageOptions,
  fetchImpl = fetch,
  now = Date.now,
  write = console.log,
} = {}) {
  if (args.length && (args.length !== 1 || args[0] !== "--day-8")) {
    write("Usage: brain google-connection [--day-8]");
    return 1;
  }
  const day8 = args[0] === "--day-8";
  let record;
  try {
    record = loadStore(storageOptions).google;
  } catch {
    write("Google connection could not be verified. Check access to the local Google credential store.");
    return 1;
  }
  if (!record?.client_id || !record.refresh_token) {
    write("Google is not connected. Connect Google on this computer first.");
    return 1;
  }

  const checkedAt = now();
  const earliest = Date.parse(record.connected_at) + TESTING_LIFETIME_MS;
  if (day8 && (!Number.isFinite(earliest) || checkedAt < earliest)) {
    write(Number.isFinite(earliest)
      ? `Day 8 check is due on or after ${new Date(earliest).toISOString()} (UTC). Reconnecting restarts the clock.`
      : "Day 8 check needs a connection date. Connect Google and wait seven full days.");
    return 1;
  }

  const configured = new Set(Array.isArray(record.scopes) ? record.scopes : []);
  const checkSources = day8 ? sources : sources.filter(([name]) => configured.has(name));
  if (!checkSources.length) {
    write("No Google sources are listed in this connection. Reconnect Google and choose your sources.");
    return 1;
  }

  let token;
  let rejected = false;
  try {
    // This provider has no cached access token. The check always exercises the stored refresh grant.
    token = await createTokenProvider({
      clientId: record.client_id,
      clientSecret: record.client_secret,
      refreshToken: record.refresh_token,
      fetchImpl,
    })();
  } catch (error) {
    rejected = error?.needsReauth === true;
  }

  const results = await Promise.all(checkSources.map(async ([name, label, url]) => {
    if (!configured.has(name)) return [label, "not connected"];
    if (rejected) return [label, "expired"];
    if (typeof token !== "string" || !token) return [label, "could not verify refresh"];
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      return [label, response.ok ? "still connected" : `could not verify access (HTTP ${response.status})`];
    } catch {
      return [label, "could not verify access"];
    }
  }));
  for (const [label, status] of results) write(`${label}: ${status}`);
  // A saved Testing hint can outlive the project setting. A successful
  // exchange past the deadline outweighs it. Transport failure proves neither.
  const reminder = rejected || (token && checkedAt < earliest)
    ? googleTestingReminder(record, checkedAt, { rejected }) : null;
  if (reminder) write(reminder);
  else if (rejected) write(`Google no longer accepts the saved grant. ${RECONNECT}`);
  return results.every(([, status]) => status === "still connected") ? 0 : 1;
}
