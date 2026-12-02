'use strict';
// MAIN on an approved host only. NEVER invoke from a Mac lane; no browser downloads.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
async function main(){
 if(!process.argv.includes('--host-render')||process.env.SETUP_MAIN_HOST_RENDER!=='1') throw Error('MAIN_HOST_RENDER_REQUIRED');
 const at=process.argv.indexOf('--screens');assert.ok(at>=0,'--screens directory required');
 const directory=path.resolve(process.argv[at+1]);
 const manifest=JSON.parse(fs.readFileSync(path.join(directory,'screens.json'),'utf8'));
 const {chromium}=require('playwright');const browser=await chromium.launch({headless:true});
 const receipts=[];
 try{for(const item of manifest.screens){
  const page=await browser.newPage({viewport:item.viewport,deviceScaleFactor:1});let requests=0;
  await page.route(/^https?:/,route=>{requests++;return route.abort();});
  await page.goto(require('node:url').pathToFileURL(path.join(directory,item.file)).href);await page.evaluate(()=>document.fonts.ready);
  const facts=await page.evaluate(()=>{const title=document.querySelector('#screen-title'),time=document.querySelector('.work-page .step-time'),status=document.querySelector('#live-work-status'),help=document.querySelector('#help-entry');
   const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight;};
   return {title:title.textContent,time:time.textContent,status:status.textContent,background:getComputedStyle(document.body).backgroundColor,
    titleVisible:visible(title),timeVisible:visible(time),statusVisible:visible(status),helpVisible:visible(help),
    horizontalOverflow:document.documentElement.scrollWidth>innerWidth,bodyHeight:document.documentElement.scrollHeight};});
  assert.equal(requests,0,'no network');assert.equal(facts.background,'rgb(255, 255, 255)');
  for(const key of ['titleVisible','timeVisible','statusVisible','helpVisible'])assert.equal(facts[key],true,item.file+' '+key);
  assert.equal(facts.horizontalOverflow,false);assert.ok(facts.title.includes(item.title));assert.ok(facts.time.includes(item.time));
  const png=item.file.replace(/\.html$/,'.png');await page.screenshot({path:path.join(directory,png),fullPage:false});receipts.push({file:png,...facts});await page.close();
 }}finally{await browser.close();}
 fs.writeFileSync(path.join(directory,'render-receipt.json'),JSON.stringify({status:'host-rendered-not-yet-human-reviewed',screens:receipts},null,2)+'\n');
 console.log(`SUMMARY ${receipts.length}/${receipts.length} host renders; MAIN must visually inspect the PNGs`);
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
