/** Vendor vocabulary is supplied only by a reviewed native trace. No built-in waiver. */
import { installerBinding, installerPause, installerErrorCode, installerText, verifiedInstallerSession } from './installer-session.mjs';

const KEYS=Object.freeze({enter:'\r',escape:'\u001b',up:'\u001b[A',down:'\u001b[B',space:' '});
const fixed = code => {throw installerPause(code);};
export function createInstallerDoctor({session,binding,policy,process: vendor}={}) {
  const pin=installerBinding(binding);
  if(!policy || policy.schema!==1 || typeof policy.toolVersion!=='string' || !Array.isArray(policy.states) ||
    !vendor || typeof vendor.version!=='function' || typeof vendor.start!=='function')fixed('INSTALLER_DOCTOR_POLICY_INVALID');
  installerText(policy.toolVersion);
  const states=new Map();
  for(const state of policy.states) {
    if(!state || Object.keys(state).sort().join(',')!=='id,key,semantic' || !/^[a-z][a-z0-9._-]{0,63}$/.test(state.id) ||
      states.has(state.id) || !['continue_check','finish_check','cancel'].includes(state.semantic) || !Object.hasOwn(KEYS,state.key))fixed('INSTALLER_DOCTOR_POLICY_INVALID');
    states.set(state.id,Object.freeze({...state}));
  }
  const traceReviewed=policy.traceReviewed===true && /^[a-f0-9]{64}$/.test(policy.traceDigest??'');
  let used=false;
  return Object.freeze({
    compatibility:traceReviewed?'reviewed-trace':'unproved-pending-pc',
    async run() {
      if(used)fixed('INSTALLER_DOCTOR_REPLAY');used=true;
      const verified=await verifiedInstallerSession(session);
      let version;
      try {version=await vendor.version();}catch{fixed('INSTALLER_DOCTOR_PROCESS_FAILED');}
      if(version!==policy.toolVersion)fixed('INSTALLER_DOCTOR_VERSION_DRIFT');
      // Fixture policies can exercise the adapter, but cannot start a production vendor.
      if(!traceReviewed && vendor.fixture!==true)fixed('INSTALLER_DOCTOR_TRACE_REQUIRED');
      let child, seen=0;
      try {
        child=await vendor.start({ttyRequired:true});
        if(child?.isTTY!==true || typeof child.states?.[Symbol.asyncIterator]!=='function' || typeof child.writeKey!=='function')fixed('INSTALLER_DOCTOR_TTY_REQUIRED');
        for await(const event of child.states) {
          seen++;
          // No terminal bytes or vendor-provided copy enters the prompt channel.
          if(!event || Object.keys(event).join(',')!=='stateId' || !states.has(event.stateId))fixed('INSTALLER_DOCTOR_UNKNOWN_STATE');
          const state=states.get(event.stateId);
          if(state.semantic==='cancel')fixed('INSTALLER_DOCTOR_CANCELLED');
          const answer=await verified.askSetup('doctor.action',{toolVersion:policy.toolVersion,stateId:state.id},pin);
          if(answer.action!=='approve'||answer.value!==true)fixed('INSTALLER_DOCTOR_CANCELLED');
          await child.writeKey(KEYS[state.key]);
        }
        const result=await child.result();
        if(result?.error || result?.status!==0)fixed('INSTALLER_DOCTOR_PROCESS_FAILED');
        return Object.freeze({status:'passed',statesReached:seen,compatibility:traceReviewed?'reviewed-trace':'unproved-pending-pc'});
      } catch(error) {
        // requestPause belongs to this child only. Never terminate another process.
        try {await child?.requestPause?.();}catch{}
        throw installerPause(installerErrorCode(error,'INSTALLER_DOCTOR_PROCESS_FAILED'));
      }
    },
  });
}
