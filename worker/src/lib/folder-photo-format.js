// Inline originals and source reads have separate budgets. Never raise the
// batch upload allowance to accommodate a larger file on disk or Drive.
export const FOLDER_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
export const FOLDER_SCAN_MAX_BYTES = 40 * 1024 * 1024;
// The policy covers image formats even when there is no installed decoder.
// Keep reader support and the owner's choice independent.
export const PHOTOS_OFF_LINE = "Photos are left out, as you chose.";
export function isImageFile(name, mime) {
  if (/^image\//i.test(mime)) return true;
  if (/^application\/(?:pdf(?:;|$)|vnd\.google-apps\.)/i.test(mime)) return false;
  return /\.(?:jpe?g|jpe|jfif|pjpeg|png|apng|gif|webp|tiff?|heic|heif|avif|bmp|dib|ico|svgz?|jxl|jp2|psd|raw|dng|cr[23]|nef|arw|orf|rw2|raf|pef|rwl|srw|tga|dds|ppm|pgm|pbm|pnm|exr|hdr|hif)$/i.test(String(name || ""));
}
const types = {
  ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg",
  ".tif":"image/tiff", ".tiff":"image/tiff", ".heic":"image/heic", ".heif":"image/heic",
};
export const folderPhotoExtensions = Object.freeze(Object.keys(types));
export const photoMime = ext => Object.hasOwn(types,ext) ? types[ext] : null;
export function photoExtension(mime) {
  switch (mime?.toLowerCase()) {
    case "image/png": return ".png";
    case "image/jpeg": return ".jpg";
    case "image/tiff": return ".tiff";
    case "image/heic": case "image/heif": case "image/heic-sequence": case "image/heif-sequence": return ".heic";
    default: return "";
  }
}

export function photoMatchesType(bytes, type) {
  const starts = signature => signature.every((value,index) => bytes[index] === value);
  if (type === "image/png") return starts([137,80,78,71,13,10,26,10]);
  if (type === "image/jpeg") return starts([255,216,255]);
  if (type === "image/tiff") return starts([73,73,42,0]) || starts([77,77,0,42]) || starts([73,73,43,0]) || starts([77,77,0,43]);
  if (type === "image/heic") return bytes.length >= 12 && String.fromCharCode(...bytes.subarray(4,8)) === "ftyp" &&
    /^(hei[cxsf]|hev[cxsm]|mif1|msf1)$/.test(String.fromCharCode(...bytes.subarray(8,12)));
  return false;
}
