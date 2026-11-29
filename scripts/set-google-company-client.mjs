#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GOOGLE_COMPANY_CLIENT_FILE, parseGoogleCompanyClient, readDesktopOAuthClient,
} from "../connectors/google-auth.mjs";

function replaceConfig(path, bytes) {
  const pending = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(pending, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(pending, path);
  } catch {
    try { unlinkSync(pending); } catch { /* The original failure takes priority. */ }
    throw new Error("Could not save the Financial Brain Google app configuration.");
  }
}

export function setGoogleCompanyClient(args, {
  read = readFileSync, write = replaceConfig, path = fileURLToPath(GOOGLE_COMPANY_CLIENT_FILE),
} = {}) {
  const [option, download, modifier] = args;
  const clear = option === "--clear" && args.length === 1;
  if (!clear && !(option === "--client-json" && download && !download.startsWith("-") &&
      (args.length === 2 || (args.length === 3 && modifier === "--without-secret")))) {
    throw new Error("Use --client-json <download> [--without-secret] or --clear.");
  }
  const pair = clear ? null : readDesktopOAuthClient(download, (source, encoding) => {
    const contents = read(source, encoding);
    const data = JSON.parse(contents.replace(/^\uFEFF/, ""));
    if (Object.hasOwn(data, "web")) throw new Error();
    return contents;
  });
  const config = {
    schema: 1,
    app_name: "Financial Brain",
    client_id: pair?.clientId ?? "",
    client_secret: "",
    review_state: "in_review",
  };
  parseGoogleCompanyClient(config);
  try {
    write(path, JSON.stringify(config, null, 2) + "\n");
  } catch {
    throw new Error("Could not save the Financial Brain Google app configuration.");
  }
  return "Financial Brain Google app configuration saved. Secret present no.";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(setGoogleCompanyClient(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
