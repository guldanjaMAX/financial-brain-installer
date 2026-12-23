import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, PASSKEY_REFUSED } from "../lib/api";
import { Gate, gatePasskeyFailure } from "./Gate";
import { HelpDraft } from "./HelpDraft";

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return { ...original, useState: vi.fn(original.useState) };
});
afterEach(async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  vi.mocked(React.useState).mockImplementation(original.useState);
  vi.unstubAllGlobals();
});

const phrase = "“I need a new passkey for my Brain” in Claude on the computer where your Brain was set up";
type Node = { type?: unknown; props: { children?: unknown; [name: string]: any } };
const find = (node: any, type: string): Node | undefined => Array.isArray(node)
  ? node.map((item) => find(item, type)).find(Boolean)
  : node?.type === type ? node : node?.props ? find(node.props.children, type) : undefined;

describe("the way back for an owner who set up alone", () => {
  it("tells an owner who lost the phone what to say, and to whom", () => {
    vi.stubGlobal("window", { PublicKeyCredential: class {} });
    vi.stubGlobal("location", { hostname: "brain.fixture.test", search: "" });
    const html = renderToStaticMarkup(<Gate owner="Fixture Owner" inviteCode={null} enrollmentKind={null} onIn={() => undefined} />);
    expect(html).toContain(`Lost your phone? Say ${phrase}.`);
    expect(html).not.toMatch(/installer|Ask for a new setup link/);
  });

  it("gives the same way back when a link is used up or no passkey fits", () => {
    const failure = (status: number, error: string, enrolling: boolean) => gatePasskeyFailure(
      new ApiError(status, { error }), { enrolling, enrollmentKind: enrolling ? "owner" : null, rehearsal: false }).message;
    for (const message of [
      failure(403, "the enrollment link is invalid, expired, or already used", true),
      failure(403, "unknown passkey", false),
      failure(403, PASSKEY_REFUSED, false),
      failure(404, "not found", true),
    ]) {
      expect(message).toContain(phrase);
      expect(message).not.toMatch(/installer/i);
    }
    expect(failure(404, "not found", false)).toContain("say “Help with my Brain” in Claude");
  });

  it("names a request that Claude's own guide knows", () => {
    const guide = readFileSync(new URL("../../../skills/financial-brain-technician/SKILL.md", import.meta.url), "utf8");
    expect(guide).toContain("complete a passkey step");
    expect(guide).toContain("one-time owner");
  });

  it("says where to paste the help text from the signed-out page", async () => {
    const values: unknown[] = [];
    let index = 0;
    vi.mocked(React.useState).mockImplementation(((initial: unknown) => {
      const at = index++;
      if (!(at in values)) values[at] = initial;
      return [values[at], (value: unknown) => { values[at] = value; }];
    }) as typeof React.useState);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const draw = () => { index = 0; return HelpDraft({ signedOut: true }); };
    find(draw(), "textarea")!.props.onChange({ target: { value: "I lost my phone." } });
    find(draw(), "form")!.props.onSubmit({ preventDefault: () => undefined });
    await find(draw(), "button")!.props.onClick();
    expect(writeText).toHaveBeenCalledWith("Help with my Brain.\n\nI lost my phone.");
    expect(renderToStaticMarkup(draw())).toContain("Copied. Paste it into Claude.");
  });

  it("does not promise Touch ID to an owner on Windows", async () => {
    const source = readFileSync(new URL("./Gate.tsx", import.meta.url), "utf8");
    expect(source).toContain("✓ Passkey saved. Use it to sign in from now on.");
    expect(source).not.toContain("Sign in with Touch ID");
  });
});
