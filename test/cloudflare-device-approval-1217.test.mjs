import assert from "node:assert/strict";
import { test } from "node:test";
import { runCloudflareDeviceApproval } from "../operations/cloudflare-device-approval.mjs";

const link = "https://dash.cloudflare.com/oauth2/device";
const code = "jPqK6Qvs";
const banner = "  Cloudflare sign-in · about 2 minutes";

function prompt(url = link, userCode = code) {
  return `To authorize Wrangler, please visit:

  ${url}

and enter the code:

  ${userCode}

You have 5 minutes to approve this request.
`;
}

async function approve(...chunks) {
  const writes = [];
  const opens = [];
  const status = await runCloudflareDeviceApproval({
    run(onOutput) {
      for (const [stream, text] of chunks) onOutput(text, stream === "stderr");
      return { status: 0 };
    },
    finish: result => result.status,
    write: line => writes.push(line),
    openBrowser: url => opens.push(url),
  });
  return { writes, opens, status };
}

function assertShownOnce(result, userCode = code) {
  assert.deepEqual(result, {
    writes: [
      banner,
      `  Cloudflare approval · code ${userCode}\n  Open ${link} and enter this code. You have 5 minutes to approve.\n  Code 1 of 3.`,
    ],
    opens: [link],
    status: 0,
  });
}

for (const stream of ["stdout", "stderr"]) {
  test(`Wrangler mixed-case device code on ${stream} is shown unchanged and opened once`, async () => {
    assertShownOnce(await approve([stream, prompt()]));
  });
}

test("stderr alone works even with an uppercase code", async () => {
  assertShownOnce(await approve(["stderr", prompt(link, "TEST-1234")]), "TEST-1234");
});

test("a split stderr prompt survives unrelated stdout between chunks", async () => {
  const text = prompt();
  const split = text.indexOf(code) + 3;
  assertShownOnce(await approve(
    ["stderr", text.slice(0, split)], ["stdout", "child diagnostic"], ["stderr", text.slice(split)],
  ));
});

test("duplicate prompts across streams open once and raw child output stays hidden", async () => {
  assertShownOnce(await approve(
    ["stderr", `private diagnostic\n${prompt()}`], ["stdout", `${prompt()}private trace\n`],
  ));
});

for (const url of [
  "https://dash.cloudflare.com.example.invalid/oauth2/device",
  "https://user:pass@dash.cloudflare.com/oauth2/device",
  `${link}?user_code=TEST-1234`,
  `${link}#fragment`,
]) {
  test(`device approval rejects ${url} on either stream`, async () => {
    for (const stream of ["stdout", "stderr"]) {
      const result = await approve([stream, prompt(url, "TEST-1234")]);
      assert.deepEqual(result, { writes: [banner], opens: [], status: 1 }, stream);
    }
  });
}
