import assert from 'node:assert/strict';
import test from 'node:test';
import { ClipHarvester } from '../server/services/ClipHarvester.ts';

function setup(harvest: object) {
  const settings = { clip_harvest: JSON.stringify(harvest) };
  const store = {
    getHarvestUsers: () => (settings.clip_harvest.includes('"enabled":true') ? [{ user_id: 1, clip_harvest: settings.clip_harvest }] : []),
    getSettings: async () => settings,
    updateSettings: async (_id: number, patch: object) => void Object.assign(settings, patch),
    all: () => [],
  };
  const harvester = new ClipHarvester(store as never, {} as never, {} as never);
  let polls = 0;
  (harvester as unknown as { fetcher: object }).fetcher = { browseClips: async () => (polls++, { clips: [] }) };
  return { harvester, config: () => JSON.parse(settings.clip_harvest), polls: () => polls };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test('klip takibi: önceki oturumdan açık kalan takip açılışta kapanır, klip aranmaz', async () => {
  const s = setup({ enabled: true, channel: 'hype', autoEdit: true, since: '2026-12-19T20:56:11.703Z' });
  await s.harvester.restore();
  await settle();
  assert.equal(s.config().enabled, false);
  assert.equal(s.polls(), 0);
});

test('klip takibi: dinleme yeniden başlayınca yalnız o andan sonrası izlenir', async () => {
  const s = setup({ enabled: false, channel: 'hype', autoEdit: true, since: '2026-12-19T20:56:11.703Z' });
  const before = Date.now();
  await s.harvester.follow(1, 'hype', true);
  await settle();
  s.harvester.stopAll();
  assert.equal(s.config().enabled, true);
  assert.ok(Date.parse(s.config().since) >= before);
  assert.equal(s.polls(), 1);
});
