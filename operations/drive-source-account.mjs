import { DRIVE_BINDING_MESSAGES } from '../worker/src/lib/drive-account-identity.js';

function bindingError(code) {
  return Object.assign(new Error(DRIVE_BINDING_MESSAGES[code]), {
    code, driveCause: { issue_code: code, stage: 'account_binding' },
  });
}

/** Bound remote readback precedes local checkpoint or document changes. */
export async function bindLocalDriveSource({base,adminKey,source,identity,request,assertOwned}) {
  assertOwned?.();
  let response;
  try {
    response=await request(base+'/api/admin/brain/drive-account',{
      method:'POST',headers:{'X-Admin-Key':adminKey,'Content-Type':'application/json'},
      body:JSON.stringify({source,...identity}),
    },{timeoutMs:30_000,what:'the Drive account binding'});
  } catch (error) {
    throw bindingError(error?.transport==='timeout' ? 'drive_binding_deadline' : 'drive_binding_transport');
  }
  const body=await response.json().catch(()=>null);
  if(!response.ok && typeof body?.error==='string' && Object.hasOwn(DRIVE_BINDING_MESSAGES,body.error)) {
    throw bindingError(body.error);
  }
  if(response.status===503 && body?.paused===true) throw bindingError('drive_binding_write_paused');
  if(!response.ok || body?.bound!==true || body.source!==source || body.account_id!==identity.account_id ||
      body.grant_generation!==identity.grant_generation) throw bindingError('drive_binding_readback_unverified');
  assertOwned?.();return body;
}
