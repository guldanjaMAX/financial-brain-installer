// An update closes the Brain for new documents before it changes the database.
// Seen on a real Brain on 2026-12-23: one "database busy" from a check that only
// reads ended the update there, and the Brain stayed closed until a person ran
// the update again. From the first change until the end of the update, such a
// check is asked again with growing waits, for five minutes of busy answers in
// a row. Only "busy" and "no answer" count. A refusal, a wrong version or an
// unreadable receipt still stops the update at once, and nothing that writes is
// ever sent again from here.
import { AsyncLocalStorage } from "node:async_hooks";
import { isD1TransientFaultBody } from "./d1-transient-fault.mjs";

export const PATIENT_READ_BUDGET_MS = 5 * 60_000;
export const PATIENT_READ_LINE = "Your Brain is busy right now. The update keeps checking for up to 5 minutes. Keep this window open.";
const WAITS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];

const busyStatus = status => [408, 425, 429].includes(status) || (status >= 500 && status <= 599);

export function isBusyRead(error) {
  const message = String(error?.message ?? "");
  // A spent daily allowance looks busy too, but it stays spent until midnight UTC.
  if (/daily row (?:read|write) limit/iu.test(message)) return false;
  return busyStatus(error?.status) || error?.retryable === true ||
    ["TimeoutError", "AbortError"].includes(error?.name) ||
    error?.cloudflareErrorCodes?.some(code => String(code) === "7429") === true ||
    isD1TransientFaultBody(message);
}

/** The recovery job may run a whole update again only for a passing reason. */
export function mayRunUpdateAgain(error) {
  for (let depth = 0; error && depth < 5; depth++, error = error.cause) {
    const code = error.supportCode ?? error.code;
    if (["MIGRATION_STILL_APPLYING", "SAFETY_REVIEW_REQUIRED"].includes(code)) return false;
    // A refused certificate also has the network code, but it is not retryable.
    if (error.updateWasBusy === true || code === "UPDATE_BRAIN_BUSY" || code === "brain_lifecycle_busy" ||
        (code === "NETWORK_UNREACHABLE" && error.retryable !== false)) return true;
  }
  return false;
}

/** D1 takes every statement as a POST. Only one single reading statement counts as a read. */
export function onlyReads(path, { method = "GET", body } = {}) {
  return method === "GET" || (method === "POST" && /\/d1\/database\/[^/]+\/query$/u.test(path) &&
    /^\s*(?:SELECT\b|PRAGMA\s+table_info\b)/iu.test(body?.sql ?? "") && !/;\s*\S/u.test(body.sql));
}

async function busyBrain(url, response) {
  if (busyStatus(response?.status)) return true;
  // The public health page answers 200 and only names the database it could not read.
  if (response?.status !== 200 || new URL(url).pathname !== "/health") return false;
  try { return (await response.clone().json())?.status === "storage-unavailable"; } catch { return false; }
}

export function createPatientReads({ closed = false, now = Date.now, say = line => console.log(line),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let deadline = null, attempt = 0, said = false, gaveUp = false;
  const again = async () => {
    deadline ??= now() + PATIENT_READ_BUDGET_MS;
    const left = deadline - now();
    if (left <= 0) { gaveUp = true; return false; }
    if (!said) say(PATIENT_READ_LINE);
    said = true;
    await sleep(Math.min(WAITS_MS[Math.min(attempt++, WAITS_MS.length - 1)], left));
    return true;
  };
  const read = async (operation, isBusyAnswer = () => false) => {
    for (;;) {
      let answer, failure;
      try { answer = await operation(); } catch (error) { failure = error; }
      const busy = failure ? isBusyRead(failure) : await isBusyAnswer(answer);
      if (!busy) { deadline = null; attempt = 0; gaveUp = false; }
      if (!busy || !closed || !await again()) {
        if (failure) throw failure;
        return answer;
      }
      void answer?.body?.cancel?.().catch(() => {});
    }
  };
  return {
    read,
    request: send => (url, init, settings) => read(() => send(url, init, settings), response => busyBrain(url, response)),
    brainIsClosed() { closed = true; },
    nextCheck() { said = false; },
    gaveUp: () => gaveUp,
  };
}

const session = new AsyncLocalStorage();
export const withPatientReads = (reads, task) => session.run(reads, task);
export const patiently = operation => session.getStore()?.read(operation) ?? operation();
