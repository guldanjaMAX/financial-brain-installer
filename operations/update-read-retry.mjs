// The saved recovery entry uses answer receipts without loading the release-check catalogue.
export const UPDATE_READ_BUDGET_MS = 120_000;

export function isTransientUpdateRead(error) {
  const status = error?.status;
  if (Number.isInteger(status)) return status === 429 || (status >= 500 && status <= 599) ||
    status === 409 && error?.busy === true;
  return ["TimeoutError", "AbortError"].includes(error?.name) ||
    error?.retryable === true && (error.transport === "timeout" ||
      error.transport === "connection" && /^(?:ETIMEDOUT|UND_ERR_.*TIMEOUT)$/u.test(error.cause?.code ?? error.cause?.cause?.code ?? ""));
}

// One retry window per observation, including any time spent on retry requests.
export function createUpdateReadRetry({ deadlineAt = Infinity, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let attempt = 0;
  return async () => {
    const delay = [10_000, 20_000, 30_000, 40_000][attempt];
    deadlineAt = Math.min(deadlineAt, now() + UPDATE_READ_BUDGET_MS);
    if (delay === undefined || now() + delay >= deadlineAt) return 0;
    attempt++;
    await sleep(delay);
    return Math.max(0, Math.floor(deadlineAt - now()));
  };
}

export async function retryUpdateRead(read, retry, timeoutMs = 30_000) {
  let remaining = timeoutMs;
  for (;;) {
    try {
      return await read(Math.min(timeoutMs, remaining));
    } catch (error) {
      if (!retry || !isTransientUpdateRead(error) || !(remaining = await retry())) throw error;
      void error.response?.body?.cancel().catch(() => {});
    }
  }
}
