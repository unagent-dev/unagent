import type { ImageMediaType } from '@unagent/contracts';

const MAX_EDGE = 2000;
const DISPLAY_BYTES = 500 * 1024;
// 5 MiB base64 corresponds to 3.75 MiB of decoded file bytes.
const REENCODE_BYTES = 3.75 * 1024 * 1024;

/** Prepare only the bytes for the model; never modify the source file. */
export async function prepareReadImage(bytes: Uint8Array, mediaType: ImageMediaType) {
  // Text reads and daemon startup don't need to load the native codec.
  const { default: sharp } = await import('sharp');
  const image = sharp(bytes);
  const meta = await image.metadata();
  const transpose = (meta.orientation ?? 1) >= 5;
  const width = transpose ? meta.height : meta.width;
  const height = transpose ? meta.width : meta.height;
  if (!width || !height) throw new Error('read_file: image dimensions are unavailable');
  const longest = Math.max(width, height);
  if (longest <= MAX_EDGE && bytes.length <= DISPLAY_BYTES) return { bytes, mediaType, note: '' };

  // Resize once. For a large input, try its native format first: a UI capture
  // can be small after PNG encoding even when the source wasn't compressed.
  let candidate = bytes;
  let note = '';
  if (longest > MAX_EDGE || bytes.length > REENCODE_BYTES) {
    const { data, info } = await image.rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .toBuffer({ resolveWithObject: true });
    candidate = data;
    if (longest > MAX_EDGE) {
      const scale = (longest / Math.max(info.width, info.height)).toFixed(2);
      note = `\n[Image: original ${width}x${height}, displayed at ${info.width}x${info.height}. Multiply coordinates by ${scale} to map to original image.]`;
    }
    if (candidate.length <= DISPLAY_BYTES) return { bytes: candidate, mediaType, note };
  }

  const jpeg = sharp(candidate).rotate().flatten({ background: '#ffffff' });
  for (let quality = 90; quality >= 1; quality = Math.floor(quality * 0.75)) {
    const data = await jpeg.clone().jpeg({ quality, optimiseCoding: false }).toBuffer();
    if (data.length <= DISPLAY_BYTES) return { bytes: data, mediaType: 'image/jpeg' as const, note };
  }
  throw new Error('read_file: cannot fit the image into the display budget; try a smaller crop');
}
