const MAX_SIDE = 2560;
const MAX_BYTES = 10 * 1024 * 1024; // the server's limit too

// Reads the file's structure, because text inside a photo can look like an animation marker.
export function isAnimated(bytes) {
  const tag = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) === 'GIF8') return true;
  if (tag(0) === 'RIFF' && tag(8) === 'WEBP') return tag(12) === 'VP8X' && (bytes[20] & 2) !== 0;
  if (tag(0) !== '\x89PNG') return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 8 <= bytes.length; at += 12 + view.getUint32(at)) {
    if (tag(at + 4) === 'acTL') return true;
    if (tag(at + 4) === 'IDAT') return false;
  }
  return false;
}

// Re-encoding shrinks phone photos and drops hidden data such as location. Animations are sent untouched.
async function shrink(file) {
  if (isAnimated(new Uint8Array(await file.arrayBuffer()))) return file;
  const unreadable = 'That image couldn’t be read. Try another one.';
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error(unreadable); }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  // Browsers that can't write WebP fall back to PNG, which also keeps transparency.
  const blob = await new Promise((r) => canvas.toBlob(r, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp', 0.92));
  if (!blob) throw new Error(unreadable);
  return blob;
}

export async function prepare(file) {
  const blob = await shrink(file);
  if (blob.size > MAX_BYTES) throw new Error('Too large. The limit is 10 MB.');
  return blob;
}
