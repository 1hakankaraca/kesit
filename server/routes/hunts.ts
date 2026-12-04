import express from 'express';
import type { AppContext } from '../context.ts';
import { badRequest, engine, intParam, oneOf, requireLocal, slugOrThrow } from '../http.ts';

const TRANSCRIPT = ['auto', 'whisper'] as const;

/**
 * An avcısı: geçmiş yayınlardan seçilenleri tarayıp en komik / en çok tepki
 * alan sahneleri bulur, kaynak kalitede indirip klasörler.
 */
export function huntRoutes({ hunter }: AppContext) {
  const r = express.Router();

  r.get('/hunts', (req, res) => {
    res.json({ hunts: hunter.list(req.user!.id) });
  });

  r.post('/hunts', async (req, res) => {
    const channel = slugOrThrow(req.body?.channel || req.user!.channelSlug);
    const videoIds: string[] = Array.isArray(req.body?.videoIds) ? req.body.videoIds.map((v: unknown) => String(v).trim()).filter(Boolean).slice(0, 20) : [];
    if (!videoIds.length) throw badRequest('En az bir yayın seç');
    const max = Math.min(60, Math.max(1, Number.parseInt(req.body?.max, 10) || 15));
    const transcript = oneOf(req.body?.transcript, TRANSCRIPT, 'auto');
    res.json(await engine(() => hunter.start(req.user!.id, { channel, videoIds, options: { max, transcript } }), 502));
  });

  r.get('/hunts/:id', (req, res) => {
    res.json(hunter.detail(req.user!.id, intParam(req.params.id)));
  });

  r.post('/hunts/:id/cancel', async (req, res) => {
    res.json(await hunter.cancel(req.user!.id, intParam(req.params.id)));
  });

  r.post('/hunts/:id/retry', (req, res) => {
    res.json(hunter.retry(req.user!.id, intParam(req.params.id)));
  });

  r.post('/hunts/:id/reanalyze', (req, res) => {
    res.json(hunter.reanalyze(req.user!.id, intParam(req.params.id)));
  });

  r.post('/hunts/:id/reveal', requireLocal, (req, res) => {
    res.json(hunter.reveal(req.user!.id, intParam(req.params.id)));
  });

  r.delete('/hunts/:id', async (req, res) => {
    await hunter.remove(req.user!.id, intParam(req.params.id));
    res.json({ ok: true });
  });

  return r;
}
