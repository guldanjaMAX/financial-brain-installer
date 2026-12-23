import {extract,extensionOf} from './gmail-shared/extract.mjs';
import PostalMime from '../vendor/gmail-postal/postal-mime.js';
import {splitMbox} from './gmail-shared/mbox.mjs';
import {stripMarkup} from './gmail-shared/quality.mjs';
import {extractZipEntries} from './gmail-shared/archive.mjs';
import {isPptxSemanticEntry,renderPptxEntries} from './gmail-shared/pptx.mjs';
import {readWord,sheetsToText,ooxmlToText} from './gmail-shared/office-readers.mjs';
import {pdfResult,pdfFailure,pdfOriginalObservation,labelPdfPages,nativePdfReading} from './gmail-shared/pdf-result.mjs';
// Match the existing bounded owner-upload Office archive budget. Files still
// have the shared 8 MiB input cap; no archive is expanded before validation.
const archiveLimits=Object.freeze({maxCompressedBytes:8*1024*1024,maxExpandedBytes:48*1024*1024,
  maxEntryBytes:12*1024*1024,maxFiles:1024,maxNesting:1,maxPathDepth:16,maxCompressionRatio:100});
const textLimit=()=>({text:null,code:'attachment_text_limit'});

/** The same semantic readers as the laptop; only PDF process isolation differs.
 * Gmail is immutable byte input. This path has no OCR, formula evaluation,
 * model call, credential lookup, filesystem or child-process capability. */
export async function extractGmailAttachment(bytes,name,options={}) {
  const ext=extensionOf(name);
  try {
    if(ext==='.docx')return readWord(bytes,{archiveLimits,...options});
    if(ext==='.xlsx'||ext==='.xlsm')return sheetsToText(bytes,name,{zipped:true,archiveLimits,...options});
    if(ext==='.xls')return sheetsToText(bytes,name,options);
    if(ext==='.pptx') {
      const {entries}=extractZipEntries(bytes,{label:'Office archive',limits:archiveLimits,select:isPptxSemanticEntry});
      return renderPptxEntries(entries,ooxmlToText);
    }
    if(ext==='.eml'||ext==='.mbox') {
      const messages=ext==='.eml'?[bytes]:splitMbox(new TextDecoder().decode(bytes));
      const texts=[];
      let incomplete=false;
      for(const message of messages) {
        const mail=await new PostalMime({maxHeadersSize:256*1024,forceRfc822Attachments:true}).parse(message);
        const body=mail.text||stripMarkup(mail.html||'');
        if(mail.attachments?.length||!body.trim())incomplete=true;
        texts.push([mail.subject,mail.from?.address,mail.date,body].filter(Boolean).join('\n'));
      }
      return {text:texts.join('\n----\n'),incomplete};
    }
    if(ext!=='.pdf')return extract(bytes,name,options);
    const {getDocumentProxy,extractText}=await import('../vendor/gmail-unpdf.mjs');
    let doc;
    try {
      doc=await getDocumentProxy(bytes.slice(),{disableAutoFetch:true,isEvalSupported:false,useSystemFonts:false});
      if(!Number.isSafeInteger(doc.numPages)||doc.numPages<1)return pdfFailure();
      if(doc.numPages>1000)return textLimit();
      const pages=[];let textBytes=0;
      for(let pageNumber=1;pageNumber<=doc.numPages;pageNumber++) {
        const page=await doc.getPage(pageNumber);
        // Reuse unpdf's exact page-text semantics, one page at a time. Its
        // default all-pages Promise.all is unsuitable for a bounded Worker.
        const one=await extractText({_pdfInfo:doc._pdfInfo,numPages:1,getPage:()=>page},{mergePages:false});
        const text=one.text?.[0];
        if(typeof text!=='string')return pdfFailure();
        textBytes+=new TextEncoder().encode(text).length;
        page.cleanup();
        if(textBytes>750_000)return textLimit();
        pages.push(text);
      }
      const result={text:pages,totalPages:doc.numPages};
      const joined=result.text.join('\n\n');
      if(!joined.trim())return {text:null,observation:pdfOriginalObservation('scan_only_ocr_needed',{
        totalPages:result.totalPages,reasonCode:'scan_only_ocr_needed',textReliable:false,extractionComplete:false})};
      return nativePdfReading({...pdfResult(joined,result.totalPages),...labelPdfPages(result.text)},{pageLabels:true});
    } finally { if(doc)await doc.loadingTask.destroy(); }
  } catch(error) {
    return ext==='.pdf'?pdfFailure(error?.name === 'PasswordException' ? 'PasswordException' : undefined):{text:null,error:'The attachment could not be read.'};
  }
}
