import { useState } from "react";
import { api } from "../lib/api";
import { brainSettingsText, type BrainSettingsStatus } from "../lib/brain-settings";
import { useOwnerRead } from "../lib/owner-screens";
import { ChatSummarySetting } from "./Settings";

const readSettings = (signal: AbortSignal) =>
  api<BrainSettingsStatus>("/api/app/brain-settings", {}, signal);

export function BrainSettings() {
  const [attempt, setAttempt] = useState(0);
  const { data, pending } = useOwnerRead(readSettings, true, attempt);
  const text = brainSettingsText(data);
  return <section className="slice-group brain-settings" aria-labelledby="brain-settings-title">
    <div className="slice-line">
      <h2 id="brain-settings-title">Brain settings</h2>
      <button type="button" disabled={pending} onClick={() => setAttempt(n => n + 1)}>
        {pending ? "Checking…" : "Check status"}
      </button>
    </div>
    <ChatSummarySetting />
    <div className="slice-source">
      <div className="slice-line"><strong>Scanned-page reading (OCR)</strong>
        <span role="status">{pending ? "Checking…" : text.ocr}</span>
      </div>
      <small>Reads scanned PDFs for about $0.15-0.39 per 100 pages, inside your daily cap.</small>
      <small>Ask Claude to help change this setting.</small>
    </div>
    <div className="slice-source">
      <strong>Daily load</strong>
      <small role="status">{pending ? "Checking the last run…" : text.daily}</small>
      <small>Schedule and next run unconfirmed. Ask Claude: check my Brain</small>
    </div>
    <div className="slice-source">
      <strong>Drive folders</strong>
      <small role="status">{pending ? "Checking folders…" : `${text.folders}. ${text.loaded}`}</small>
      <small>Ask Claude to add a folder.</small>
    </div>
  </section>;
}
