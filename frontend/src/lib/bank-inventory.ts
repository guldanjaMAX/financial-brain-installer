import { ApiError, apiGet, type BankAccount, type BankAccountStatus } from "./api";

type InventoryAccount = BankAccount & Pick<BankAccountStatus, "institution_label">;
export type BankInventory = {
  state: "loading" | "ready" | "unavailable" | "arriving" | "still-arriving";
  accounts: InventoryAccount[];
};

export const NO_INVENTORY: BankInventory = { state: "unavailable", accounts: [] };
const ARRIVING: BankInventory = { state: "arriving", accounts: [] };
const STILL_ARRIVING: BankInventory = { state: "still-arriving", accounts: [] };
const RECHECK_MS = 15_000;
const RECHECK_WINDOW_MS = 5 * 60_000;
export const PLAID_INVENTORY_CODE = "plaid_account_inventory_unavailable";

export function isPlaidInventoryDiagnostic(text: string | null | undefined) {
  return text?.includes(PLAID_INVENTORY_CODE) ?? false;
}

export function bankInventoryArrivalMessage(inventory: BankInventory) {
  if (inventory.state === "arriving") return "Your accounts are on their way. This page refreshes by itself.";
  if (inventory.state === "still-arriving") return "Your accounts are taking longer than usual.";
}

function waitForInventoryRecheck(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setTimeout(finish, RECHECK_MS);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function readBankInventory(
  hasConnectedPlaidBank: boolean,
  signal: AbortSignal,
  onRead: (inventory: BankInventory) => void,
) {
  let deadline = Infinity;
  while (!signal.aborted && Date.now() <= deadline) {
    let inventory = NO_INVENTORY;
    try {
      const data = await apiGet<{ accounts?: InventoryAccount[]; unavailable?: boolean }>("/api/bank-feed/accounts", signal);
      if (!data?.unavailable && Array.isArray(data?.accounts) && data.accounts.every((row) =>
        typeof row?.account_ref === "string" && typeof row.masked_identifier === "string" && typeof row.connection_ref === "string")) {
        inventory = hasConnectedPlaidBank && data.accounts.length === 0 ? ARRIVING : { state: "ready", accounts: data.accounts };
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      if (hasConnectedPlaidBank && error instanceof ApiError && error.body.code === PLAID_INVENTORY_CODE) inventory = ARRIVING;
    }
    if (signal.aborted) return;
    if (inventory !== ARRIVING) {
      onRead(inventory);
      return;
    }
    const now = Date.now();
    if (deadline === Infinity) deadline = now + RECHECK_WINDOW_MS;
    if (now + RECHECK_MS > deadline) break;
    onRead(ARRIVING);
    await waitForInventoryRecheck(signal);
  }
  if (!signal.aborted) onRead(STILL_ARRIVING);
}
