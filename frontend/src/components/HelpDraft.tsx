import { useState } from "react";

export function HelpDraft({ signedOut = false }: { signedOut?: boolean }) {
  const [message, setMessage] = useState("");
  const [checkup, setCheckup] = useState(false);
  const [draft, setDraft] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  return <section className="slice-help">
    {draft ? <>
      <label>Your draft<textarea value={draft} readOnly onFocus={e => e.target.select()} /></label>
      <div className="slice-actions"><button onClick={async () => {
        try { await navigator.clipboard.writeText(draft); setCopyStatus(signedOut ? "Copied. You can share the draft with your installer." : "Copied. Paste this draft into your connected assistant."); }
        catch { setCopyStatus("Select the draft to copy it on your device."); }
      }}>Copy draft</button><button onClick={() => { setDraft(""); setCopyStatus(""); }}>Edit draft</button></div>
      <p role="status">{copyStatus || "Draft prepared on this device. Nothing shared."}</p>
    </> : <form onSubmit={e => {
      e.preventDefault();
      if (message.trim()) setDraft(["Help with my Brain.", message.trim(), checkup ? "I would like to review a checkup before sharing it." : ""].filter(Boolean).join("\n\n"));
    }}>
      <label>What would you like help with?<textarea value={message} onChange={e => setMessage(e.target.value)} required rows={3} /></label>
      {!signedOut && <label><input type="checkbox" checked={checkup} onChange={e => setCheckup(e.target.checked)} /> Include a request to review a checkup</label>}
      <button disabled={!message.trim()}>Prepare draft</button>
    </form>}
  </section>;
}
