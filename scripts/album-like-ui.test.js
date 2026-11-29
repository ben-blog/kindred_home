import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

for (const slug of ['kin', 'dred']) {
  test(`${slug} button shows server count, unlikes locally, and retries a failed save`, async () => {
    const file = slug === 'kin' ? '../public/kin/index.html' : '../public/js/dred-album.js';
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const start = source.indexOf(
      slug === 'kin' ? 'let likePending = false;' : 'var likePending = false;'
    );
    const end = source.indexOf("document.getElementById('detail-close')", start);
    let click;
    const liked = {};
    const requests = [];
    const renders = [];
    let succeed = true;
    const ctx = vm.createContext({
      current: 0,
      detailOpen: true,
      index: 1,
      items: [{ id: 'still' }],
      document: {
        getElementById: () => ({
          addEventListener: (_type, handler) => {
            click = handler;
          },
        }),
      },
      getLiked: () => liked,
      likedMap: () => liked,
      setLiked: (id, value) => {
        liked[id] = value;
      },
      localLikeCount: () => 8,
      saveAlbumLike: async (gallery, itemId) => {
        requests.push([gallery, itemId]);
        return succeed;
      },
      updateLikeUI: (id, count) => renders.push({ id, count, liked: Boolean(liked[id]) }),
      updateLike: (id) => renders.push({ id, count: 8, liked: Boolean(liked[id]) }),
    });
    vm.runInContext(source.slice(start, end), ctx);
    await click();
    assert.deepEqual(renders.at(-1), { id: 'still', count: 8, liked: true });
    assert.equal(requests.length, 1);
    await click();
    assert.deepEqual(renders.at(-1), { id: 'still', count: 8, liked: false });
    assert.equal(requests.length, 1);
    succeed = false;
    await click();
    assert.deepEqual(renders.at(-1), { id: 'still', count: 8, liked: false });
    succeed = true;
    await click();
    assert.deepEqual(renders.at(-1), { id: 'still', count: 8, liked: true });
    assert.deepEqual(requests, Array(3).fill([slug, 'still']));
  });
}
