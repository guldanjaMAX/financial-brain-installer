// The existing scheduler fixtures store and instrument one specific task.
// Keep the second name independent, including on replacement and deletion.
import { readFileSync } from "node:fs";
import { decodeWindowsTaskXml } from "../../operations/windows-task-contract.mjs";

export function retryTask(initial = null) {
  let text = null, inventory = false;
  function seed(xml) {
    if (Buffer.isBuffer(xml)) xml = decodeWindowsTaskXml(xml);
    text = xml?.includes("<LogonTrigger>") ? xml
      .replace("daily-refresh-v1:", "daily-retry-v1:")
      .replace(/<LogonTrigger>[\s\S]*?<\/LogonTrigger>/u, "")
      .replace("<WakeToRun>true", "<WakeToRun>false")
      .replace("T09:00:00", "T11:00:00")
      .replace("<CalendarTrigger>", "<CalendarTrigger><Repetition><Interval>PT2H</Interval><Duration>PT7H</Duration></Repetition>") : null;
  }
  seed(initial);
  return { seed, run(args) {
    if (inventory && args.includes("/FO")) {
      inventory = false;
      return { status: 0, stdout: '"\\Other\\Control","N/A","Ready"\r\n' };
    }
    if (!args.includes("/TN") || !args[args.indexOf("/TN") + 1].startsWith("\\Financial Brain\\Catch up ")) return null;
    if (args[0] === "/Query") {
      if (text) return { status: 0, stdout: Buffer.from("\ufeff" + text.replace(/^\ufeff/u, ""), "utf16le") };
      inventory = true;
      return { status: 1, stderr: "ERROR: The system cannot find the file specified." };
    }
    if (args[0] === "/Create") {
      if (text && !args.includes("/F")) return { status: 1 };
      text = readFileSync(args[args.indexOf("/XML") + 1], "utf16le");
    } else if (args[0] === "/Change" && text) {
      text = text.replace(/<Settings>([\s\S]*?)<\/Settings>/u, (_, settings) =>
        `<Settings><Enabled>${args.includes("/ENABLE")}</Enabled>${settings.replace(/<Enabled>.*?<\/Enabled>/u, "")}</Settings>`);
    } else if (args[0] === "/Delete" && text) text = null;
    else throw new Error("unexpected retry task operation");
    return { status: 0 };
  } };
}
