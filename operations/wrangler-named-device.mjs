/**
 * Run the pinned Wrangler login command with this install's named keyring slot.
 * Wrangler 4.131.1 implements --device only on login, whose handler hardcodes
 * the global slot. Adapt that one argument in memory. The reviewed bundle
 * owns the device endpoints, poll timing, grants, and encrypted storage.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { compileFunction } from "node:vm";
import { REVIEWED_WRANGLER_VERSION } from "./wrangler-runtime-contract.mjs";

const REVIEWED_CLI_SHA256 = "dadbd16d62d6b104d8f711ff91d6b5bf08b58cf01986209c9a06c00f0631c786";
const LOGIN_PROFILE = 'profile: "default",\n          device: args.device';

export function findWranglerPackageOnPath(path) {
  // Wrangler is a development dependency. A published Brain install gets it
  // from the same pinned npx cache as the other Cloudflare commands.
  for (const bin of path.split(delimiter)) {
    if (!isAbsolute(bin) || basename(bin) !== ".bin") continue;
    const metadata = join(dirname(bin), "wrangler", "package.json");
    try {
      const { name, version } = JSON.parse(readFileSync(metadata, "utf8"));
      if (name === "wrangler" && version === REVIEWED_WRANGLER_VERSION) return metadata;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return null;
}

function readReviewedWranglerCli(metadata) {
  const filename = join(dirname(metadata), "wrangler-dist", "cli.js");
  const source = readFileSync(filename, "utf8");
  const identity = JSON.parse(readFileSync(metadata, "utf8"));
  if (identity.name !== "wrangler" || identity.version !== REVIEWED_WRANGLER_VERSION ||
      createHash("sha256").update(source).digest("hex") !== REVIEWED_CLI_SHA256) {
    throw new Error("Unsupported Wrangler build for named login");
  }
  return { filename, source };
}

export function reviewedWranglerCliPath(metadata) {
  return readReviewedWranglerCli(metadata).filename;
}

export async function runNamedDeviceLogin(profile, args, { compile = compileFunction } = {}) {
  if (!/^financial-brain-[a-f0-9]{24}$/.test(profile || "") ||
      args[0] !== "login" || args[1] !== "--device" || args[2] !== "--no-browser" ||
      process.env.CLOUDFLARE_AUTH_USE_KEYRING !== "true" ||
      process.env.WRANGLER_WRITE_LOGS !== "false") {
    throw new Error("Invalid named Wrangler device login configuration");
  }
  const require = createRequire(import.meta.url);
  const metadata = process.env.BRAIN_DEVICE_WRANGLER_PACKAGE ?? require.resolve("wrangler/package.json");
  const { filename, source } = readReviewedWranglerCli(metadata);
  if (source.split(LOGIN_PROFILE).length !== 2) {
    throw new Error("Unsupported Wrangler build for named device login");
  }
  const cli = compile(
    source.replace(LOGIN_PROFILE, "profile: namedProfile,\n          device: args.device") +
      "\nreturn main(cliArgs);",
    ["require", "module", "exports", "__filename", "__dirname", "namedProfile", "cliArgs"],
    { filename },
  );
  const module = { exports: {} };
  return cli(createRequire(filename), module, module.exports, filename, dirname(filename), profile, args);
}
