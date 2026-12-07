export function syntheticIndex(env,now){
 const vectors=new Map();let mutation=null,sequence=0;
 const accept=()=>({mutationId:mutation='fixture-mutation-'+(++sequence)});
 env.VECTORIZE={
  upsert:async rows=>{for(const row of rows)vectors.set(row.id,structuredClone(row));return accept();},
  deleteByIds:async ids=>{for(const id of ids)vectors.delete(id);return accept();},
  getByIds:async ids=>ids.map(id=>vectors.get(id)).filter(Boolean),
  describe:async()=>({vectorCount:vectors.size,processedUpToMutation:mutation,processedUpToDatetime:new Date(now()).toISOString()}),
  query:async()=>({matches:[]}),
 };
 const prior=env.AI.run.bind(env.AI);
 env.AI.run=async(model,opts)=>String(model).includes('bge-')?{data:(Array.isArray(opts.text)?opts.text:[opts.text]).map(()=>[0.1,0.2,0.3])}:prior(model,opts);
 return vectors;
}
