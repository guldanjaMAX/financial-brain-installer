import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { FOLDER_PHOTO_MAX_BYTES } from "../worker/src/lib/folder-photo-format.js";
import { AlphaAction, ImageMagick, initializeImageMagick, MagickColors, MagickFormat, MagickReadSettings, ResourceLimits } from "@imagemagick/magick-wasm";

const require = createRequire(import.meta.url);
let ready;
function initialize() {
  ready ??= readFile(require.resolve("@imagemagick/magick-wasm/magick.wasm")).then(async wasm => {
    await initializeImageMagick(wasm);
    ResourceLimits.width = 32_768n;
    ResourceLimits.height = 32_768n;
    ResourceLimits.memory = 192n * 1024n * 1024n;
    ResourceLimits.disk = 0n;
    ResourceLimits.listLength = 257n;
  }).catch(error => { ready = undefined; throw Object.assign(error,{fatal:true}); });
  return ready;
}

// Keep the received original intact. Only this private OCR input is resized.
// Explicit codecs prevent an image filename from selecting another decoder.
export async function photoPages(bytes, type, limit, maxBytes) {
  await initialize();
  const format = {"image/heic":MagickFormat.Heic,"image/tiff":MagickFormat.Tiff,
    "image/jpeg":MagickFormat.Jpeg,"image/png":MagickFormat.Png}[type];
  const settings = new MagickReadSettings({format,frameCount:limit+1});
  // A 48 MP JPEG plus the resize cache exceeds the 192 MiB budget. Let
  // libjpeg subsample during decode, then enforce the exact page size below.
  if (type === "image/jpeg" && bytes.byteLength > FOLDER_PHOTO_MAX_BYTES) {
    settings.setDefine("jpeg:size","3000x3000");
  }
  try {
    return ImageMagick.readCollection(bytes,settings,images => {
      if (images.length > limit) return {error:"The photo exceeds the scan page limit of "+limit,code:"photo_page_limit"};
      if (!images.length) throw new Error("No frames");
      return {pages:images.map(image => {
        image.autoOrient();
        const scale = Math.min(1,3000/Math.max(image.width,image.height));
        if (scale < 1) image.resize(Math.max(1,Math.round(image.width*scale)),Math.max(1,Math.round(image.height*scale)));
        image.strip();
        for (const quality of [85,65,45]) {
          image.quality = quality;
          const jpg = image.write(MagickFormat.Jpeg,encoded => Buffer.from(encoded));
          if (jpg.length <= maxBytes) return jpg;
        }
        throw new Error("The OCR image is too large");
      })};
    });
  } catch { return {error:"This "+type.split("/")[1].toUpperCase()+" photo could not be decoded",code:"photo_unreadable"}; }
}

/** A small grey copy of a picture, to look at and throw away. Null when it cannot be decoded. */
export async function greyPicture(bytes, name, side) {
  const format = {png:MagickFormat.Png,jpg:MagickFormat.Jpeg,jpeg:MagickFormat.Jpeg,tif:MagickFormat.Tiff,
    tiff:MagickFormat.Tiff,gif:MagickFormat.Gif,bmp:MagickFormat.Bmp}[name.split(".").at(-1).toLowerCase()];
  if (!format) return null;
  try {
    await initialize();
    const settings = new MagickReadSettings({format,frameCount:1});
    settings.setDefine("jpeg:size",`${side}x${side}`);
    return ImageMagick.read(bytes,settings,image => {
      image.backgroundColor = MagickColors.White;
      image.alpha(AlphaAction.Remove);
      const scale = Math.min(1,side/Math.max(image.width,image.height));
      if (scale < 1) image.resize(Math.max(1,Math.round(image.width*scale)),Math.max(1,Math.round(image.height*scale)));
      image.grayscale();
      const {width,height} = image;
      return {width,height,gray:image.getPixels(pixels => pixels.toByteArray(0,0,width,height,"R"))};
    });
  } catch { return null; }
}
