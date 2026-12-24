/** Graph mail reader. No write scopes, redirects, logs or cursor writes. Attachment bytes only through `file`. */
import { microsoftCloudAccessToken, markMicrosoftReconnect } from './microsoft-consent.js';
import { withFirstPartySourceProvenance } from './provenance-receipt.js';
export const GRAPH_ORIGIN='https://graph.microsoft.com';
export const OUTLOOK_FOLDERS=Object.freeze(['inbox','sentitems','archive']);
export const OUTLOOK_PREFER='IdType="ImmutableId", outlook.body-content-type="text"';
const fields='id,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,lastModifiedDateTime,internetMessageId,conversationId,body,hasAttachments,webLink';
const fail=code=>{throw Object.assign(new Error('Outlook refresh needs attention.'),{code});};
export function graphId(id){return typeof id==='string' && id.length>0 && id.length<=1024 && !/[\s\u0000-\u001f\u007f]/.test(id);}
const encodedId=id=>encodeURIComponent(id).replaceAll("'",'%27');
export function deltaUrl(folder,link=null,folderId=folder){
 if(!OUTLOOK_FOLDERS.includes(folder)||!graphId(folderId))fail('cursor');
 const path=`/v1.0/me/mailFolders/${encodedId(folderId)}/messages/delta`;
 if(link===null)return `${GRAPH_ORIGIN}${path}?$select=id&$top=10`;
 const u=new URL(link),decoded=decodeURIComponent(u.pathname);
 const paths=[`/v1.0/me/mailFolders/${folderId}/messages/delta`,
  `/v1.0/me/mailFolders('${folderId.replaceAll("'","''")}')/messages/delta`];
 if(link.length>16000 || u.origin!==GRAPH_ORIGIN || u.username || u.password || u.hash || !paths.includes(decoded))fail('cursor');
 return u.href;
}
export function createOutlookReader({env,expectedConsent,transport,accessToken=microsoftCloudAccessToken}){
 // With `limit` the answer is one attached file: its bytes, or null when Microsoft does not hand it over.
 async function request(url,budget,limit=null){
  const token=await accessToken(env,{expectedStateHash:expectedConsent,transport:(u,o)=>budget.request(u,o,{metadata:true})});
  if(token.code)fail(token.reason??'needs_reconnect');
  const response=await (transport??((u,o)=>budget.request(u,o,{scopedPermission:limit!==null})))(url,{method:'GET',redirect:'manual',
    headers:{Authorization:'Bearer '+token.accessToken,Prefer:OUTLOOK_PREFER}});
  if(response.redirected || response.status>=300&&response.status<400){void response.body?.cancel();fail('redirect');}
  if(response.status===401 || response.status===403 && /claims=|insufficient_claims/i.test(response.headers.get('WWW-Authenticate')??'')){
   await response.body?.cancel();await markMicrosoftReconnect(env,expectedConsent);fail('needs_reconnect');
  }
  if(limit!==null&&[400,403,404,405,406,410,415,422].includes(response.status)){await response.body?.cancel();return null;}
  if(response.status===403){await response.body?.cancel();await markMicrosoftReconnect(env,expectedConsent);fail('needs_reconnect');}
  if(response.status===410){await response.body?.cancel();fail('cursor_expired');}
  if(response.status===429 || response.status===503){
   const after=response.headers.get('Retry-After');await response.body?.cancel();
   const at=/^\d{1,8}$/.test(after??'')?Date.now()+Number(after)*1000:Date.parse(after??'');
   throw Object.assign(new Error('Outlook refresh paused.'),{code:response.status===429?'throttled':'provider_unavailable',retryAt:Number.isFinite(at)?Math.max(Date.now()+1000,at):Date.now()+60000});
  }
  if(!response.ok){await response.body?.cancel();fail(response.status===404?'not_found':'provider_unavailable');}
  // Production transport is the runner's bounded stream reader; this extra cap
  // also protects direct mock/injected readers without trusting Content-Length.
  const reader=response.body?.getReader();if(!reader)fail('provider_response');
  const parts=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>(limit??2*1024*1024))fail('response_too_large');parts.push(value);}}
  finally{void reader.cancel();reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;for(const p of parts){bytes.set(p,offset);offset+=p.length;}
  if(limit!==null)return bytes;
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail('provider_response');}
 }
 return {
  async folder(alias,budget){
   if(!OUTLOOK_FOLDERS.includes(alias))fail('cursor');
   const data=await request(`${GRAPH_ORIGIN}/v1.0/me/mailFolders/${alias}?$select=id`,budget);
   if(!graphId(data?.id))fail('provider_response');return data.id;
  },
  async page(folder,link,budget,folderId){
   budget.page();const data=await request(deltaUrl(folder,link,folderId),budget);
   if(!Array.isArray(data.value) || data.value.length>100 || Boolean(data['@odata.nextLink'])===Boolean(data['@odata.deltaLink']))fail('provider_response');
   const next=data['@odata.nextLink']??null,delta=data['@odata.deltaLink']??null;
   if(next)deltaUrl(folder,next,folderId);if(delta)deltaUrl(folder,delta,folderId);if(next!==null&&next===link)fail('cursor');
   const items=data.value.map(m=>{if(!graphId(m?.id))fail('provider_response');return {id:m.id,removed:Boolean(m['@removed'])};});
   return {items,next,delta};
  },
  async message(id,budget){
   if(!graphId(id))fail('cursor');
   let data;
   try{data=await request(`${GRAPH_ORIGIN}/v1.0/me/messages/${encodeURIComponent(id)}?$select=${fields}`,budget);}
   catch(error){
    if(error.code==='not_found')return null; // Deleted since the list was made.
    if(error.code==='response_too_large')return outlookMailNotKept(id,'it is too big');
    throw error;
   }
   if(data.id!==id || typeof data.body?.content!=='string' || !['text','html'].includes(data.body.contentType?.toLowerCase()))fail('provider_response');
   let attachments=[];
   {
    // Graph's flag excludes inline attachments. Always list metadata, with no
    // contentBytes or attachment $value in the selected representation.
    const base=`${GRAPH_ORIGIN}/v1.0/me/messages/${encodeURIComponent(id)}/attachments`;
    let url=base+'?$select=id,name,contentType,size,isInline&$top=100';
    for(let page=0;url;page++){
     if(page>=3)fail('attachment_metadata_incomplete');
     const a=await request(url,budget);if(!Array.isArray(a.value) || a.value.length>100)fail('provider_response');
     for(const item of a.value){if(!graphId(item.id) || typeof item.name!=='string' || !Number.isSafeInteger(item.size)||item.size<0)fail('provider_response');
      attachments.push({id:item.id,name:item.name,type:item.contentType??null,size:item.size,inline:item.isInline===true});}
     url=a['@odata.nextLink']??null;
     if(url){const u=new URL(url);if(u.origin!==GRAPH_ORIGIN||u.pathname!==new URL(base).pathname||u.username||u.password||u.hash)fail('cursor');
      u.searchParams.set('$select','id,name,contentType,size,isInline');url=u.href;}
    }
   }
   return outlookEnvelope(data,attachments);
  },
  async file(id,attachment,budget,limit){
   if(!graphId(id)||!graphId(attachment))return null;
   return request(`${GRAPH_ORIGIN}/v1.0/me/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachment)}/$value`,budget,limit);
  }
 };
}
function plain(html){return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ').replace(/<br\s*\/?>|<\/(p|div|li)>/gi,'\n')
 .replace(/<[^>]+>/g,' ').replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"')
 .replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const v=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return v>0&&v<=0x10ffff?String.fromCodePoint(v):'\ufffd';}).trim();}
/** One mail never stops the rest of the mailbox. What cannot be kept is said in its own place. */
export function outlookMailNotKept(id,why,mail={}){
 const when=mail.occurred_at??null;
 return withFirstPartySourceProvenance({source_type:'outlook',source_id:'outlook:message:'+id,title:'An email that is not in your Brain',
  content:`An email ${when?`from ${when.slice(0,10)} `:''}is not in your Brain: ${why}. Open it in Outlook to read it.`,
  occurred_at:when,date_source:when?'provider':'none',date_reliable:when!==null,uri:`outlook://message/${encodeURIComponent(id)}`,
  metadata:{workload:'outlook',message_id:id,original_received_at:when,attachments:[],attachments_omitted:mail.metadata?.attachments?.length>0,
   attachment_contents_read:false}},{textSource:'native',textReliable:true});
}
/** A longer text does not fit in one record. Its start is kept, with a line that says so. */
export function shortenOutlookMail(envelope,{size,overlap},maxChunks=20){
 const most=size+(maxChunks-1)*(size-overlap),end='\n\n(This email is longer. The rest of it is not in your Brain; open it in Outlook to read it all.)';
 if(envelope.content.length<=most)return envelope;
 const start=envelope.content.slice(0,most-end.length),cut=Math.max(start.lastIndexOf('\n'),start.lastIndexOf(' '));
 return {...envelope,content:(cut>start.length-2000?start.slice(0,cut):start.replace(/[\ud800-\udbff]$/,''))+end,metadata:{...envelope.metadata,text_shortened:true}};
}
export async function outlookEnvelope(m,attachments){
 // Mail from a scanner or a phone often has no words of its own. It is still mail, and its files count.
 const text=m.body.contentType.toLowerCase()==='html'?plain(m.body.content):m.body.content,body=text.trim()?text:'(This email has no text of its own.)';
 const address=r=>r?.emailAddress?.address??'';
 const content=[`Subject: ${m.subject??'(no subject)'}`,`From: ${address(m.from)}`,
  `To: ${(m.toRecipients??[]).map(address).join(', ')}`,`Cc: ${(m.ccRecipients??[]).map(address).join(', ')}`,
  `Date: ${m.receivedDateTime??''}`,attachments.length?'Attachments: '+attachments.map(a=>a.name).join(', '):'', '',body].filter(x=>x!==null).join('\n');
 const when=typeof m.receivedDateTime==='string'&&/Z$/.test(m.receivedDateTime)&&Number.isFinite(Date.parse(m.receivedDateTime))?new Date(m.receivedDateTime).toISOString():null;
 const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(content))),x=>x.toString(16).padStart(2,'0')).join('');
 return withFirstPartySourceProvenance({source_type:'outlook',source_id:'outlook:message:'+m.id,content,content_hash:hash,
  title:(m.subject??'Outlook message').slice(0,200),occurred_at:when,date_source:when?'provider':'none',date_reliable:when!==null,
  uri:`outlook://message/${encodeURIComponent(m.id)}`,partial_flags:attachments.length?{attachments_omitted:true,attachments_omitted_count:attachments.length}:{},
  metadata:{workload:'outlook',message_id:m.id,internet_message_id:m.internetMessageId??null,conversation_id:m.conversationId??null,
   original_received_at:m.receivedDateTime??null,attachments,attachments_omitted:attachments.length>0,
   ...(attachments.length?{original_sent_at:m.sentDateTime??null,sender:[m.from?.emailAddress?.name,address(m.from)&&`<${address(m.from)}>`].filter(Boolean).join(' ')||null}:{}),
   attachment_contents_read:false}}, {textSource:'native',textReliable:true});
}
