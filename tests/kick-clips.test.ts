import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, test } from 'node:test';

const require = createRequire(import.meta.url);
const axios = require('axios');
const KickClipFetcher = require('../server/engine/KickClipFetcher.js');

const realGet = axios.get;
KickClipFetcher.retryMs = 1;
afterEach(() => {
  axios.get = realGet;
  KickClipFetcher._kanalKimlikleri.clear();
});

const clip = (id: string) => ({
  id,
  title: 'başlık',
  views_count: 7,
  duration: 30,
  playback_url: `https://clips.kick.com/clips/aa/${id}/playlist.m3u8`,
  thumbnail_url: 'https://clips.kick.com/t.webp',
  created_at: '2026-12-26T15:18:36Z',
});
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

/** Sıradaki yanıtları verir, istekleri kaydeder. */
function fake(handler: (url: string, params: any, n: number) => unknown) {
  const calls: { url: string; params: any }[] = [];
  axios.get = async (url: string, opts: any) => {
    calls.push({ url, params: opts?.params });
    return { data: handler(url, opts?.params, calls.length) };
  };
  return calls;
}

test('Kick klipleri yeni adresten gelir; ilk sayfada imleç gönderilmez, sonraki sayfada gönderilir', async () => {
  const calls = fake((url, params) => {
    if (url.includes('/api/v2/channels/')) return { id: 42 };
    return { data: params.cursor ? { clips: [clip('clip_B')], cursor: null } : { clips: [clip('clip_A')], cursor: 'abc' } };
  });
  const f = new KickClipFetcher();
  const first = await f.browseClips('hype', { cursor: '0', sort: 'view', time: 'week' });
  assert.deepEqual(calls[1], { url: 'https://web.kick.com/api/v1/channels/42/clips', params: { sort: 'views', time: 'week' } });
  assert.equal(first.nextCursor, 'abc');
  assert.equal(first.clips[0].viewCount, 7);
  assert.match(first.clips[0].videoUrl, /playlist\.m3u8$/);

  const second = await f.browseClips('hype', { cursor: first.nextCursor, sort: 'date' });
  assert.deepEqual(calls[2].params, { sort: 'date', time: 'all', cursor: 'abc' });
  assert.equal(second.nextCursor, null);
  assert.equal(calls.length, 3, 'kanal kimliği önbellekten gelir');

  assert.deepEqual((await f.listPopularClips('hype', { limit: 5 })).map((c: { id: string }) => c.id), ['clip_A', 'clip_B']);
});

test('Kick klipleri: 429 yeniden denenir, tanınmayan yanıt boş liste sayılmaz', async () => {
  const calls = fake((url, _params, n) => {
    if (n <= 2) throw httpError(429);
    return url.includes('/api/v2/channels/') ? { id: 42 } : { clips: [] };
  });
  await assert.rejects(new KickClipFetcher().browseClips('hype'), /beklenmeyen biçimde/);
  assert.equal(calls.length, 4);
});

test('Tekil klip bilgisi yeni adresten gelir; silinmiş klip anlaşılır hata verir', async () => {
  fake(() => ({ data: clip('clip_A') }));
  const f = new KickClipFetcher();
  assert.equal((await f.getClipInfo('clip_A')).title, 'başlık');
  fake(() => {
    throw httpError(404);
  });
  await assert.rejects(f.getClipInfo('clip_A'), /silinmiş/);
});
