import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Banks } from "./Banks";

vi.mock("react", async (original) => {
  const react = await original<typeof React>();
  return { ...react, useState: vi.fn(), useEffect: vi.fn(), useRef: vi.fn(), useCallback: vi.fn() };
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("Banks reads through maintenance, survives a lost read and restores Connect without another visit", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
  vi.stubGlobal("window", globalThis);
  const status = (paused: boolean) => Response.json({ configured: true, writes_paused: paused, connections: [] });
  const fetch = vi.fn().mockResolvedValueOnce(status(true)).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(status(true)).mockResolvedValueOnce(status(false));
  vi.stubGlobal("fetch", fetch);

  // Replay component state between server renders and run each update effect.
  const state: unknown[] = [];
  const effects: React.EffectCallback[] = [];
  let cursor = 0;
  vi.mocked(React.useState).mockImplementation(((initial: unknown) => {
    const i = cursor++;
    if (!(i in state)) state[i] = initial;
    return [state[i], (next: unknown) => { state[i] = next; }];
  }) as typeof React.useState);
  vi.mocked(React.useRef).mockImplementation(((value: unknown) => ({ current: value })) as typeof React.useRef);
  vi.mocked(React.useCallback).mockImplementation(fn => fn);
  vi.mocked(React.useEffect).mockImplementation(effect => { effects.push(effect); });
  const render = () => {
    cursor = effects.length = 0;
    return renderToStaticMarkup(Banks({}));
  };
  expect(render()).toContain("Checking your banks");
  const unmount = effects[0]();
  await vi.advanceTimersByTimeAsync(0);
  for (const [index, notice] of ["An update of your Brain is not finished yet.", "Try again", "An update of your Brain is not finished yet."].entries()) {
    expect(render()).toContain(notice);
    expect(render()).not.toContain('href="/app/connect/bank"');
    const cleanup = effects.slice(1).map(effect => effect());
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(index + 2);
    cleanup.forEach(stop => stop?.());
  }
  expect(render()).toContain('href="/app/connect/bank"');
  effects.slice(1).forEach(effect => effect());
  expect(vi.getTimerCount()).toBe(0);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(Array(4).fill("/api/bank-feed/status"));
  unmount?.();
});
