// Keep raw provider text, filenames, URLs and credentials out of retry records.
export function nextItemRetry(previous, reason, now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Invalid retry clock');
  const attempts = Math.min(10, 1 + (Number.isSafeInteger(previous?.attempts) && previous.attempts > 0 ? previous.attempts : 0));
  return {reason, attempts, retry_at: now + Math.min(86400000, 15*60000*2**(attempts-1))};
}
