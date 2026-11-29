import assert from 'node:assert/strict';
import test from 'node:test';
import {
  imageType,
  imageSize,
  prepareChatImage,
  expireChatImages,
  validThumbnail,
} from './chat-image.js';
import { buildChatPayload } from './call-mode.js';
import { threadRecord, parseThread } from './call-thread.js';
import { takeBatch } from './chat-compose.js';

test('raster signatures reject SVG and mismatched MIME', async () => {
  for (const [header, type] of [
    [[255, 216, 255], 'image/jpeg'],
    [[137, 80, 78, 71, 13, 10, 26, 10], 'image/png'],
    [Array.from('GIF89a', (c) => c.charCodeAt(0)), 'image/gif'],
    [Array.from('RIFF1234WEBP', (c) => c.charCodeAt(0)), 'image/webp'],
  ])
    assert.equal(imageType(new Uint8Array(header)), type);
  assert.equal(imageType(new TextEncoder().encode('<svg></svg>')), '');
  await assert.rejects(prepareChatImage(new Blob(['<svg/>'], { type: 'image/svg+xml' })));
  await assert.rejects(prepareChatImage(new Blob(['<svg/>'], { type: 'image/png' })));
});

function canvasScope(full = 'AAAA') {
  const calls = [];
  let revoked = false;
  return {
    calls,
    get revoked() {
      return revoked;
    },
    URL: {
      createObjectURL: () => 'blob:test',
      revokeObjectURL: () => {
        revoked = true;
      },
    },
    Image: class {
      naturalWidth = 2400;
      naturalHeight = 1200;
      async decode() {}
    },
    document: {
      createElement: () => {
        const canvas = {
          getContext: () => ({ fillRect() {}, drawImage() {} }),
          toDataURL(type, quality) {
            calls.push([canvas.width, canvas.height, type, quality]);
            return `data:image/jpeg;base64,${quality === 0.8 ? full : 'AAAA'}`;
          },
        };
        return canvas;
      },
    },
  };
}

test('canvas creates 1024px JPEG and 160px thumbnail, frees URLs and rejects oversized output', async () => {
  const file = new Blob([new Uint8Array([255, 216, 255])], { type: 'image/jpeg' });
  const scope = canvasScope();
  const result = await prepareChatImage(file, scope);
  assert.deepEqual(scope.calls, [
    [1024, 512, 'image/jpeg', 0.8],
    [160, 80, 'image/jpeg', 0.6],
  ]);
  assert.equal(result.data, 'AAAA');
  assert.ok(validThumbnail(result.thumbnail));
  assert.ok(scope.revoked);
  const large = canvasScope('A'.repeat(1_800_001));
  await assert.rejects(prepareChatImage(file, large), /too large/);
  assert.ok(large.revoked);
  assert.deepEqual(imageSize(80, 40, 1024), { width: 80, height: 40 });
});

test('image-only turn stays separate and bytes last through three subsequent user turns', () => {
  const queue = [{ text: '', image: 'AAAA' }, { text: 'next' }];
  assert.equal(takeBatch(queue).length, 1);
  assert.equal(queue.length, 1);
  const image = { role: 'user', content: '', image: 'AAAA', hasImage: true };
  const messages = [image];
  for (let count = 0; count <= 3; count += 1) {
    const payload = buildChatPayload({ messages });
    assert.equal(payload.messages[0].content.length, 1);
    assert.equal(payload.messages[0].content[0].type, 'image');
    assert.equal(payload.messages[0].content[0].source.data.length, 4);
    messages.push({ role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' });
  }
  expireChatImages(messages);
  assert.equal(image.image, undefined);
  assert.equal(buildChatPayload({ messages }).messages[0].content, '[이미지]');
});

test('stored history keeps only eight bounded thumbnails and never full bytes', () => {
  const messages = Array.from({ length: 12 }, () => ({
    role: 'user',
    content: '',
    image: 'FULL_SECRET_IMAGE_BYTES',
    hasImage: true,
    thumbnail: 'data:image/jpeg;base64,AAAA',
  }));
  const record = threadRecord({ messages });
  assert.equal(record.messages.length, 12);
  assert.equal(record.messages.filter((m) => m.thumbnail).length, 8);
  assert.equal(record.messages[0].content, '[이미지]');
  assert.ok(!JSON.stringify(record).includes('FULL_SECRET'));
  const reloaded = parseThread(JSON.stringify(record));
  assert.equal(
    buildChatPayload({ messages: reloaded.messages }).messages.at(-1).content,
    '[이미지]'
  );
  assert.equal(validThumbnail('data:image/svg+xml;base64,AAAA'), false);
  assert.equal(validThumbnail(`data:image/jpeg;base64,${'A'.repeat(40_001)}`), false);
});

test('large-image history fits the aggregate body limit and keeps the newest image', () => {
  const messages = Array.from({ length: 4 }, () => ({
    role: 'user',
    content: 'look',
    hasImage: true,
    image: 'A'.repeat(1_000_000),
  }));
  const payload = buildChatPayload({ messages });
  assert.ok(new TextEncoder().encode(JSON.stringify(payload)).length <= 2_500_000);
  assert.equal(payload.messages[0].content, 'look\n[이미지]');
  assert.ok(Array.isArray(payload.messages.at(-1).content));
  assert.equal(messages[0].image.length, 1_000_000);
});

test('image markers survive text limits without breaking emoji', () => {
  const messages = [{ role: 'user', content: '😀'.repeat(1000), hasImage: true }];
  const stored = threadRecord({ messages });
  assert.ok(stored.messages[0].content.endsWith('[이미지]'));
  assert.ok(stored.messages[0].content.length <= 2000);
  assert.equal(stored.messages[0].content.isWellFormed(), true);
});
