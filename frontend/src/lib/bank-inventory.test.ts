import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiGet } from "./api";
import { bankInventoryArrivalMessage, readBankInventory } from "./bank-inventory";

vi.mock("./api", { spy: true });

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("owner bank inventory", () => {
  it("rechecks empty Plaid inventory for up to five minutes", async () => {
    vi.useFakeTimers();
    vi.mocked(apiGet).mockResolvedValue({ accounts: [] });
    const onRead = vi.fn();
    const result = readBankInventory(true, new AbortController().signal, onRead);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(bankInventoryArrivalMessage(onRead.mock.lastCall![0])).toBe("Your accounts are on their way. This page refreshes by itself.");
    await vi.advanceTimersByTimeAsync(1);
    expect(apiGet).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(345_000);
    await result;

    expect(apiGet).toHaveBeenCalledTimes(21);
    expect(bankInventoryArrivalMessage(onRead.mock.lastCall![0])).toBe("Your accounts are taking longer than usual.");
  });

  it("cancels a pending recheck when the owner leaves Banks", async () => {
    vi.useFakeTimers();
    vi.mocked(apiGet).mockRejectedValue(new ApiError(503, { code: "plaid_account_inventory_unavailable" }));
    const controller = new AbortController();
    const onRead = vi.fn();
    const result = readBankInventory(true, controller.signal, onRead);

    await vi.advanceTimersByTimeAsync(0);
    expect(onRead.mock.lastCall![0].state).toBe("arriving");
    controller.abort();
    await result;
    await vi.advanceTimersByTimeAsync(30_000);

    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(onRead).toHaveBeenCalledTimes(1);
  });

  it("does not recheck a Plaid diagnostic when no bank is awaiting its first sync", async () => {
    vi.useFakeTimers();
    vi.mocked(apiGet).mockRejectedValue(new ApiError(503, { code: "plaid_account_inventory_unavailable" }));
    const onRead = vi.fn();
    const result = readBankInventory(false, new AbortController().signal, onRead);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onRead.mock.lastCall![0].state).toBe("unavailable");
    expect(apiGet).toHaveBeenCalledTimes(1);
    await result;
  });
});
