// An image's width and height in pixels, read from its header alone: a PNG's IHDR, a JPEG's frame header (its SOFn
// segment, found by walking its segments), a WebP's VP8, VP8L or VP8X chunk. These are the sizes a decoder makes the
// image at, so a file can't decode larger than its header states. Pure: no decoder, nothing read past the bytes given.
// Undefined for any other format, or a file cut short of the header its size is in. A JPEG's EXIF orientation is not
// read: a rotation swaps the width and height, and leaves their product, the pixels, as it is.

/** An image's size in pixels. */
export type ImagePixels = { width: number; height: number };

const u16 = (b: Uint8Array, at: number): number => (b[at]! << 8) + b[at + 1]!;
const u32 = (b: Uint8Array, at: number): number => (b[at]! * 0x1000000) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
const u16le = (b: Uint8Array, at: number): number => b[at]! + (b[at + 1]! << 8);
const u24le = (b: Uint8Array, at: number): number => b[at]! + (b[at + 1]! << 8) + (b[at + 2]! << 16);
const u32le = (b: Uint8Array, at: number): number => b[at]! + (b[at + 1]! << 8) + (b[at + 2]! << 16) + b[at + 3]! * 0x1000000;
const tag = (b: Uint8Array, at: number, text: string): boolean => {
  if (at < 0 || b.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A PNG's size: its first chunk, IHDR (the PNG spec puts it first), states the width and height. */
function png(b: Uint8Array): ImagePixels | undefined {
  if (b.length < 24 || !PNG.every((byte, i) => b[i] === byte) || !tag(b, 12, "IHDR")) return undefined;
  return { width: u32(b, 16), height: u32(b, 20) };
}

/** The JPEG start-of-frame markers whose segment states the frame's size: SOF0 to SOF15 but DHT (C4), JPG (C8) and DAC
 *  (CC), which share the range. */
const isFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
/** A JPEG's size: its segments walked from SOI, each by its stated length, to the first frame header (height at 5,
 *  width at 7 of the segment). Markers with no length (RSTn, TEM) are stepped over, fill bytes skipped. A scan or the
 *  image's end before any frame header, or a segment that runs past the bytes, leaves it unread: an embedded thumbnail
 *  (inside an APP1 segment) is skipped whole, never taken for the image. */
function jpeg(b: Uint8Array): ImagePixels | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  for (let at = 2; at < b.length; ) {
    if (b[at] !== 0xff) return undefined;
    while (b[at] === 0xff && at < b.length) at++;
    if (at >= b.length) return undefined;
    const marker = b[at]!;
    at++;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda || marker === 0xd8) return undefined;
    if (at + 2 > b.length) return undefined;
    const size = u16(b, at);
    if (size < 2 || at + size > b.length) return undefined;
    if (isFrame(marker)) return size >= 7 ? { width: u16(b, at + 5), height: u16(b, at + 3) } : undefined;
    at += size;
  }
  return undefined;
}

/** A WebP's size: its first chunk's. Lossy (VP8): the key frame's 14-bit width and height after its start code; lossless
 *  (VP8L): 14 bits each, less one, after its signature; extended (VP8X): the canvas's 24 bits each, less one. */
function webp(b: Uint8Array): ImagePixels | undefined {
  if (!tag(b, 0, "RIFF") || !tag(b, 8, "WEBP")) return undefined;
  if (tag(b, 12, "VP8 ")) {
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return undefined;
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  if (tag(b, 12, "VP8L")) {
    if (b.length < 25 || b[20] !== 0x2f) return undefined;
    const bits = u32le(b, 21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (tag(b, 12, "VP8X")) {
    if (b.length < 30) return undefined;
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  }
  return undefined;
}

/** The width and height the image in `bytes` (a PNG, a JPEG or a WebP, or the first bytes of one) states, as read
 *  from its header; undefined for any other format or a header cut short. */
export function imageSize(bytes: Uint8Array): ImagePixels | undefined {
  return png(bytes) ?? jpeg(bytes) ?? webp(bytes);
}

/** The file name a copy of an image is uploaded under, by its format; undefined for one imageSize does not read. */
export function imageFileName(bytes: Uint8Array): string | undefined {
  if (png(bytes)) return "input.png";
  if (jpeg(bytes)) return "input.jpg";
  if (webp(bytes)) return "input.webp";
  return undefined;
}
