import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

// Both processes reconstruct the same test-only codec from their scratch home.
export function crashFixtureStorage(home, processRole) {
  if (!isAbsolute(home) || !basename(home).startsWith("brain-qbo-oauth-hardening-")) {
    throw new Error("QuickBooks crash storage requires its temporary fixture home");
  }
  if (process.platform !== "win32") return { backend: "file", platform: "linux", home };
  const key = createHash("sha256").update("QuickBooks crash test codec").update(home).digest();
  const counts = join(home, "runner-calls.txt");
  const note = operation => appendFileSync(counts, `${processRole} ${operation}\n`);
  const ok = (stdout = Buffer.alloc(0)) => ({ status: 0, stdout, stderr: Buffer.alloc(0) });
  const refused = { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };

  return {
    backend: "file",
    platform: "win32",
    home,
    username: "fixture-user",
    environment: { SystemRoot: "C:\\Windows", USERNAME: "fixture-user" },
    runPowerShell(_command, args, { input }) {
      const operation = args[args.indexOf("-Operation") + 1];
      const bytes = Buffer.from(input);
      if (operation === "protect") {
        note(operation);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
        return ok(Buffer.concat([iv, cipher.getAuthTag(), body]));
      }
      if (operation === "unprotect" && bytes.length >= 28) {
        note(operation);
        try {
          const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
          cipher.setAuthTag(bytes.subarray(12, 28));
          return ok(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]));
        } catch {
          return refused;
        }
      }
      return refused;
    },
    runAcl(_command, [path]) {
      const target = relative(home, path);
      if (!target || target.startsWith("..") || isAbsolute(target)) return refused;
      note("acl");
      return readFileSync(path).length === 0 ? ok() : refused;
    },
  };
}
