export const OCR_SPEND_HOLD = "Scan reading reached today's AI spending cap. Waiting files will retry after midnight UTC.";

export function ocrSpendHoldError() {
  return Object.assign(new Error(OCR_SPEND_HOLD), {
    code:"OCR_DAILY_SPEND_CAP", fatal:true, retryable:true, system_evidence:true, llm_cap_exceeded:true,
  });
}
