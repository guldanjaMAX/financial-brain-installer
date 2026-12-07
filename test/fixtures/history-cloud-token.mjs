// Synthetic AES-GCM fixture in the production cloud-consent envelope format.
// No account credential, OAuth exchange or ambient store is consulted.
export const historyCloudSettings=base=>({CLOUD_GOOGLE_ENABLED:'1',GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',GOOGLE_CLIENT_ID:'fixture',
 GOOGLE_CLIENT_SECRET:'fixture-secret',GOOGLE_TOKEN_SEAL_KEY:Buffer.alloc(32,7).toString('base64'),
 GOOGLE_OAUTH_REDIRECT_URI:base+'/api/oauth/google/callback'});
export async function historyCloudToken(env,state,now) {
 const key=await crypto.subtle.importKey('raw',Buffer.from(env.GOOGLE_TOKEN_SEAL_KEY,'base64'),'AES-GCM',false,['encrypt']);
 const iv=crypto.getRandomValues(new Uint8Array(12)),encoder=new TextEncoder();
 const additionalData=encoder.encode(JSON.stringify(['brain-google-cloud-v1','primary','token',env.GOOGLE_OAUTH_REDIRECT_URI,env.GOOGLE_CLIENT_ID]));
 const value={access_token:'fixture-cloud-token',refresh_token:'fixture-cloud-refresh',consent_state:state,
  scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly',expires_at:now+10*86400000};
 const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},key,encoder.encode(JSON.stringify(value)));
 return JSON.stringify({version:1,iv:Buffer.from(iv).toString('base64'),ciphertext:Buffer.from(ciphertext).toString('base64')});
}
