import { CHAT_MAX_TEXT, clampChatText } from './chat-compose.js';

export const IMAGE_MARKER = '[이미지]';
export const IMAGE_MAX_BASE64 = 1_800_000;
export const THUMB_MAX_BASE64 = 40_000;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export function imageType(bytes) {
  const starts = (...values) => values.every((value, index) => bytes[index] === value);
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png';
  const ascii = (start, end) => String.fromCharCode(...bytes.slice(start, end));
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return '';
}

export function imageSize(width, height, maxSide) {
  if (!(width > 0 && height > 0)) throw new Error('Invalid image.');
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function validThumbnail(value) {
  return (
    typeof value === 'string' &&
    value.length <= THUMB_MAX_BASE64 + 23 &&
    /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

/** Decode only verified raster formats. Both outputs are flattened JPEGs. */
export async function prepareChatImage(file, scope = globalThis) {
  if (!IMAGE_TYPES.includes(file?.type)) throw new Error('Choose a JPEG, PNG, WebP or GIF image.');
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (imageType(bytes) !== file.type) throw new Error('Invalid image format.');
  const url = scope.URL.createObjectURL(file);
  const image = new scope.Image();
  try {
    image.src = url;
    await image.decode();
    const encode = (maxSide, quality) => {
      const canvas = scope.document.createElement('canvas');
      Object.assign(canvas, imageSize(image.naturalWidth, image.naturalHeight, maxSide));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Image conversion unavailable.');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', quality);
    };
    const full = encode(1024, 0.8);
    const data = full.split(',')[1];
    if (!full.startsWith('data:image/jpeg;base64,') || !data || data.length > IMAGE_MAX_BASE64) {
      throw new Error('Image is too large.');
    }
    const thumbnail = encode(160, 0.6);
    if (!validThumbnail(thumbnail)) throw new Error('Image preview is too large.');
    return { data, thumbnail };
  } finally {
    scope.URL.revokeObjectURL(url);
  }
}

/** Expire bytes in place; localStorage and reloaded history never contain them. */
export function expireChatImages(messages) {
  let laterUsers = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    if (laterUsers > 3) delete message.image;
    laterUsers += 1;
  }
}

export function imageMessageText(message) {
  const text = typeof message.content === 'string' ? message.content : '';
  return message.hasImage && !text.includes(IMAGE_MARKER)
    ? `${clampChatText(text, CHAT_MAX_TEXT - IMAGE_MARKER.length - 1)}${text ? '\n' : ''}${IMAGE_MARKER}`
    : text;
}
