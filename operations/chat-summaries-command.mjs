import { confirmedConversationPolicy, CONVERSATION_POLICY_PATH } from "../worker/src/lib/conversation-memory-contract.js";

export async function runChatSummariesCommand([action, manifestPath, ...extra], {
  loadManifest, resolveBaseUrl, resolveAdminKey, request, writeGuide, write,
}) {
  if (!["on", "off", "status"].includes(action) || !manifestPath || manifestPath.startsWith("-") || extra.length) {
    throw new Error("Usage: brain chat-summaries on|off|status <manifest>");
  }
  const { m, path: p } = loadManifest(manifestPath);
  if (!m.brain?.domain) throw new Error("Chat summaries need the Brain's saved address in the manifest.");
  const base = await resolveBaseUrl(m, null);
  const headers = { "X-Admin-Key": resolveAdminKey(p, { ignoreEnvironment: true }) };
  const body = action === "status" ? null : { conversation_summaries_enabled: action === "on" };
  const endpoint = base + CONVERSATION_POLICY_PATH;
  const readPolicy = async (options = {}) => {
    const response = await request(endpoint, { headers, ...options });
    const policy = response.ok ? await response.json() : null;
    if (!confirmedConversationPolicy(policy)) throw new Error("The Brain could not confirm the chat summary setting. Run status to check the saved policy.");
    return policy;
  };
  const policy = body ? await readPolicy({ method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body) }) : await readPolicy();
  if (body && policy.conversation_summaries_enabled !== body.conversation_summaries_enabled) {
    throw new Error("The chat summary setting changed concurrently. Run status to check the saved policy.");
  }
  write(`Chat summaries: ${policy.conversation_summaries_enabled ? "ON" : "OFF"} (policy revision ${policy.revision}).`);
  if (!body) {
    const status = ["Can save", "Read only", "Needs approval"].includes(policy.save_status) ? policy.save_status : "Unknown";
    const last = policy.last_saved_at;
    write(`Local owner access · ${status}`);
    write(`Last saved in this Brain · ${last === null ? "Never" :
      typeof last === "string" && Number.isFinite(Date.parse(last)) ? new Date(last).toISOString() : "Unknown"}`);
  }
  if (!body || policy.revision === 0) return policy;

  const unconfirmed = [];
  const options = { conversationSummariesEnabled: policy.conversation_summaries_enabled };
  for (const [file, assistant] of [["CLAUDE.md", "claude"], ["AGENTS.md", "codex"]]) {
    try {
      const outcome = writeGuide(p, assistant, options);
      if (!["written", "verified"].includes(outcome.status)) unconfirmed.push(file);
    } catch {
      unconfirmed.push(file);
    }
  }
  const current = await readPolicy();
  if (current.revision !== policy.revision) throw new Error("The chat summary setting changed while the guides were being updated. Reapply the current setting to refresh the guides.");
  if (unconfirmed.length) throw new Error(`The Brain confirmed the setting. It could not confirm the managed guidance in ${unconfirmed.join(" and ")}. Reapply the setting after the guide is available.`);
  write("Claude Code and Codex guides updated. Reopen the chat apps or refresh their Brain connection to see the current tools.");
  return policy;
}
