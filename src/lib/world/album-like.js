import { clientAddress, createLimiter, handleEventRequest, sameOrigin } from '../proxy.js';
import { createAlbumStore } from './album-store.js';
import { worldConfig } from './env.js';
import { hashIp } from './hash.js';
import { guard, json, readJson } from './http.js';

const limiter = createLimiter({ limit: 10, windowMs: 60_000 });
const ipLimiter = createLimiter({ limit: 30, windowMs: 60_000 });
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ITEM = /^[A-Za-z0-9_-]{1,80}$/;

export function handleAlbumLike(request, options = {}) {
  return guard(async () => {
    // Require a browser Origin even though other legacy routes tolerate its absence.
    if (!request.headers.get('origin') || !sameOrigin(request))
      return json(403, { error: 'forbidden' });
    if (request.method !== 'POST')
      return json(405, { error: 'method not allowed' }, { allow: 'POST' });
    const env = options.env ?? process.env;
    const config = worldConfig(env);
    if (!config) return json(503, { error: 'unavailable' });
    const read = await readJson(request, 2048);
    if (read.error) return json(read.status, { error: read.error });
    const { gallery, itemId, clientToken } = read.value;
    if (
      Object.keys(read.value).some((key) => !['gallery', 'itemId', 'clientToken'].includes(key)) ||
      typeof gallery !== 'string' ||
      typeof itemId !== 'string' ||
      !ITEM.test(itemId) ||
      typeof clientToken !== 'string' ||
      !TOKEN.test(clientToken)
    )
      return json(400, { error: 'bad request' });
    const character = options.canon?.characters?.find(
      (entry) => entry.slug === gallery && ['active', 'archived'].includes(entry.status)
    );
    if (!character) return json(404, { error: 'not found' });
    const ipHash = hashIp(clientAddress(request), config.ipSalt);
    const now = (options.now ?? Date.now)();
    if (
      !(options.ipLimiter ?? ipLimiter).allow(ipHash, now) ||
      !(options.limiter ?? limiter).allow(`${ipHash}:${gallery}:${itemId}`, now)
    ) {
      return json(429, { error: 'too many requests' }, { 'retry-after': '60' });
    }
    const store = options.store ?? createAlbumStore(config, options.fetch ?? globalThis.fetch);
    let item;
    try {
      // DB rows override static copy, including deactivation. No private-memory lookup.
      item = await store.galleryItem(itemId);
      if (item && (item.character !== gallery || item.is_active !== true))
        return json(404, { error: 'not found' });
      if (!item)
        item = options
          .staticGallery?.(gallery)
          ?.images?.find((row) => row.id === itemId && row.is_active !== false);
    } catch {
      return json(503, { error: 'unavailable' });
    }
    if (!item) return json(404, { error: 'not found' });
    let result;
    try {
      result = await store.recordLike({
        gallery,
        itemId,
        tokenHash: hashIp(`album-like:${clientToken.toLowerCase()}`, config.ipSalt),
        ipHash,
      });
    } catch {
      // Missing RPC or ambiguous network failure: never race a read-modify-write,
      // or pretend the like was saved. Retrying with the same token is safe.
      let count;
      try {
        count = (await store.likeCounts()).get(itemId) ?? 0;
      } catch {
        /* unavailable */
      }
      return json(503, { error: 'unavailable', count });
    }
    if (result.limited)
      return json(
        429,
        { error: 'too many requests', count: result.count },
        { 'retry-after': '60' }
      );
    if (result.added) {
      const event = {
        service: 'gallery',
        event_type: 'image_liked',
        payload: {
          item_id: itemId,
          title: item.title_ko || item.ko?.title || item.title_en || item.en?.title || '',
          filename: item.filename || '',
        },
        timestamp: new Date(now).toISOString(),
      };
      let delivered = false;
      try {
        const response = await handleEventRequest(
          new Request(new URL('/api/event', request.url), {
            method: 'POST',
            headers: { origin: new URL(request.url).origin, 'content-type': 'application/json' },
            body: JSON.stringify({ slug: gallery, event }),
          }),
          {
            characters: options.canon.characters,
            env,
            fetch: options.fetch ?? globalThis.fetch,
            limiter: { allow: () => true },
          }
        );
        delivered = response.ok;
      } catch {
        /* A saved like must survive an agent failure. */
      }
      if (!delivered)
        console.error(
          JSON.stringify({ scope: 'album-like-event', character: gallery, status: 502 })
        );
    }
    return json(200, { count: result.count, added: result.added });
  });
}
