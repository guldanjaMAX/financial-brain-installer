import { dirname, join } from "node:path";
import { GOOGLE_COMPANY_CLIENT_REFUSAL, loadGoogleCompanyClient, parseGoogleCompanyClient,
  readDesktopOAuthClient, tokenStorageStatus } from "./google-auth.mjs";

export const GOOGLE_INSTALL_KIT_FILENAME = "financial-brain-google-client.json";
export const GOOGLE_INSTALL_KIT_PACKAGE_EXCLUSION = `!**/${GOOGLE_INSTALL_KIT_FILENAME}`;
export const GOOGLE_INSTALL_KIT_NOTICE = "The install kit did not provide a usable Financial Brain Google app file.";
export const GOOGLE_MANUAL_SETUP = "Set up a Google Desktop OAuth client and run " +
  "brain connect google --client-json <file> --scopes drive,gmail. " +
  "See docs/google-oauth-setup.md for Google Workspace and personal Gmail steps.";

export function readGoogleInstallKit(manifestPath, read) {
  try {
    const { clientId, clientSecret } = readDesktopOAuthClient(
      join(dirname(manifestPath), GOOGLE_INSTALL_KIT_FILENAME), read,
    );
    return parseGoogleCompanyClient({
      schema: 1,
      app_name: "Financial Brain",
      client_id: clientId,
      client_secret: clientSecret,
      review_state: "in_review",
    });
  } catch {
    return null;
  }
}

export function selectGoogleConnectClient(flags, downloaded, environment, prior, readCompanyConfig, die, {
  kitClient, kitUnavailable = false, companyClientIds = [], write,
} = {}) {
  let company;
  let refused = false;
  try {
    company = loadGoogleCompanyClient(readCompanyConfig);
  } catch {
    refused = true;
  }
  const priorIsCompany = prior?.client_origin === "company" ||
    (prior?.client_origin === undefined && !!company && prior?.client_id === company.clientId);
  // A successful switch replaces the active grant, but that must not make
  // a withdrawn company ID usable as an owner's Desktop client later.
  const knownCompanyIds = new Set(Array.isArray(companyClientIds) ? companyClientIds : []);
  if (priorIsCompany && prior.client_id) knownCompanyIds.add(prior.client_id);
  const stored = prior?.client_id ? {
    clientId: prior.client_id,
    clientSecret: prior.client_secret,
    reused: true,
  } : null;

  let selected;
  let companyOrigin = false;
  if (kitClient) {
    selected = kitClient;
    companyOrigin = true;
  } else if (flags.app === "company") {
    if (refused) die(GOOGLE_COMPANY_CLIENT_REFUSAL);
    if (!company) die("The Financial Brain Google app is unavailable in this release.");
    selected = company;
    companyOrigin = true;
  } else if (downloaded) {
    selected = downloaded;
  } else if (flags["stored-client"]) {
    if (!stored) die("No Google client is saved on this computer. Follow the Google setup guide first.");
    selected = priorIsCompany && company ? company : stored;
    companyOrigin = priorIsCompany;
  } else if (environment.GOOGLE_CLIENT_ID) {
    const clientId = environment.GOOGLE_CLIENT_ID;
    // An omitted launcher secret can be filled in only for the same client.
    const clientSecret = environment.GOOGLE_CLIENT_SECRET ||
      (clientId === stored?.clientId ? stored.clientSecret : null);
    selected = { clientId, clientSecret };
  } else if (stored && !priorIsCompany) {
    selected = stored;
  } else if (flags.app !== "own") {
    selected = company;
    companyOrigin = !!selected;
  }

  if (!selected) {
    if (refused && flags.app !== "own") die(GOOGLE_COMPANY_CLIENT_REFUSAL);
    if (kitUnavailable) write(GOOGLE_INSTALL_KIT_NOTICE);
    die(GOOGLE_MANUAL_SETUP);
  }
  // Any selection of the configured company ID takes its current release pair.
  if (company && (kitClient || selected.clientId === company.clientId)) {
    if (kitClient && (kitClient.clientId !== company.clientId || kitClient.clientSecret !== company.clientSecret)) {
      write("The Financial Brain Google app configured in this release takes precedence over the install kit.");
    }
    selected = company;
  }
  companyOrigin ||= selected === company ||
    knownCompanyIds.has(selected.clientId);
  if (companyOrigin && flags.app === "own") die("Choose a client from your own Google app.");
  if (companyOrigin && refused) die(GOOGLE_COMPANY_CLIENT_REFUSAL);
  // Supplying the old company ID through another path cannot opt in to reusing it.
  if (companyOrigin && selected !== company && selected !== kitClient && !flags["stored-client"]) {
    die("This Google client is no longer configured for the Financial Brain app. Use --stored-client to reconnect.");
  }
  if (companyOrigin && flags.testing) die("--testing is only for your own Google app.");
  const testing = !companyOrigin && (flags.testing === true ||
    (selected.clientId === prior?.client_id && prior?.oauth_testing === true));
  if (companyOrigin) knownCompanyIds.add(selected.clientId);
  return { ...selected, clientOrigin: companyOrigin ? "company" : "own", testing, knownCompanyIds: [...knownCompanyIds] };
}

export function requireProtectedGoogleConnectStore(options, die) {
  const inspectStatus = options.googleTokenStorageStatus ?? tokenStorageStatus;
  let status;
  try {
    status = inspectStatus(options.googleStorageOptions);
  } catch {
    // Storage errors can carry environment values or paths.
  }
  const platform = options.googleStorageOptions?.platform ?? process.platform;
  // A legacy-file status describes the old credential. A subsequent save
  // uses the Keychain on macOS or the DPAPI file backend on Windows.
  if (!status || status.error ||
      !((platform === "darwin" && ["keychain", "legacy-file"].includes(status.backend)) ||
        (platform === "win32" && ["file", "legacy-file"].includes(status.backend)))) {
    die("The Financial Brain Google app needs this computer's protected store. Nothing was changed.");
  }
}
