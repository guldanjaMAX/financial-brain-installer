import { createLaptopRefreshBridge } from './laptop-refresh-bridge.mjs';
import { loadTokensReadOnly, createTokenProvider } from '../connectors/google-auth.mjs';
import { chunkText } from '../worker/src/lib/store.js';
import { normalizeGmailSince } from '../worker/src/lib/gmail-policy.js';
import {attachmentParts,gmailTransferEnvelope} from '../worker/src/lib/gmail-attachment-state.js';
import { GMAIL_CURSOR_FORMAT, GMAIL_BRIDGE_VERSION, GMAIL_ORIGINS, parseGmailBinding,
  createGmailProposalReader, transitionGmailProposal, gmailRefreshError } from '../worker/src/lib/gmail-refresh-protocol.js';

/** Local Google acquisition, private Worker commit; no local D1 capability. */
export async function createGmailLaptopBridge({client,state,transport=globalThis.fetch,tokenProvider,
  loadStore=loadTokensReadOnly,storageOptions,now,limits}={}) {
  parseGmailBinding(state.binding);
  if(state.kind!=='gmail' || state.cursorFormat!==GMAIL_CURSOR_FORMAT || state.bridgeVersion!==GMAIL_BRIDGE_VERSION)throw gmailRefreshError();
  let provider=tokenProvider,activeBudget;
  async function access(budget) {
    activeBudget=budget;
    // This runs only after the remote source lease is acquired. Tests inject a
    // token provider, so no test enters the machine's credential lookup path.
    if(!provider) {
      const store=loadStore(storageOptions).google;
      if(!store?.refresh_token || !store.scopes?.includes('gmail'))throw gmailRefreshError();
      provider=createTokenProvider({clientId:store.client_id,clientSecret:store.client_secret,refreshToken:store.refresh_token,
        requestTimeoutMs:15000,fetchImpl:(url,options)=>activeBudget.request(url,options,{metadata:true})});
    }
    return provider();
  }
  const reader=createGmailProposalReader({binding:state.binding,sourceName:state.source,deps:budget=>({
    reserveBytes:n=>budget.requireBytes(n),
    accessToken:'local-provider',transport:async(url,options)=>budget.request(url,{...options,
      headers:{...options.headers,Authorization:'Bearer '+await access(budget)}},
    {metadata:/\/(history|profile)$/.test(new URL(url).pathname),base64:/\/attachments\//.test(new URL(url).pathname)})})});
  const adapter={binding:state.binding,cursorFormat:GMAIL_CURSOR_FORMAT,bridgeVersion:GMAIL_BRIDGE_VERSION,origins:GMAIL_ORIGINS,
    async next(args) {
      const proposal=await reader(args);
      if(proposal.result?.envelope) {
        const original=proposal.result.envelope;
        const safe=gmailTransferEnvelope(original);
        if(safe)proposal.result.envelope=safe;
        else if(proposal.type==='message')proposal.result={outcome:'unsupported',source_type:original.source_type,source_id:original.source_id};
        else throw gmailRefreshError();
      }
      const transition=transitionGmailProposal(proposal,args.cursor);
      const envelope=proposal.type==='attachment'
        ? proposal.result?.envelope?attachmentParts(proposal.result.envelope,args.context?.geometry)[0]:args.context?.stagedPart
        :proposal.result?.envelope;
      return {proposal,...transition,textBytes:envelope?new TextEncoder().encode(envelope.content).length:0,
        chunks:envelope?chunkText(envelope.content,{header:envelope.title?'['+envelope.title+']':'',...(args.context?.geometry??{})}).length:0};
    }};
  // The shared bridge meters all acquisition; pass its transport explicitly.
  const bridge=createLaptopRefreshBridge({client,adapter,now,limits,transport});
  return {...bridge,async run(input) {const result=await bridge.run(input);return {...result,...(result.status==='partial'?{more_history:true,gmail_window_stalled:true}:{})};}};
}

export function configuredGmailLaptopBridge({client,manifest,access={}}) {
  return async state=>{
    const binding=parseGmailBinding(state.binding);
    if(normalizeGmailSince(manifest.corpora?.gmail?.since)!==binding.since)throw gmailRefreshError();
    return createGmailLaptopBridge({client,state,...access});
  };
}
