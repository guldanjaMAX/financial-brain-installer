import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cloudflareOAuthChildEnvironment, enableCloudflareOAuthKeyring,
} from "../operations/cloudflare-oauth-session.mjs";

const enabled = process.platform === "win32" && process.env.BRAIN_TEST_WINDOWS_SPACE_KEYRING === "1";

for (const name of ["TestClient", "Test Client"]) {
  test(`Windows keyring setup with synthetic profile "${name}"`, { skip: !enabled }, () => {
    const root = mkdtempSync(join(tmpdir(), "brain-keyring-"));
    try {
      const home = join(root, name);
      const roaming = join(home, "AppData", "Roaming");
      const config = join(roaming, "xdg.config", ".wrangler");
      const binding = join(config, "native", "keyring");
      const environment = cloudflareOAuthChildEnvironment();
      for (const key of Object.keys(environment)) {
        if (/^(home|homedrive|homepath|xdg_.*|npm_config_.*)$/i.test(key)) delete environment[key];
      }
      Object.assign(environment, {
        HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: join(home, "AppData", "Local"),
        npm_config_cache: join(home, "npm-cache"), npm_config_prefix: join(home, "npm-prefix"),
        WRANGLER_SEND_METRICS: "false",
      });
      mkdirSync(home, { recursive: true });
      if (name === "TestClient") {
        // The test runner has no physical console. Reproduce the interactive
        // install with Wrangler's unquoted prefix, which works without spaces.
        mkdirSync(binding, { recursive: true });
        const control = spawnSync("npm", ["install", "@napi-rs/keyring@1.3.0", "--prefix", binding,
          "--no-save", "--no-audit", "--no-fund", "--no-package-lock"], {
          cwd: home, env: environment, shell: true, stdio: "pipe", timeout: 120_000,
        });
        assert.equal(control.status, 0, "unquoted npm prefix control");
      }
      const input = { isTTY: true };
      const output = { isTTY: true };
      // Independently of the parent runner's TTY, the final Wrangler process
      // must load the native binding and persist its protected-storage setting.
      enableCloudflareOAuthKeyring({ environment, input, output, workingDirectory: home });
      const metadata = JSON.parse(readFileSync(join(binding, "node_modules/@napi-rs/keyring/package.json"), "utf8"));
      assert.equal(metadata.version, "1.3.0");
      assert.equal(JSON.parse(readFileSync(join(config, "preferences.json"), "utf8")).keyring_enabled, true);
      assert.equal(existsSync(join(config, "config", "default.toml")), false);
      assert.equal(existsSync(join(config, "config", "default.enc")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
