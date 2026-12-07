import { randomBytes } from 'node:crypto';
import { runInstallerJourney } from './installer-journey.mjs';
import { verifiedInstallerSession } from './installer-session.mjs';

const answerFields = ['question', 'figurePeriod', 'coverage', 'gaps', 'estimates', 'sourceCheck'];

export async function runNumberedInstallerJourney({
  hostname, manifestIdentity, brainIdentity, session, revision, sources, product,
  checkpoint, connectionReceipt, clock = {now: Date.now},
}) {
  await verifiedInstallerSession(session);
  let answer;
  let lastWork = 0;
  let wireWork = 0;
  const run = session.run;
  const showSources = states => session.sendPresentation({type:'sources', run, states});
  const receipt = await runInstallerJourney({
    manifest:{manifestIdentity, brainIdentity, sources},
    clock, checkpoint, connectionReceipt,
    product:{...product, async queryAnswer(request) {
      const result = await product.queryAnswer(request);
      answer = {receiptId:result?.receiptId, projection:result?.presentation};
      return result;
    }},
    session:{
      run, showSources,
      async askSetup(key, context, digest) {
        let presentation;
        if (key === 'answer.check') {
          if (answer?.receiptId !== context.answerReceipt || !answer.projection ||
              answerFields.some(field => typeof answer.projection[field] !== 'string' || !answer.projection[field].trim() ||
                answer.projection[field].length > 512 || /[\p{Cc}\p{Cf}]/u.test(answer.projection[field]))) return false;
          const rendered = Object.fromEntries(answerFields.map(field => [field, answer.projection[field]]));
          presentation = {type:'answer-preview', run, binding:digest, ...context, ...rendered};
        }
        const reply = await session.askSetup(key, context, {revision,digest}, presentation);
        return reply.value === true && reply.action === (key === 'answer.check' ? 'matched' : 'approve');
      },
      reportStatus(status) {
        if (status.workTick > lastWork) {
          lastWork = status.workTick;
          wireWork = Math.max(wireWork, Date.now());
        }
        if (wireWork) session.reportStatus({operation:'sources', state:'running', reason:'none', workTick:wireWork}).catch(() => {});
      },
    },
  });
  showSources(receipt.sources);
  if (receipt.status !== 'complete') return {status:'pending', manifestIdentity, reasonCodes:receipt.reasonCodes};
  session.sendPresentation({type:'finish-ready', run, hostname, answerReceipt:receipt.answer.receiptId,
    reopenReceipt:randomBytes(16).toString('hex'), operation:randomBytes(16).toString('hex')});
  return {status:'verified', manifestIdentity};
}
