import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCanon } from '../../../world/load.js';
import { createLimiter } from '../proxy.js';
import { classify } from '../access/policy.js';
import { createAlbumStore } from './album-store.js';
import { handleAlbumLike } from './album-like.js';

const canon = loadCanon();
const env = {
  WORLD_SUPABASE_URL: 'https://world.example.test',
  WORLD_SUPABASE_SERVICE_KEY: 'service-key-0123456789abcdef',
  WORLD_SUPABASE_ANON_KEY: 'anon-key-0123456789abcdef',
  WORLD_LEADER_USER_ID: '11111111-1111-4111-8111-111111111111',
  WORLD_IP_SALT: 'ip-salt-0123456789',
  CRON_SECRET: 'cron-secret-0123456789',
  KIN_AGENT_URL: 'https://kin.example.test',
  KIN_AGENT_TOKEN: 'test-token',
  DRED_AGENT_URL: 'https://dred.example.test',
  DRED_AGENT_TOKEN: 'test-token',
};
const token = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function request(body = {}, headers = {}, method = 'POST') {
  return new Request('https://kinxdred.com/api/world/album-like', {
    method,
    headers: {
      origin: 'https://kinxdred.com',
      'content-type': 'application/json',
      'x-real-ip': '192.0.2.1',
      ...headers,
    },
    ...(method === 'POST'
      ? { body: JSON.stringify({ gallery: 'kin', itemId: 'still', clientToken: token, ...body }) }
      : {}),
  });
}
function setup(extra = {}) {
  const receipts = new Set();
  const events = [];
  let count = 4;
  const options = {
    env,
    canon,
    limiter: createLimiter(),
    ipLimiter: createLimiter(),
    staticGallery: () => ({
      images: [{ id: 'still', filename: 'still.webp', ko: { title: '공개 제목' } }],
    }),
    store: {
      async galleryItem() {
        return null;
      },
      async likeCounts() {
        return new Map([['still', count]]);
      },
      async recordLike(args) {
        assert.match(args.tokenHash, /^[a-f0-9]{64}$/);
        assert.match(args.ipHash, /^[a-f0-9]{64}$/);
        assert.equal(JSON.stringify(args).includes(token), false);
        const added = !receipts.has(args.tokenHash);
        if (added) {
          receipts.add(args.tokenHash);
          count += 1;
        }
        return { count, added };
      },
    },
    fetch: async (url, init) => {
      events.push([url, JSON.parse(init.body)]);
      return new Response('{}');
    },
    ...extra,
  };
  return { options, events };
}

test('like saves once per browser token, returns server count, and sends titled event to the correct character only', async () => {
  for (const gallery of ['kin', 'dred']) {
    const { options, events } = setup();
    const results = await Promise.all(
      Array.from({ length: 3 }, () => handleAlbumLike(request({ gallery }), options))
    );
    const bodies = await Promise.all(results.map((r) => r.json()));
    assert.deepEqual(
      bodies.map((r) => r.count),
      [5, 5, 5]
    );
    assert.equal(bodies.filter((r) => r.added).length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0][0], `${env[gallery.toUpperCase() + '_AGENT_URL']}/api/${gallery}/event`);
    assert.equal(events[0][1].event_type, 'image_liked');
    assert.equal(events[0][1].payload.title, '공개 제목');
    assert.equal(events[0][1].service, 'gallery');
  }
});

test('public access opens only the album-like POST; private memory and album writes remain gated', () => {
  for (const [path, method, access] of [
    ['/api/world/album-like', 'POST', 'public'],
    ['/api/world/album-like', 'GET', 'leader'],
    ['/api/world/album', 'POST', 'leader'],
    ['/api/world/chat/dred/memory', 'GET', 'leader'],
  ])
    assert.equal(classify(new URL(path, 'https://kinxdred.com'), method).access, access);
});

test('same-origin, input, item membership, body size and IP/item limits are enforced', async () => {
  const { options, events } = setup({ limiter: createLimiter({ limit: 1 }) });
  assert.equal(
    (await handleAlbumLike(request({}, { origin: 'https://evil.test' }), options)).status,
    403
  );
  assert.equal((await handleAlbumLike(request({}, { origin: '' }), options)).status, 403);
  assert.equal((await handleAlbumLike(request({}, {}, 'GET'), options)).status, 405);
  assert.equal((await handleAlbumLike(request({ clientToken: 'bad' }), options)).status, 400);
  assert.equal(
    (await handleAlbumLike(request({ itemId: 'missing' }), setup().options)).status,
    404
  );
  assert.equal((await handleAlbumLike(request({ gallery: 'unknown' }), options)).status, 404);
  assert.equal((await handleAlbumLike(request({ extra: 'x'.repeat(3000) }), options)).status, 413);
  assert.equal((await handleAlbumLike(request(), options)).status, 200);
  assert.equal((await handleAlbumLike(request(), options)).status, 429);
  assert.equal(events.length, 1);
});

test('missing RPC fails safely with current count and no agent event; agent failure preserves saved like', async () => {
  const { options, events } = setup();
  options.store.recordLike = async () => {
    throw new Error('missing RPC');
  };
  const response = await handleAlbumLike(request(), options);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'unavailable', count: 4 });
  assert.equal(events.length, 0);
  const logs = [];
  const original = console.error;
  console.error = (entry) => logs.push(JSON.parse(entry));
  try {
    const failing = setup({
      fetch: async () => {
        throw new Error('upstream private details');
      },
    });
    const saved = await handleAlbumLike(request(), failing.options);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).count, 5);
    assert.deepEqual(logs, [{ scope: 'album-like-event', character: 'kin', status: 502 }]);
  } finally {
    console.error = original;
  }
});

test('album store invokes only the atomic RPC and never patches the count', async () => {
  const calls = [];
  const store = createAlbumStore(
    { url: env.WORLD_SUPABASE_URL, serviceKey: 'test' },
    async (url, init) => {
      calls.push([url, init.method, JSON.parse(init.body)]);
      return new Response(JSON.stringify([{ count: 9, added: true, limited: false }]));
    }
  );
  assert.equal(
    (await store.recordLike({ gallery: 'kin', itemId: 'still', tokenHash: 'hash', ipHash: 'ip' }))
      .count,
    9
  );
  assert.deepEqual(calls, [
    [
      `${env.WORLD_SUPABASE_URL}/rest/v1/rpc/album_like`,
      'POST',
      {
        p_gallery: 'kin',
        p_item_id: 'still',
        p_token_hash: 'hash',
        p_ip_hash: 'ip',
      },
    ],
  ]);
});

test('inactive, mismatched and draft galleries never increment or send events', async () => {
  for (const row of [
    { character: 'kin', is_active: false },
    { character: 'dred', is_active: true },
  ]) {
    const { options, events } = setup();
    options.store.galleryItem = async () => row;
    options.store.recordLike = async () => {
      assert.fail('must not increment');
    };
    assert.equal((await handleAlbumLike(request(), options)).status, 404);
    assert.equal(events.length, 0);
  }
  const { options } = setup({ canon: { characters: [{ slug: 'kin', status: 'draft' }] } });
  assert.equal((await handleAlbumLike(request(), options)).status, 404);
});

test('database rate limit and independent IP limit return 429 without forwarding', async () => {
  const { options, events } = setup();
  options.store.recordLike = async () => ({ count: 4, added: false, limited: true });
  assert.equal((await handleAlbumLike(request(), options)).status, 429);
  assert.equal(events.length, 0);
  options.ipLimiter = { allow: () => false };
  options.store.galleryItem = async () => {
    assert.fail('must not query after rate limit');
  };
  assert.equal((await handleAlbumLike(request(), options)).status, 429);
});
