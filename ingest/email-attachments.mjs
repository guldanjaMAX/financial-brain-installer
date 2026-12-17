// Shared policy, identity and safety scan; the laptop keeps its registered
// folder readers, including the isolated PDF process and its failure boundary.
import {extract} from './extract.mjs';
import {extractEmailAttachments as shared} from '../worker/src/lib/email-attachments.js';
export { GMAIL_ATTACHMENT_POLICY_VERSION, EMAIL_ATTACHMENT_LIMITS } from '../worker/src/lib/email-attachments.js';
export const extractEmailAttachments=(parts,context,options={})=>shared(parts,context,{reader:extract,...options});
