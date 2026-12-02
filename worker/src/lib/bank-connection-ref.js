import { sha256Hex } from "./auth-store.js";

// The masked account inventory can be grouped without including provider IDs.
export async function bankConnectionRef(tenantId, itemRef) {
  const hash = await sha256Hex(JSON.stringify(["bank-connection-ref:v1", tenantId, itemRef]));
  return `bank_${hash.slice(0, 32)}`;
}
