// The previous checkpoints saved byte hashes or Drive revisions, not the
// dimensions of the picture sent to OCR. Snapshot only old PDF acceptances.
// The real acceptance and its proof stay in place until a complete replacement.
export const PICTURE_READER = 1;
const DAILY_FILES = 10;
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

export function pictureRetries({ state, ocr, now, deadlineAt = Infinity, driveName, save }) {
  const enabled = typeof ocr === "function";
  if (enabled && (state.picture_reader ?? 0) < PICTURE_READER) {
    const pending = {};
    for (const [key, version] of Object.entries(state.done || {})) {
      const name = driveName ? driveName(key, version) : key;
      if (version && typeof name === "string" && /\.pdf$/iu.test(name)) pending[key] = true;
    }
    state.picture_rechecks = pending;
    state.picture_reader = PICTURE_READER;
  }
  const pending = key => Boolean(enabled && state.picture_rechecks?.[key] === true &&
    state.done?.[key] && !state.skipped?.[key] && !state.unread_inputs?.items?.[key] &&
    !state.ingest_pending_families?.[key] && !state.drive_pending_removals?.[key] &&
    !state.drive_restore_pending?.[key] && !state.drive_failures?.[key]);
  const finish = key => {
    if (state.picture_rechecks?.[key] === true) delete state.picture_rechecks[key];
  };
  const today = () => {
    const day = dayOf(now());
    if (!state.picture_budget || day > state.picture_budget.day) state.picture_budget = { day, used: 0 };
    return state.picture_budget;
  };
  const available = () => enabled && now() < deadlineAt && !today().held && today().used < DAILY_FILES;
  // These saves happen inside the format reader. Its per-page error boundary
  // must never turn lease loss or a failed checkpoint into a bad transcription.
  function checkpoint() {
    try { save(); } catch (error) { throw Object.assign(error, { fatal: true }); }
  }
  function review(key, { refused = false, prior, end = deadlineAt } = {}) {
    let previous, deferred = false;
    function hold(reason) {
      today().held = reason;
      checkpoint();
    }
    function wait(reason) {
      deferred = true;
      if (reason && !today().held) hold(reason);
      return false;
    }
    return {
      get deferred() { return deferred; },
      // Only image-only PDFs with all the pieces accounted for can replace
      // stored text. A held refusal has no stored text to compare against.
      async admit({ pageImages, totalPages }) {
        if (!available() || now() >= end) return wait("limit");
        if (!refused) {
          if (!pending(key) || pageImages?.length !== totalPages ||
              !pageImages.every(p => p && !p.omitted_images) || !pageImages.some(p => p.missed_strip)) return false;
          try { previous = await prior(); }
          catch (error) {
            if (error?.code === "source_ingest_lock_lost" || error?.fatal || [401, 403].includes(error?.status))
              throw Object.assign(error, { fatal: true });
            return wait();
          }
          // Missing proof (including an older Worker) is not a decision.
          if (previous === undefined) return wait();
          if (!Array.isArray(previous) || previous.length !== totalPages ||
              !previous.every(count => Number.isSafeInteger(count) && count >= 0)) return false;
        }
        if (!available() || now() >= end) return wait("limit");
        today().used++;
        checkpoint();
        return true;
      },
      async page(call, image, context) {
        if (deferred || today().held || now() >= end) { wait("limit"); return {}; }
        try {
          const result = await call(image, context);
          // The same bounded timeout also reports the Worker's rolling
          // page-call cap. Neither outcome supplied a reading to judge.
          if (result?.retry_document === true) wait("limit");
          return result;
        } catch (error) {
          if (!error?.llm_cap_exceeded) throw error;
          wait("spend");
          return {};
        } finally {
          // Finish an admitted last page. No later page or file starts.
          if (!deferred && now() >= end) hold("limit");
        }
      },
      improved(result) {
        const next = result.envelope?.metadata?.ocr;
        return Array.isArray(previous) && !deferred && !result.incomplete && next?.text_source === "ocr" &&
          next.pages_total === previous.length && next.per_page?.length === previous.length &&
          next.per_page.every((page, i) => page.page === i + 1 && !page.unreadable_marks &&
            (page.status === "read" && page.chars >= previous[i] || page.status === "blank" && previous[i] === 0)) &&
          next.per_page.some((page, i) => page.status === "read" && page.chars > previous[i]);
      },
    };
  }
  return { pending, finish, available, review };
}
