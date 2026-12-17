import vm from 'node:vm';
import {readFileSync,realpathSync} from 'node:fs';
import {resolve,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {webcrypto} from 'node:crypto';
const root=realpathSync(fileURLToPath(new URL('../../src',import.meta.url)));
const context=vm.createContext({crypto:webcrypto,TextEncoder,TextDecoder,Uint8Array,Uint8ClampedArray,
  ArrayBuffer,DataView,Uint32Array,Int32Array,Uint16Array,Int16Array,Int8Array,Float32Array,Float64Array,
  URL,URLSearchParams,Request,Response,Headers,Blob,ReadableStream,WritableStream,TransformStream,
  AbortController,AbortSignal,atob,btoa,setTimeout,clearTimeout,setInterval,clearInterval,queueMicrotask,
  structuredClone,performance,console:{log(){},warn(){},error(){}},
  fetch(){throw Error('VM_NETWORK_FORBIDDEN');}});
const modules=new Map();let links=0;
function target(specifier,parent=root+sep+'index.js') {
  links++;
  if(!specifier.startsWith('.'))throw Error('RAW_WORKER_BARE_IMPORT: '+specifier);
  const path=realpathSync(resolve(dirname(parent),specifier));
  if(!path.startsWith(root+sep))throw Error('RAW_WORKER_IMPORT_OUTSIDE_UPLOAD');
  return path;
}
const linker=(specifier,parent)=>moduleAt(target(specifier,parent.identifier));
function moduleAt(path) {
  if(modules.has(path))return modules.get(path);
  const module=new vm.SourceTextModule(readFileSync(path,'utf8'),{context,identifier:path,
    initializeImportMeta(meta){meta.url='file://'+path;},
    async importModuleDynamically(specifier,parent) {
      const child=moduleAt(target(specifier,parent.identifier));
      if(child.status==='unlinked')await child.link(linker);
      if(child.status==='linked')await child.evaluate();
      return child;
    }});
  modules.set(path,module);return module;
}
try {
  const entry=moduleAt(root+sep+'index.js');await entry.link(linker);await entry.evaluate();
  const extractor=moduleAt(resolve(root,'lib/gmail-attachment-extract.js'));
  if(extractor.status==='unlinked')await extractor.link(linker);
  if(extractor.status==='linked')await extractor.evaluate();
  let input='';for await(const chunk of process.stdin)input+=chunk;
  const results=[];
  for(const item of JSON.parse(input||'[]')) {
    const got=await extractor.namespace.extractGmailAttachment(new Uint8Array(Buffer.from(item.bytes,'base64')),item.name,
      {attachmentLocations:true,preserveNumericValues:true,pageLabels:true});
    results.push({text:got.text,incomplete:got.incomplete===true,locations:got.locations?.length??0,state:got.observation?.state});
  }
  process.stdout.write(JSON.stringify({links,modules:modules.size,noNode:vm.runInContext('typeof process === "undefined" && typeof Buffer === "undefined"',context),results}));
} catch(error) {
  process.stderr.write(String(error?.stack??error)+'\n');process.exitCode=1;
}
