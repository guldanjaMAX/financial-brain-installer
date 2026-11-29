'use strict';
// MAIN host only. Never run this from the lane or download a browser here.
const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert/strict');
async function main(){
 if(!process.argv.includes('--host-render')) throw new Error('HOST_RENDER_REQUIRED: browser checks belong to MAIN');
 const {chromium}=require('playwright');
 const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');const flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
 const states=JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'),'utf8'));
 const out=path.join(root,'SCREENS');fs.mkdirSync(out,{recursive:true});
 const browser=await chromium.launch({headless:true});const receipts=[];
 try{
  for(const [width,height] of [[1280,800],[1366,768],[1920,1080],[390,844]]) for(const event of states){
   const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:1});
   let requests=0;await page.route(/^https?:/,route=>{requests++;return route.abort();});
   await page.addInitScript(data=>{window.__SETUP_REVIEW__=data;},{flow,event});
   await page.goto('file://'+path.join(root,'ui/index.html'));
   await page.waitForSelector('[role="status"]');await page.evaluate(()=>document.fonts.ready);
   const facts=await page.evaluate(()=>{
    const leaf=[...document.querySelectorAll('main *,header *,footer *,#phases *')].filter(e=>e.childElementCount===0&&e.textContent.trim()&&e.getBoundingClientRect().width>0&&getComputedStyle(e).display!=='none');
    const primary=document.querySelector('.primary[data-action]'),p=primary?.getBoundingClientRect(),h=document.querySelector('#screen-title').getBoundingClientRect();
    return {primaryBottom:p?.bottom??null,primaryInViewport:innerHeight<768||!p||(p.top>=0&&p.bottom<=innerHeight),headlineInViewport:h.top>=0&&h.bottom<=innerHeight,overflow:document.documentElement.scrollWidth>window.innerWidth,minFont:Math.min(...leaf.map(e=>parseFloat(getComputedStyle(e).fontSize))),actions:[...document.querySelectorAll('[data-action]')].every(b=>b.getBoundingClientRect().height>=48)};
   });
   assert.equal(requests,0,'No network requests');assert.equal(facts.overflow,false,'No horizontal overflow');assert.ok(facts.minFont>=16,'Zoom-share text is at least 16px');assert.equal(facts.actions,true,'Actions at least 48px');
   assert.equal(facts.primaryInViewport,true,'Primary action within viewport');assert.equal(facts.headlineInViewport,true,'Headline within viewport');
   const filename=`${event.step}-${width}x${height}.png`;
   await page.screenshot({path:path.join(out,filename),fullPage:true});receipts.push({filename,...facts});await page.close();
  }
 }finally{await browser.close();}
 fs.writeFileSync(path.join(out,'render-receipt.json'),JSON.stringify({status:'host-rendered',screens:receipts},null,2)+'\n');
 process.stdout.write(`PASS ${receipts.length} host renders\n`);
}
main().catch(()=>{process.stderr.write('STOP host render failed; inspect on the approved host\n');process.exitCode=1;});
