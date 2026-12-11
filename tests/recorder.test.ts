import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const StreamRecorder = require('../server/engine/StreamRecorder.js');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

/**
 * Geçmişe dönük kayıt: dosya "şimdi"den değil seçilen süre öncesinden başlar.
 * Sohbet eşlemesi stream_recordings.started_at'e dayandığından bu saat
 * dosyanın içeriğinin başladığı an olmalı.
 */
test('geçmişe dönük kayıtta başlangıç saati içeriğin başladığı an olur', { skip: !hasFfmpeg && 'ffmpeg yok' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kesit-rec-'));
  const rows = new Map<number, Record<string, unknown>>();
  const db = {
    async createStreamRecording(p: { startedAt?: Date }) {
      const id = rows.size + 1;
      rows.set(id, { id, status: 'recording', started_at: p.startedAt ?? new Date() });
      return rows.get(id);
    },
    async updateStreamRecording(id: number, _userId: number, data: Record<string, unknown>) {
      rows.set(id, { ...rows.get(id), ...data });
      return rows.get(id);
    },
  };
  const firstStartMs = Date.now() - 3600_000 + 1234;
  let finished!: () => void;
  const done = new Promise<void>((r) => (finished = r));
  const recorder = new StreamRecorder({
    db,
    io: null,
    userId: 1,
    vodFetcher: {
      getLiveVideo: async () => ({ title: 'yayın', sourceUrl: 'https://stream.kick.com/x/master.m3u8', startedAt: '2026-12-11 10:00:00' }),
      resolveVariantUrl: async () => 'https://stream.kick.com/x/1080p60/playlist.m3u8',
    },
    followerFactory: (o: { outputPath: string; fromMs: number }) => ({
      firstStartMs: null as number | null,
      async start() {
        spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:r=10:d=1', '-c:v', 'mpeg2video', '-f', 'mpegts', '-y', o.outputPath]);
        this.firstStartMs = firstStartMs;
        return { reason: 'completed', error: null };
      },
      stop() {},
      abort() {},
    }),
  });
  recorder.outputDir = dir;
  const orig = recorder._sonlandir.bind(recorder);
  recorder._sonlandir = async (...a: unknown[]) => {
    const r = await orig(...a);
    finished();
    return r;
  };

  const before = Date.now();
  await recorder.start('hype', { backfillSec: 3600, follow: false });
  // Satır açılırken bile saat "şimdi" değil, geri sarılan an.
  const created = new Date(rows.get(1)!.started_at as Date).getTime();
  assert.ok(Math.abs(created - (before - 3600_000)) < 5000, `açılışta ${new Date(created).toISOString()}`);

  await done;
  const row = rows.get(1)!;
  assert.equal(row.status, 'ready');
  assert.equal(new Date(row.started_at as Date).getTime(), firstStartMs);
  fs.rmSync(dir, { recursive: true, force: true });
});
