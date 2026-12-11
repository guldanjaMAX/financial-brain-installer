import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const digest = bytes => createHash("sha256").update(bytes ?? "absent").digest("hex");
const rootOf = home => join(resolve(home), ".brain", "update-local-rollback");
const keyOf = key => hkdfSync("sha256", key, "", "financial-brain/update-connection-rollback/v1", 32);

function privateDirectory(path) {
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error("The private connection backup folder could not be verified.");
  } else mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
}

export function saveUpdateConnectionRollback({ home, durableKey, files }) {
  const root = rootOf(home);
  privateDirectory(dirname(root));
  privateDirectory(root);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(durableKey), iv);
  const payload = files.map(({ snapshot, bytes }) => ({
    snapshot: { ...snapshot, stat: snapshot.stat ? { mode: snapshot.stat.mode } : null,
      bytes: snapshot.bytes?.toString("base64") ?? null },
    before: digest(snapshot.bytes), after: digest(bytes),
  }));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  const bytes = Buffer.from(JSON.stringify({ version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }));
  const path = join(root, `${randomBytes(16).toString("hex")}.json`);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600, flush: true });
  if (!readFileSync(path).equals(bytes)) throw new Error("The connection backup did not pass exact readback.");
  return path;
}

export function restoreUpdateConnectionRollback(path, { home, durableKey, read, restore }) {
  if (dirname(resolve(path)) !== rootOf(home)) throw new Error("The saved connection could not be verified.");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024 ||
      (process.getuid && stat.uid !== process.getuid()) || (process.platform !== "win32" && (stat.mode & 0o077))) throw new Error("The saved connection could not be verified.");
  const envelope = JSON.parse(readFileSync(path, "utf8"));
  const decipher = createDecipheriv("aes-256-gcm", keyOf(durableKey), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const files = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8"));
  const prepared = files.map(file => {
    const snapshot = { ...file.snapshot, bytes: file.snapshot.bytes === null ? null : Buffer.from(file.snapshot.bytes, "base64") };
    const current = read(snapshot.path);
    if (![file.before, file.after].includes(digest(current.bytes))) throw new Error("The Claude connection changed after the update; ask your installer to review it before restoring.");
    return { snapshot, current };
  });
  for (const { snapshot, current } of prepared.reverse()) if (!restore(snapshot, current)) throw new Error("The saved Claude connection did not pass exact restoration.");
  return Object.freeze({ verified: true });
}
