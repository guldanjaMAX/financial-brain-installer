/** Native PDF interpretation shared by the isolated laptop reader and Worker. */
export const MIN_CHARS_PER_PAGE = 100;
export function pdfOriginalObservation(state, {
  totalPages,
  reasonCode = null,
  textReliable = null,
  extractionComplete = null,
} = {}) {
  return {
    state,
    format: "pdf",
    ...(Number.isInteger(totalPages) && totalPages >= 1 && totalPages <= 10_000
      ? { page_count: totalPages, page_count_authoritative: true }
      : {}),
    ...(typeof textReliable === "boolean" ? { text_reliable: textReliable } : {}),
    ...(typeof extractionComplete === "boolean" ? { extraction_complete: extractionComplete } : {}),
    ...(reasonCode ? { reason_code: reasonCode } : {}),
  };
}

export function pdfFailure(name = "unreadable") {
  const safeName = typeof name === "string" && name ? name.slice(0, 80) : "unreadable";
  if (/Password/i.test(safeName)) {
    return {
      text: null,
      error: "the PDF is password protected",
      observation: pdfOriginalObservation("password_protected", {
        reasonCode: "password_protected",
        extractionComplete: false,
      }),
    };
  }
  return {
    text: null,
    error: `the PDF could not be opened (${safeName})`,
    observation: pdfOriginalObservation("extraction_failed", {
      reasonCode: "extraction_failed",
      extractionComplete: false,
    }),
  };
}

export function pdfResult(text, totalPages) {
  const body = text.trim();
  const perPage = totalPages ? body.length / totalPages : 0;
  return { body, totalPages, perPage };
}


export function labelPdfPages(pages) {
  let offset=0;
  const locations=[];
  const body=pages.map((text,index)=>{
    const piece=`[Page ${index+1}]\n${text}`;
    locations.push({start:offset,end:offset+piece.length,label:`Page ${index+1}`});
    offset+=piece.length+2;return piece;
  }).join('\n\n');
  const sparsePages=pages.flatMap((text,index)=>text.trim().length>=MIN_CHARS_PER_PAGE?[]:[index+1]);
  return {body,locations,...(sparsePages.length?{sparsePages}:{})};
}
export function nativePdfReading(r,{pageLabels=false}={}) {
  if (pageLabels && r.sparsePages?.length) {
    // Aggregate density can hide a scanned page behind a text-heavy sibling.
    // A sparse page may also be intentionally blank; keep that uncertainty
    // explicit, retain readable pages and never certify the whole attachment.
    const count = r.sparsePages.length;
    const pages = r.sparsePages.slice(0, 20).join(", ") + (count > 20 ? ` and ${count - 20} more` : "");
    return {
      text: r.body, ...(r.locations ? { locations: r.locations } : {}),
      note: `PDF page${count === 1 ? "" : "s"} ${pages} ${count === 1 ? "has" : "have"} little or no readable text layer; ` +
        "these pages may be blank or scanned, and their contents are unconfirmed pending review or OCR",
      incomplete: true,
      observation: pdfOriginalObservation("native_readable", {
        totalPages: r.totalPages, reasonCode: "provenance_unassessed",
        textReliable: false, extractionComplete: false,
      }),
    };
  }
  if (r.perPage < MIN_CHARS_PER_PAGE) {
    // Returned rather than refused. There IS text; there is just not much, and
    // saying so beats either silently indexing it or silently dropping it.
    return {
      text: r.body,
      ...(r.locations ? { locations: r.locations } : {}),
      note: `only ${Math.round(r.perPage)} characters per page, so this PDF is probably a scan and most of its content is not searchable`,
      incomplete: true,
      observation: pdfOriginalObservation("native_readable", {
        totalPages: r.totalPages,
        reasonCode: "provenance_unassessed",
        textReliable: false,
        extractionComplete: false,
      }),
    };
  }
  return {
    text: r.body,
    ...(r.locations ? { locations: r.locations } : {}),
    observation: pdfOriginalObservation("native_readable", {
      totalPages: r.totalPages,
      reasonCode: "provenance_unassessed",
      textReliable: true,
      extractionComplete: true,
    }),
  };
}
