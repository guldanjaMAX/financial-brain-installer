export const COMMIT_FAMILIES = Object.freeze([
  "ingest",
  "source-registry",
  "auth",
  "bank-sync",
  "meetings-webhooks",
  "owner-actions",
  "derived-state",
  "vector",
  "control-plane",
  "ledger-evidence",
  "spend-health",
]);

export const RESERVED_COMMIT_FAMILIES = Object.freeze(["cloud-source-sync"]);
