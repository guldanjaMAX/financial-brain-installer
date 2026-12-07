import { readFileSync } from "node:fs";
import { probeHelpIntake } from "../support-send.mjs";

const product = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const MAX_AGE_MS = 36 * 60 * 60 * 1000;

// Run under the existing daily lifecycle lease. Record the attempt first so a
// restart or a sign-in trigger cannot send it again in the same local day.
export async function runDailyHelpIntake(plan, store, {
  assertOwned, now = () => new Date(), probe = probeHelpIntake,
} = {}) {
  const instant = now();
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: plan.timezone,
    year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
  const previous = store.read();
  if (previous?.day === day && previous.version === product.version) return previous;
  const attempt = { identity: plan.identity.id, day, at: instant.toISOString(), version: product.version, status: "pending" };
  store.write(attempt, { assertOwned });
  let status;
  try { status = await probe(product.version); } catch { status = "unconfirmed"; }
  const result = { ...attempt, status: status === "unsafe" ? "rejected" : status };
  store.write(result, { assertOwned });
  return result;
}

export function dailyHelpIntakeRow(receipt, {
  version = product.version, now = Date.now(),
} = {}) {
  if (!receipt || receipt.version !== version) return "Help note delivery check: waiting for the first daily check on this version.";
  const age = now - Date.parse(receipt.at);
  if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) return "Help note delivery check: no recent result.";
  const status = receipt.status === "confirmed" ? "the site accepted the synthetic note" : receipt.status === "rejected"
    ? "the site rejected the synthetic note" : "delivery could not be confirmed";
  return `Help note delivery check: ${status} (${receipt.at}).`;
}
