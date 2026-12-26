// Reuse the daily action, hidden host and strict Task Scheduler XML reader.
// Like the history task, check again on owner logon and resume from sleep.
import { createHash } from "node:crypto";
import { escapeTaskXml } from "./daily-refresh-scheduler.mjs";
import { observedWindowsContract, windowsTaskDescription } from "./windows-task-contract.mjs";

const resume = '<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name="Microsoft-Windows-Power-Troubleshooter"] and EventID=1]]</Select></Query></QueryList>';

export function observeRepeatingTask(identity, serialized, { resolveUserId } = {}) {
  const sid = /^sid:(S-1-\d+(?:-\d+)+)$/u.exec(identity.principal)?.[1];
  const { valid, contract } = observedWindowsContract(serialized, {
    repetition: true, historyLoadOwnerSid: sid, resolveUserId,
  });
  const { task_enabled, ...immutable } = contract;
  const definition_hash = /:(sha256:[a-f0-9]{64})$/u.exec(windowsTaskDescription(serialized))?.[1];
  return { identity, serialized, definition_hash, native_contract: contract, native_contract_valid: valid,
    native_definition_hash: valid ? "sha256:" + createHash("sha256").update(JSON.stringify(immutable)).digest("hex") : null };
}

export function repeatWindowsTask(base, interval) {
  const wake = base.logon_trigger
    ? "<EventTrigger><Enabled>true</Enabled><Subscription>" + escapeTaskXml(resume) + "</Subscription><Delay>PT1M</Delay></EventTrigger>"
    : "";
  const serialized = base.serialized
    .replace("<CalendarTrigger>", "<CalendarTrigger><Repetition><Interval>" + interval +
      "</Interval><Duration>P1D</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>")
    .replace("</Triggers>", wake + "</Triggers>")
    .replace("<WakeToRun>true", "<WakeToRun>false");
  const observed = observeRepeatingTask(base.identity, serialized);
  if (!observed.native_contract_valid || observed.definition_hash !== base.definition_hash ||
      observed.native_contract.repetition_interval !== interval ||
      (wake && observed.native_contract.wake_trigger?.subscription !== resume)) {
    throw new Error("The saved task could not be checked.");
  }
  return Object.freeze({ ...base, ...observed });
}
