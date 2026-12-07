import { TEAM_HELP_RECIPIENTS } from "./help-team-recipients.mjs";
import { projectHelpBundle } from "./help-bundle-data.mjs";

export const MAX_SEALED_HELP_BYTES = 2 * 1024 * 1024;
const X25519_RECIPIENT = /^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/u;

export function helpEncryptionAvailable(recipients = TEAM_HELP_RECIPIENTS) {
  return new Set(recipients).size === 2 && recipients.length === 2 &&
    recipients.every(recipient => X25519_RECIPIENT.test(recipient));
}

export async function sealHelpBundle(bundle, recipients = TEAM_HELP_RECIPIENTS, now = Date.now()) {
  if (!helpEncryptionAvailable(recipients)) throw new Error("Help encryption is unavailable");
  const bytes = new TextEncoder().encode(JSON.stringify(projectHelpBundle(bundle, now)));
  if (bytes.length >= MAX_SEALED_HELP_BYTES) throw new Error("Help bundle exceeds its size limit");
  const { Encrypter } = await import("age-encryption");
  const age = new Encrypter();
  for (const recipient of recipients) age.addRecipient(recipient);
  const sealed = await age.encrypt(bytes);
  if (sealed.length > MAX_SEALED_HELP_BYTES) throw new Error("Help bundle exceeds its size limit");
  return Buffer.from(sealed);
}

export async function openHelpBundle(sealed, identity) {
  if (sealed.length === 0 || sealed.length > MAX_SEALED_HELP_BYTES) throw new Error("Invalid sealed help file size");
  const { Decrypter } = await import("age-encryption");
  const age = new Decrypter();
  age.addIdentity(identity);
  const bytes = await age.decrypt(sealed);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
