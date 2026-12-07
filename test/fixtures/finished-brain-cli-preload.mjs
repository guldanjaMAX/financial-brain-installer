// Replace observations only; retain the real dispatcher, collector, evaluator,
// JSON renderer and exit decision. The other preload forbids all host I/O.
import { registerHooks } from 'node:module';
const module = new URL('../../operations/finished-brain.mjs', import.meta.url).href;
const original = `${module}?original`;
registerHooks({ load(url, context, next) {
  if (url !== module) return next(url, context);
  return { format: 'module', shortCircuit: true, source: `
    export * from ${JSON.stringify(original)};
    import { checkFinishedBrain as check } from ${JSON.stringify(original)};
    export function checkFinishedBrain({manifest}) {
      const mode = process.env.BRAIN_TEST_FINISHED_MODE;
      const values = {
        daily: {plan:{enabled:true,ready:true},schedule:{installed:true,enabled:mode!=='no',
          verified:true,plan_matches_registered_definition:true,registered_node_usable:true,registered_runner_usable:true}},
        sources:{complete:true,sources:[{name:'gmail',kind:'gmail',registered:true,
          receipt:{first_stored_ingest_at:'2026-12-01T00:00:00.000Z'}}]},
        bank:[],claude:{reachable:true}
      };
      return check({manifest,readers:Object.fromEntries(Object.entries(values).map(([key,value])=>[key,()=>{
        console.error('TEST_FINISHED_READ:'+key);
        if(mode==='unavailable')throw new Error('private-error-sentinel');
        return value;
      }]))});
    }
  ` };
} });
