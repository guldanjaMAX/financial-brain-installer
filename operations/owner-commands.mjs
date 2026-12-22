import { startFinalChecks } from "./update-heartbeat.mjs";
import { fork } from "node:child_process";
import { HELP_REFERENCE, HELP_ADDRESS } from "../help-intake-contract.mjs";

const COMPLETE = 0;
const INCOMPLETE = 1;
const OWNER_ACTION = 2;
const ATTENTION = 3;
const MARKER = "SHOW THE OWNER: ";

const UPDATE_HELP = 'Your Brain update needs attention. Say "Help with my Brain".';
const UPDATE_RETRY = 'Your Brain update did not finish. Say "Update my Brain" again to continue.';
const UPDATE_FINISH = "Quit and reopen Claude Code or Codex to connect to your updated Brain.";
export const localUpdateRemedies = Object.freeze({
  UPDATE_BANK_SETTINGS: 'Your bank feed settings need attention before updating, so say "Help with my Brain" to fix them and retry.',
  UPDATE_LAUNCHER_REPAIR: 'The command that opens your Brain needs attention before updating, so say "Help with my Brain" to repair it and retry.',
});
const HELP_KEPT = "Kept on this computer. Nothing was sent.";
const HELP_REVIEW = "Your help note is ready to review. Nothing was sent.";
const HELP_RETRY = 'Your help note could not be finished. Say "Help with my Brain" again.';
const finish = (code, text) => ({ code, text });

async function ownerUpdate(manifestPath, { discover, checkRuntime, runUpdate, write }) {
  let target;
  try { target = discover(manifestPath); } catch {
    return finish(OWNER_ACTION, "This computer could not open the saved Brain location. Open the right Financial Brain folder and ask your installer to check it.");
  }
  if (!target) {
    return finish(OWNER_ACTION, "Open your Financial Brain folder and ask to update your Brain again.");
  }
  if (!checkRuntime()) {
    return finish(OWNER_ACTION, "Open the Financial Brain update on your own computer, then ask to update your Brain again.");
  }
  write("I’ll check and update your Brain. If Cloudflare opens a sign-in window, finish signing in there.");
  let completion;
  try {
    completion = await runUpdate(target.path);
  } catch (error) {
    const code = error?.code;
    if (Object.hasOwn(localUpdateRemedies, code)) return finish(INCOMPLETE, localUpdateRemedies[code]);
    if (["UPDATE_BRAIN_BUSY", "UPDATE_WAITING_FOR_INDEXING"].includes(code)) {
      return finish(INCOMPLETE, 'Your Brain is busy. Wait a few minutes, then say "Update my Brain" again.');
    }
    if (code === "AUTH_REQUIRED") {
      return finish(OWNER_ACTION, 'Finish signing in to Cloudflare on this computer, then say "Update my Brain" again.');
    }
    if (code === "CONFIG_INVALID") {
      return finish(OWNER_ACTION, "This computer could not open your Brain settings. Ask your installer to check the saved Brain location.");
    }
    if (code === "UPDATE_OWNER_CHECK_FAILED") return finish(INCOMPLETE, UPDATE_HELP);
    return finish(INCOMPLETE, UPDATE_RETRY);
  }
  if (completion?.status === "verified" || completion?.updateComplete === true) {
    write(completion.message);
    return finish(COMPLETE, UPDATE_FINISH);
  }
  if (completion?.status === "attention") {
    write(completion.message);
    return finish(ATTENTION, UPDATE_HELP);
  }
  return finish(INCOMPLETE, UPDATE_HELP);
}

// Ignore the update subprocess's descriptors, including inherited output from
// native helpers. Only fixed progress signals and the completion receipt cross IPC.
export function runQuietOwnerUpdate(scriptPath, manifestPath, env, {start = startFinalChecks} = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(scriptPath, ["owner-update", "--internal-run", manifestPath], {
      env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    });
    let receipt;
    let stop;
    let started = false;
    const finishProgress = () => {
      stop?.();
      stop = undefined;
    };
    child.on("message", value => {
      if (value?.finalChecks === true) {
        if (!started && !receipt) stop = start();
        started = true;
      } else if (value?.finalChecks === false) finishProgress();
      else receipt ??= value;
    });
    child.once("error", error => { finishProgress(); reject(error); });
    child.once("close", (status) => {
      finishProgress();
      if (status === 0 && receipt) resolve(receipt.completion);
      else reject(Object.assign(new Error("No verified update completion"), { code: receipt?.code }));
    });
  });
}

async function ownerHelp(manifestPath, { readHelpInput, interactive, runHelp, write }) {
  const input = interactive ? {} : await readHelpInput();
  if (typeof input.note === "string" && /(?:^|[\r\n])SHOW THE OWNER:/u.test(input.note)) {
    return finish(OWNER_ACTION, "Remove the line beginning with SHOW THE OWNER from your note, then review it again.");
  }
  // Prepare mode's JSON contains local approval coordinates. Only the human
  // review is public to the owner command. Piped input can never approve send.
  const result = await runHelp(manifestPath, { ...input, prepare: !interactive }, interactive ? write : () => {});
  switch (result.status) {
    case "prepared":
      write(result.review);
      return finish(COMPLETE, HELP_REVIEW);
    case "local": return finish(COMPLETE, HELP_KEPT);
    case "sent":
      if (typeof result.reference_id === "string" && HELP_REFERENCE.test(result.reference_id)) {
        return finish(COMPLETE, `Your help note was sent. Reference ${result.reference_id}. A team member will reply by email.`);
      }
      // A status without the intake reference is insufficient.
    case "draft-too-long":
    case "draft-unavailable":
    case "draft-offered":
      return finish(OWNER_ACTION, `Delivery was not confirmed. Email ${HELP_ADDRESS} with the reference from your review to check before sending another copy.`);
    case "draft": return finish(COMPLETE, "Your email app was asked to open a draft. Send it from your email app when you’re ready.");
    case "address-needed": return finish(OWNER_ACTION, "Open a local terminal and run the help command there to enter your reply email and review the note.");
    default: return finish(INCOMPLETE, HELP_RETRY);
  }
}

export async function runOwnerCommand(command, args, { write, ...deps }) {
  const update = command === "owner-update";
  let result;
  if (args.length > 1 || args.some(arg => !arg || arg.startsWith("-") || /[\u0000-\u001f\u007f]/u.test(arg))) {
    result = finish(OWNER_ACTION, "Run the owner command by itself, or with the path to your Brain settings file.");
  } else {
    try {
      result = await (update ? ownerUpdate : ownerHelp)(args[0], { ...deps, write });
    } catch {
      result = finish(INCOMPLETE, update ? UPDATE_RETRY : HELP_RETRY);
    }
  }
  write(MARKER + result.text);
  return result.code;
}
