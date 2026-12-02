/** Private, content-free evidence from the capture process started by launchd. */
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve, dirname, join } from "node:path";

export const captureStatePath = (path) => join(dirname(resolve(path)), ".brain-ingest-imessage.json");
const proofPath = (path) => join(dirname(resolve(path)), ".brain-ingest-imessage.json.capture-proof");

export function writeImessageCaptureProof(path, proof) {
  const id = randomUUID();
  const target = proofPath(path);
  const staged = `${target}.tmp-${id}`;
  let lastCaptured;
  if (proof.last_captured_at == null) {
    try {
      const previous = readImessageCaptureProof(path)?.last_captured_at;
      if (typeof previous === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(previous) &&
          Number.isFinite(Date.parse(previous))) lastCaptured = previous;
    } catch { /* Old metadata must never stop the current capture proof. */ }
  }
  try {
    writeFileSync(staged, JSON.stringify({ id, ...proof,
      ...(lastCaptured ? { last_captured_at: lastCaptured } : {}),
    }), { flag: "wx", mode: 0o600 });
    renameSync(staged, target);
  } finally {
    try { unlinkSync(staged); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function readImessageCaptureProof(path) {
  try {
    const file = proofPath(path);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
        (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}
