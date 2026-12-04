import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import type { Server as IOServer } from 'socket.io';
import { config } from '../config.ts';
import type { Store } from '../db/Store.ts';
import { BROWSER_HEADERS, MomentSignals, ProcTracker, Transcriber, VisionLLM } from '../engine.ts';
import { HttpError, badRequest, notFound } from '../http.ts';
import type { ChatHistory } from './ChatHistory.ts';
import { kickTimeMs } from './ChatHistory.ts';
import type { Exporter } from './Exporter.ts';
import { measureLoudness, type Run } from './MomentScanner.ts';
import {
  KIND_FOLDERS,
  chatLog,
  candidateLimit,
  chatTimeline,
  clock,
  coverSpans,
  contextText,
  cuesIn,
  fileClock,
  heuristicBounds,
  mergeRollingCues,
  mergeScenes,
  parseSubtitlePlaylist,
  parseVtt,
  rankScore,
  reactionOf,
  regionsFor,
  safeName,
  sanitizeScenes,
  signalScore,
  toSrt,
  transcriptCoverage,
  type ChatBucket,
  type ChatMsg,
  type Cue,
  type Region,
  type Scene,
} from './huntSignals.ts';

const CLIP_DIR = process.env.CLIP_OUTPUT_DIR || path.join(config.dataDir, 'clips');
/** Kick altyazısı yayının bu kadarından azını kapsıyorsa whisper'a düşülür. */
const MIN_SUB_COVERAGE = 0.25;
/** LLM'in en az bu puanı verdiği sahneler alınır. */
const MIN_LLM_SCORE = 5;
/** İndirilen sahnenin başına/sonuna eklenen pay (anahtar kare hizası ve nefes payı). */
const PAD_BEFORE = 2;
const PAD_AFTER = 2;
const POLL_MS = 3000;
const TRANSCRIPT_LABEL: Record<string, string> = {
  kick: "Kick'in otomatik altyazısı",
  whisper: 'whisper (tamamı)',
  'kick+whisper': "Kick altyazısı + sahne çevreleri whisper",
  yok: 'yok',
};
const ACTIVE = ['queued', 'analyzing', 'downloading'];

export type TranscriptMode = 'auto' | 'whisper';
type TranscriptSource = 'kick' | 'whisper' | 'kick+whisper' | 'yok';

export interface HuntOptions {
  max: number;
  transcript: TranscriptMode;
}

interface Video {
  id: string | number;
  title: string;
  startedAt: string | null;
  durationSec: number;
  thumbnailUrl: string;
  sourceUrl: string;
}

interface Stats {
  transcript?: { source: TranscriptSource; coverage: number; lines: number };
  chatMessages?: number;
  chatNote?: string | null;
  audio?: boolean;
  candidates?: number;
  analyzer?: string;
  scenes?: Scene[];
  analyzedAt?: string;
}

interface HuntRun extends Run {
  key: string;
}

/**
 * An avcısı: Kick'teki geçmiş bir yayını indirmeden tarar, en çok tepki alan
 * ve en komik sahneleri bulur, yalnız o sahneleri kaynak kalitede indirip
 * yayın ve tür klasörlerine dizer.
 *
 * 1. Analiz (koşut): Kick'in yayına gömülü otomatik altyazısı (tam transkript,
 *    saniyeler içinde), Kick sohbetinin tamamı, en düşük kalitenin (160p)
 *    yalnız sesi → saniyelik ses seviyesi. Altyazı yoksa/çok seyrekse ya da
 *    istenirse transkript yerel whisper ile sesten çıkarılır.
 * 2. Sohbet ve ses patlamaları aday anları verir; yakın adaylar bölgelere
 *    toplanır ve her bölgenin dökümü (konuşma + sohbet + ses) LLM'e gider.
 *    LLM sahnenin konusunun başladığı ve bittiği anı seçer — süre sınırı yok.
 *    LLM yoksa sınır, kesintisiz konuşma ve sohbet tepkisinin sönmesinden çıkar.
 * 3. Sahneler mevcut yayın aralığı indirmesiyle (kaynak kalite) iner; dosya
 *    dışa aktarma klasöründe Anlar/<kanal>/<tarih başlık>/<Tür>/ altına
 *    bağlanır, yanına altyazı (.srt) ve sohbet dökümü yazılır.
 */
export class MomentHunter {
  private queue: number[] = [];
  private current: number | null = null;
  private runs = new Map<number, HuntRun>();

  constructor(
    private store: Store,
    private io: IOServer,
    private vodScanner: any,
    private chatHistory: ChatHistory,
    private exporter: Exporter,
  ) {}

  /** Açılışta yarım kalan avları sıraya geri koyar (önbellek sayesinde baştan başlamaz). */
  init() {
    const rows = this.store.all(`SELECT id FROM moment_hunts WHERE status IN ('queued','analyzing','downloading') ORDER BY id`);
    for (const r of rows) {
      this.store.run(`UPDATE moment_hunts SET status = 'queued', step = 'yeniden başlatılınca sıraya alındı' WHERE id = ?`, [r.id]);
      this.queue.push(Number(r.id));
    }
    this.pump();
  }

  /* ── Liste ve ayrıntı ──────────────────────────────────────────────── */

  list(userId: number) {
    const hunts = this.store.all('SELECT * FROM moment_hunts WHERE user_id = ? ORDER BY id DESC LIMIT 60', [userId]);
    const counts = this.store.all(
      `SELECT c.hunt_id, COUNT(*) AS total, SUM(c.status = 'ready') AS ready FROM moment_hunt_clips c
       JOIN moment_hunts h ON h.id = c.hunt_id WHERE h.user_id = ? GROUP BY c.hunt_id`,
      [userId],
    );
    const byId = new Map(counts.map((c) => [Number(c.hunt_id), c]));
    return hunts.map((h) => this.view(h, byId.get(Number(h.id))));
  }

  detail(userId: number, id: number) {
    const h = this.row(userId, id);
    const clips = this.store.all('SELECT * FROM moment_hunt_clips WHERE hunt_id = ? ORDER BY rank', [id]);
    const jobs = new Map(
      this.store
        .all(`SELECT id, status, progress, vod_path FROM vod_scan_jobs WHERE hunt_id = ? AND user_id = ?`, [id, userId])
        .map((j) => [Number(j.id), j]),
    );
    return {
      hunt: this.view(h, { total: clips.length, ready: clips.filter((c) => c.status === 'ready').length }),
      clips: clips.map((c) => {
        const job = c.vod_job_id ? jobs.get(Number(c.vod_job_id)) : null;
        return {
          id: Number(c.id),
          rank: Number(c.rank),
          start: Number(c.start_sec),
          end: Number(c.end_sec),
          kind: c.kind,
          score: c.score,
          title: c.title,
          reason: c.reason,
          chat: parse(c.chat, null),
          status: c.status,
          error: c.error,
          vodJobId: c.vod_job_id ? Number(c.vod_job_id) : null,
          progress: job && c.status !== 'ready' ? Number(job.progress) || 0 : null,
          // Sunucu yolu verilmez; indirme işinin deterministik adresi.
          videoUrl: job?.vod_path && fs.existsSync(String(job.vod_path)) ? `/clips/${userId}/vod-work/${c.vod_job_id}/vod.mp4` : null,
          fileName: c.file_path ? path.basename(String(c.file_path)) : null,
        };
      }),
    };
  }

  private view(h: any, counts?: { total?: unknown; ready?: unknown }) {
    const stats: Stats = parse(h.stats, {});
    return {
      id: Number(h.id),
      channel: h.channel_slug,
      videoId: String(h.video_id),
      title: h.title,
      thumbnailUrl: h.thumbnail_url,
      startedAt: h.stream_started_at,
      durationSec: Number(h.duration_sec) || 0,
      status: h.status,
      step: h.step,
      progress: Number(h.progress) || 0,
      error: h.error,
      options: parse(h.options, {}),
      transcript: stats.transcript ?? null,
      chatMessages: stats.chatMessages ?? null,
      chatNote: stats.chatNote ?? null,
      analyzer: stats.analyzer ?? null,
      outDir: h.out_dir ?? null,
      clipsTotal: Number(counts?.total) || 0,
      clipsReady: Number(counts?.ready) || 0,
      createdAt: h.created_at,
      completedAt: h.completed_at,
      running: this.runs.has(Number(h.id)),
    };
  }

  private row(userId: number, id: number) {
    const h = this.store.get('SELECT * FROM moment_hunts WHERE id = ? AND user_id = ?', [id, userId]);
    if (!h) throw notFound('Av bulunamadı');
    return h;
  }

  /* ── Başlat / iptal / sil ──────────────────────────────────────────── */

  async start(userId: number, { channel, videoIds, options }: { channel: string; videoIds: string[]; options: HuntOptions }) {
    // Yalnız künye gerekir; m3u8 bağlantıları av başlarken tek tek çözülür.
    const videos: Video[] = await this.vodScanner.fetcher.listVideos(channel, { sources: false });
    const created: number[] = [];
    const skipped: string[] = [];
    for (const vid of videoIds) {
      const v = videos.find((x) => String(x.id) === String(vid));
      if (!v) throw badRequest('Seçilen yayın kanalın listesinde yok (silinmiş olabilir) — listeyi yenile');
      const busy = this.store.get(`SELECT id FROM moment_hunts WHERE user_id = ? AND video_id = ? AND status IN ('queued','analyzing','downloading')`, [userId, String(v.id)]);
      if (busy) {
        skipped.push(v.title || String(v.id));
        continue;
      }
      const started = kickTimeMs(v.startedAt);
      const ins = this.store.run(
        `INSERT INTO moment_hunts (user_id, channel_slug, video_id, title, thumbnail_url, stream_started_at, duration_sec, status, step, options)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 'sırada', ?)`,
        [userId, channel, String(v.id), v.title || null, v.thumbnailUrl || null, Number.isFinite(started) ? new Date(started) : null, v.durationSec || 0, JSON.stringify(options)],
      );
      const id = Number(ins.lastInsertRowid);
      created.push(id);
      this.queue.push(id);
      this.emit(userId, id, 'queued', 'sırada', 0);
    }
    this.pump();
    return { created, skipped };
  }

  retry(userId: number, id: number) {
    const h = this.row(userId, id);
    if (ACTIVE.includes(h.status)) return { queued: false };
    this.store.run(`UPDATE moment_hunts SET status = 'queued', step = 'sırada', progress = 0, error = NULL, completed_at = NULL WHERE id = ?`, [id]);
    this.store.run(`UPDATE moment_hunt_clips SET status = 'pending', error = NULL WHERE hunt_id = ? AND status = 'failed'`, [id]);
    this.queue.push(id);
    this.emit(userId, id, 'queued', 'sırada', 0);
    this.pump();
    return { queued: true };
  }

  /** Analizi yeniden yapar (sohbet/altyazı önbelleği korunur, sahneler yeniden seçilir). */
  reanalyze(userId: number, id: number) {
    const h = this.row(userId, id);
    if (ACTIVE.includes(h.status)) throw badRequest('Av sürüyor — bitmesini bekle ya da iptal et');
    const stats: Stats = parse(h.stats, {});
    delete stats.scenes;
    this.store.run(`UPDATE moment_hunts SET stats = ? WHERE id = ?`, [JSON.stringify(stats), id]);
    this.store.run(`DELETE FROM moment_hunt_clips WHERE hunt_id = ? AND status != 'ready'`, [id]);
    return this.retry(userId, id);
  }

  async cancel(userId: number, id: number) {
    const h = this.row(userId, id);
    this.queue = this.queue.filter((q) => q !== id);
    const run = this.runs.get(id);
    if (run) {
      run.abort.abort();
      for (const p of run.procs) p.kill('SIGKILL');
      ProcTracker.kill(run.key);
    }
    for (const j of this.store.all(`SELECT id FROM vod_scan_jobs WHERE hunt_id = ? AND user_id = ? AND status IN ('queued','processing','paused')`, [id, userId])) {
      await this.vodScanner.cancel(Number(j.id), userId).catch(() => {});
    }
    if (ACTIVE.includes(h.status)) {
      this.store.run(`UPDATE moment_hunts SET status = 'cancelled', step = 'iptal edildi', completed_at = ? WHERE id = ?`, [new Date(), id]);
      this.emit(userId, id, 'cancelled', 'iptal edildi', null);
    }
    return { cancelled: true };
  }

  /** Avı ve indirme işlerini siler; klasöre yazılan dosyalar kullanıcının, kalır. */
  async remove(userId: number, id: number) {
    await this.cancel(userId, id);
    for (const j of this.store.all(`SELECT id FROM vod_scan_jobs WHERE hunt_id = ? AND user_id = ?`, [id, userId])) {
      await this.vodScanner.remove(Number(j.id), userId).catch(() => {});
    }
    fs.rmSync(this.workDir(userId, id), { recursive: true, force: true });
    this.store.run('DELETE FROM moment_hunts WHERE id = ? AND user_id = ?', [id, userId]);
    this.emit(userId, id, 'deleted', '', null);
  }

  /** Avın klasörünü Finder/Gezgin'de açar (yalnız bu bilgisayardan). */
  reveal(userId: number, id: number) {
    const h = this.row(userId, id);
    const dir = h.out_dir && fs.existsSync(h.out_dir) ? String(h.out_dir) : null;
    if (!dir) throw badRequest('Klasör henüz yok — sahneler inince oluşur');
    const [cmd, args] = process.platform === 'darwin' ? ['open', [dir]] : process.platform === 'win32' ? ['explorer', [dir]] : ['xdg-open', [dir]];
    execFile(cmd, args as string[], () => {});
    return { dir };
  }

  /* ── Kuyruk ────────────────────────────────────────────────────────── */

  private pump() {
    if (this.current !== null) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    this.current = next;
    void this.run(next).finally(() => {
      this.current = null;
      this.pump();
    });
  }

  private emit(userId: number, huntId: number, status: string, step: string, progress: number | null, extra: Record<string, unknown> = {}) {
    this.io.to(`user:${userId}`).emit('hunt:update', { huntId, status, step, progress, ...extra });
  }

  private setStep(userId: number, id: number, status: string, step: string, progress: number) {
    // İptal edilmiş avın geç gelen ilerleme bildirimleri durumu geri yazmasın.
    if (!this.runs.has(id) || this.runs.get(id)!.abort.signal.aborted) return;
    this.store.run('UPDATE moment_hunts SET status = ?, step = ?, progress = ? WHERE id = ?', [status, step, Math.round(progress), id]);
    this.emit(userId, id, status, step, Math.round(progress));
  }

  private workDir(userId: number, id: number) {
    return path.join(CLIP_DIR, String(userId), 'hunts', String(id));
  }

  private checkAbort(run: HuntRun) {
    if (run.abort.signal.aborted) throw new HttpError(499, 'İptal edildi');
  }

  private async run(id: number) {
    const h = this.store.get('SELECT * FROM moment_hunts WHERE id = ?', [id]);
    if (!h || h.status !== 'queued') return;
    const userId = Number(h.user_id);
    const run: HuntRun = { abort: new AbortController(), procs: new Set(), key: `hunt-${id}` };
    this.runs.set(id, run);
    try {
      await this.hunt(h, run);
    } catch (err) {
      const aborted = run.abort.signal.aborted;
      const msg = aborted ? 'İptal edildi' : err instanceof Error ? err.message : String(err);
      if (!aborted) {
        console.error(`[An avcısı] Av ${id} başarısız:`, msg);
        this.store.run(`UPDATE moment_hunts SET status = 'failed', step = 'başarısız', error = ?, completed_at = ? WHERE id = ?`, [msg.slice(0, 400), new Date(), id]);
        this.emit(userId, id, 'failed', msg, null);
      }
    } finally {
      this.runs.delete(id);
      // Analiz sesi büyük; av bitince gerekmez (seviyeler ve transkript önbellekte).
      // İptal/hatada yeniden deneme için kalır; avı silmek klasörü toptan siler.
      const st = this.store.get('SELECT status FROM moment_hunts WHERE id = ?', [id])?.status;
      if (st === 'done') fs.rmSync(path.join(this.workDir(userId, id), 'audio.m4a'), { force: true });
    }
  }

  /* ── Av ────────────────────────────────────────────────────────────── */

  private async hunt(h: any, run: HuntRun) {
    const id = Number(h.id);
    const userId = Number(h.user_id);
    const channel = String(h.channel_slug);
    const options: HuntOptions = { max: 15, transcript: 'auto', ...parse(h.options, {}) };
    const workDir = this.workDir(userId, id);
    fs.mkdirSync(workDir, { recursive: true });
    const settings = await this.store.getSettings(userId).catch(() => null);
    const language = settings?.language === 'en' ? 'en' : 'tr';

    this.setStep(userId, id, 'analyzing', 'yayın bulunuyor', 1);
    const video: Video | null = await this.vodScanner.fetcher.getVideo(channel, String(h.video_id));
    if (!video) throw new Error('Yayın artık Kick\'in listesinde yok (Kick eski yayınları siler)');
    if (!video.sourceUrl) throw new Error('Yayının kaydına ulaşılamadı (abonelere özel olabilir)');
    const baseMs = kickTimeMs(video.startedAt);
    const duration = Number(video.durationSec) || Number(h.duration_sec) || 0;
    if (!duration) throw new Error('Yayının süresi bilinmiyor');

    let stats: Stats = parse(h.stats, {});
    const saveStats = () => this.store.run('UPDATE moment_hunts SET stats = ? WHERE id = ?', [JSON.stringify(stats), id]);

    // Sohbet dökümü klip başına sohbet dosyası için de gerekir (önbellekten gelir).
    let chat: ChatMsg[] = [];
    let cues: Cue[] = [];
    if (!stats.scenes) {
      const analysis = await this.analyze({ id, userId, channel, video, baseMs, duration, workDir, language, options, run });
      chat = analysis.chat;
      cues = analysis.cues;
      stats = { ...stats, ...analysis.stats };
      saveStats();
    } else {
      chat = readJson(path.join(workDir, 'chat.json'), []);
      cues = readJson(path.join(workDir, 'transcript.json'), []);
    }
    this.checkAbort(run);

    const scenes = stats.scenes ?? [];
    if (!scenes.length) {
      this.store.run(`UPDATE moment_hunts SET status = 'done', step = ?, progress = 100, completed_at = ? WHERE id = ?`, ['uygun sahne bulunamadı', new Date(), id]);
      this.emit(userId, id, 'done', 'uygun sahne bulunamadı', 100);
      return;
    }

    // Klasör: <dışa aktarma>/Anlar/<kanal>/<tarih> <başlık>/
    const day = Number.isFinite(baseMs) ? localDay(new Date(baseMs)) : localDay(new Date());
    const outDir = path.join(this.exporter.dir, 'Anlar', safeName(channel, 40), `${day} ${safeName(video.title || `Yayın ${video.id}`, 60)}`);
    fs.mkdirSync(outDir, { recursive: true });
    this.store.run('UPDATE moment_hunts SET out_dir = ? WHERE id = ?', [outDir, id]);

    await this.downloadScenes({ id, userId, channel, video, scenes, chat, cues, outDir, workDir, language, run });
    this.checkAbort(run);
    this.writeIndex({ id, userId, channel, video, outDir, cues, stats });

    const ready = Number(this.store.get(`SELECT COUNT(*) AS n FROM moment_hunt_clips WHERE hunt_id = ? AND status = 'ready'`, [id])?.n) || 0;
    const failed = Number(this.store.get(`SELECT COUNT(*) AS n FROM moment_hunt_clips WHERE hunt_id = ? AND status = 'failed'`, [id])?.n) || 0;
    const step = failed ? `${ready} sahne indi, ${failed} sahne inemedi` : `${ready} sahne indi ve klasörlendi`;
    this.store.run(`UPDATE moment_hunts SET status = 'done', step = ?, progress = 100, completed_at = ? WHERE id = ?`, [step, new Date(), id]);
    this.emit(userId, id, 'done', step, 100);
  }

  /* ── 1. Analiz ─────────────────────────────────────────────────────── */

  private async analyze(p: {
    id: number;
    userId: number;
    channel: string;
    video: Video;
    baseMs: number;
    duration: number;
    workDir: string;
    language: string;
    options: HuntOptions;
    run: HuntRun;
  }) {
    const { id, userId, channel, video, baseMs, duration, workDir, language, options, run } = p;
    const pct = { subs: 0, chat: 0, audio: 0 };
    let chatCount = 0;
    const report = () =>
      this.setStep(userId, id, 'analyzing', `altyazı, sohbet (${chatCount.toLocaleString('tr-TR')} mesaj) ve ses taranıyor`, 2 + ((pct.subs + pct.chat + pct.audio) / 3) * 0.6);
    report();

    const subsTask = this.kickSubtitles(video.sourceUrl, language, path.join(workDir, 'subs.json'), run, (v) => {
      pct.subs = v;
      report();
    }).catch((err: unknown) => {
      if (run.abort.signal.aborted) throw err;
      console.error(`[An avcısı] Av ${id}: Kick altyazısı alınamadı:`, err instanceof Error ? err.message : err);
      return [] as Cue[];
    });

    let chatNote: string | null = null;
    const chatTask = (
      Number.isFinite(baseMs)
        ? this.chatHistory.messagesFor(channel, baseMs, duration, {
            cacheFile: path.join(workDir, 'chat.json'),
            signal: run.abort.signal,
            onProgress: (v, c) => {
              pct.chat = v;
              chatCount = c;
              report();
            },
          })
        : Promise.reject(new Error('Yayının başlangıç saati bilinmiyor'))
    )
      .catch((err: unknown) => {
        if (run.abort.signal.aborted) throw err;
        chatNote = err instanceof Error ? err.message : String(err);
        console.error(`[An avcısı] Av ${id}: sohbet alınamadı, altyazı ve sesle devam:`, chatNote);
        return [] as ChatMsg[];
      })
      .finally(() => {
        pct.chat = 100;
      });

    const audioPath = path.join(workDir, 'audio.m4a');
    const levelsFile = path.join(workDir, 'loudness.json');
    const audioTask = (async () => {
      const cached = readJson<number[]>(levelsFile, []);
      // Ses whisper için de gerekir; seviyeler önbellekte olsa bile dosya yoksa yeniden iner.
      if (cached.length && (!Transcriber.isAvailable() || fs.existsSync(audioPath))) {
        pct.audio = 100;
        return cached;
      }
      if (!fs.existsSync(audioPath)) {
        // En düşük kalitenin parçaları koşut iner (9 saatlik yayın ~1 GB, birkaç dakika),
        // sonra yalnız ses ayrılır ve görüntü silinir.
        const tsPath = path.join(workDir, 'analysis.ts');
        try {
          await this.vodScanner.fetcher.downloadSegments(video.sourceUrl, tsPath, {
            quality: '160p',
            signal: run.abort.signal,
            onProgress: (v: number) => {
              pct.audio = Math.round(v * 0.75);
              report();
            },
          });
          this.checkAbort(run);
          await runProc('ffmpeg', ['-y', '-loglevel', 'error', '-i', tsPath, '-vn', '-c:a', 'copy', audioPath], run);
        } catch (err) {
          fs.rmSync(audioPath, { force: true });
          throw err;
        } finally {
          fs.rmSync(tsPath, { force: true });
        }
      }
      this.checkAbort(run);
      return measureLoudness(audioPath, duration, levelsFile, run, (v) => {
        pct.audio = 75 + Math.round(v * 0.25);
        report();
      });
    })().catch((err: unknown) => {
      if (run.abort.signal.aborted) throw err;
      console.error(`[An avcısı] Av ${id}: ses analizi yapılamadı:`, err instanceof Error ? err.message : err);
      return [] as number[];
    });

    const [subs, chat, levels] = await Promise.all([subsTask, chatTask, audioTask]);
    this.checkAbort(run);

    // Adaylar: sohbet ve ses patlamaları; yakın olanlar bölgelerde toplanır.
    const timeline = chatTimeline(chat, duration);
    const candidates = MomentSignals.mergeCandidates(
      {
        chat: MomentSignals.chatCandidates(chat, duration, { limit: 70 }),
        audio: MomentSignals.audioCandidates(levels, duration, { limit: 30 }),
      },
      duration,
      { limit: candidateLimit(duration, options.max) },
    );
    const regions = regionsFor(candidates, duration);

    // Transkript: Kick'in otomatik altyazısı oyun/video sesinde çoğu zaman bozuk.
    // whisper varsa: "auto" yalnız bölgeleri (sahnelerin arandığı yerler), "whisper"
    // ya da altyazısı olmayan yayında tamamını yazıya döker.
    let cues = subs;
    let source: TranscriptSource = subs.length ? 'kick' : 'yok';
    const coverage = transcriptCoverage(subs, duration);
    const canWhisper = Transcriber.isAvailable() && fs.existsSync(audioPath);
    if (canWhisper && (options.transcript === 'whisper' || coverage < MIN_SUB_COVERAGE)) {
      this.setStep(userId, id, 'analyzing', 'yayının tamamı yazıya dökülüyor (uzun yayında birkaç dakika sürer)', 64);
      const whisper = await this.whisperTranscript(audioPath, workDir, duration, language, run).catch((err: unknown) => {
        if (run.abort.signal.aborted) throw err;
        console.error(`[An avcısı] Av ${id}: whisper başarısız:`, err instanceof Error ? err.message : err);
        return [] as Cue[];
      });
      if (whisper.length) {
        cues = whisper;
        source = 'whisper';
      }
    } else if (canWhisper && regions.length) {
      const spans = coverSpans(regions);
      const total = spans.reduce((n, r) => n + (r.to - r.from), 0);
      let doneSec = 0;
      const parts = await this.whisperRegions(audioPath, workDir, spans, language, run, (sec) => {
        doneSec += sec;
        this.setStep(userId, id, 'analyzing', `sahne adaylarının konuşması yazıya dökülüyor (${clock(doneSec)}/${clock(total)})`, 62 + (doneSec / Math.max(1, total)) * 14);
      });
      if (parts.length) {
        cues = [...subs.filter((c) => !spans.some((r) => c.end > r.from && c.start < r.to)), ...parts].sort((x, y) => x.start - y.start);
        source = subs.length ? 'kick+whisper' : 'whisper';
      }
    }
    this.checkAbort(run);
    writeJson(path.join(workDir, 'transcript.json'), cues);

    const stats: Stats = {
      transcript: { source, coverage: Math.round(transcriptCoverage(cues, duration) * 100) / 100, lines: cues.length },
      chatMessages: chat.length,
      chatNote,
      audio: levels.length > 0,
      candidates: candidates.length,
    };
    if (!candidates.length) {
      return { chat, cues, stats: { ...stats, scenes: [], analyzer: 'yok', analyzedAt: new Date().toISOString() } };
    }

    // Sahneler: LLM bölge bölge; yoksa sinyalden.
    let scenes: Scene[] = [];
    let analyzer = 'sinyal';
    if (VisionLLM.isTextAvailable()) {
      analyzer = String(VisionLLM.textProvider() || 'llm');
      let done = 0;
      const results = await mapLimit(regions, 3, async (region) => {
        this.checkAbort(run);
        let found: Scene[];
        try {
          found = await this.judgeRegion(region, cues, timeline, levels, duration);
        } catch (err) {
          if (run.abort.signal.aborted) throw err;
          console.error(`[An avcısı] Av ${id}: ${clock(region.from)} bölgesi değerlendirilemedi, sinyale düşülüyor:`, err instanceof Error ? err.message : err);
          found = this.heuristicScenes(region, cues, timeline, duration);
        }
        done++;
        this.setStep(userId, id, 'analyzing', `sahneler değerlendiriliyor (${done}/${regions.length})`, 76 + (done / regions.length) * 22);
        return found;
      });
      scenes = results.flat();
    } else {
      scenes = regions.flatMap((r) => this.heuristicScenes(r, cues, timeline, duration));
    }

    for (const s of scenes) {
      s.reaction = reactionOf(timeline, s.start, s.end);
      s.rank = rankScore(s);
    }
    const chosen = mergeScenes(scenes)
      .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))
      .slice(0, Math.max(1, Math.min(60, options.max)));

    return { chat, cues, stats: { ...stats, scenes: chosen, analyzer, analyzedAt: new Date().toISOString() } };
  }

  /** Bölgenin dökümünü LLM'e verip sahneleri alır. */
  private async judgeRegion(region: Region, cues: Cue[], timeline: ChatBucket[], levels: number[], duration: number): Promise<Scene[]> {
    const doc = contextText(region.from, region.to, cues, timeline, levels);
    const peaks = region.candidates
      .map((c) => {
        const parts = [clock(c.t)];
        if (c.chat) parts.push(`sohbet ${c.chat.multiple}x, kahkaha ${c.chat.laugh ?? 0}, heyecan ${c.chat.hype ?? 0}`);
        if (c.audio) parts.push(`ses +${c.audio.deltaDb} dB`);
        return `- ${parts.join(' · ')}`;
      })
      .join('\n');
    const prompt = `Sen bir Kick yayıncısının klip ve mizah editörüsün. Aşağıda bir yayının ${clock(region.from)}–${clock(region.to)} bölümünün zamana dizili dökümü var: yayıncının konuşması (otomatik altyazı; hatalı olabilir, oyun/video sesi de karışmış olabilir), sohbetin olağan hızına göre patlamaları ("sohbet 4.2x"), tepki emote'ları ve örnek mesajlar, ses yükselmeleri. Sohbet tepkisi olaydan 5–15 saniye SONRA gelir.

Sohbetin ya da sesin sert tepki verdiği anlar:
${peaks}

Görev: Komik bir mizah editinde kullanılacak sahneleri çıkar. Öncelik komik anlar (gülünç olay, şaka, rezillik, absürt durum, yayıncının komik tepkisi ya da sinirlenmesi, sohbetle atışma, beklenmedik son). Sohbetin çok güçlü tepki verdiği önemli, heyecanlı ya da duygusal anları da al.

Sahne sınırları:
- start: komik durumu ya da konuyu kuran ilk an. Girişi kesme; izleyen bağlamı anlamalı. Kısa bir espride bile kurulumu dahil et (sahne en az ~15 saniye).
- end: espri/olay ve yayıncının tepkisi bitince. Cümle ortasında kesme.
- Uzunluk serbest: konu ne kadar sürüyorsa o kadar (10 saniye de olabilir, birkaç dakika da). Konu değişince bitir, gereksiz uzatma.
- Aynı olay tek sahne; ayrı olaylar ayrı sahne. Sahneler bu bölümün içinde olmalı.
- Zayıf ya da olaysız anları, komut/çekiliş/bağış/abone spamını, reklamı ve müziği alma. Uygun sahne yoksa boş liste döndür.

Alanlar:
- start, end: "S:DD:SS" biçiminde yayın saati (dökümdeki saatler gibi).
- kind: komik | heyecanli | aksiyon | duygusal
- score: 0–10, mizah editinde ne kadar işe yarar (8 ve üstü = mutlaka kullanılmalı).
- title: en fazla 6 kelimelik Türkçe başlık.
- reason: ne olduğunu ve neden komik/güçlü olduğunu anlatan tek kısa Türkçe cümle.

Döküm:
${doc}

SADECE JSON: {"scenes":[{"start":"1:02:10","end":"1:03:40","kind":"komik","score":8,"title":"...","reason":"..."}]}`;
    // Bozuk JSON (uzun yanıtın kesilmesi vb.) bir kez daha sorulur.
    let d: unknown;
    try {
      d = await VisionLLM.generateJson({ prompt, purpose: 'text', maxOutput: 1800, temperature: 0.3, timeout: 240_000, prefer: 'claude' });
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      d = await VisionLLM.generateJson({ prompt, purpose: 'text', maxOutput: 2400, temperature: 0.2, timeout: 240_000, prefer: 'claude' });
    }
    return sanitizeScenes(d, region, duration)
      .filter((s) => s.score >= MIN_LLM_SCORE)
      .map((s) => (s.end - s.start < 15 ? { ...s, start: Math.max(0, s.end - 15) } : s));
  }

  private heuristicScenes(region: Region, cues: Cue[], timeline: ChatBucket[], duration: number): Scene[] {
    return region.candidates.map((c) => {
      const b = heuristicBounds(c, cues, timeline, duration);
      const l = MomentSignals.heuristicLabel(c);
      // Başlık: sahnenin ilk sözleri (yapay zekâ yokken en tanıdık ipucu).
      const said = cuesIn(cues, b.start, b.end)
        .map((x) => x.text)
        .join(' ')
        .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 6)
        .join(' ');
      return { ...b, kind: l.kind, score: signalScore(c), title: said, reason: l.reason };
    });
  }

  /* ── Transkript kaynakları ─────────────────────────────────────────── */

  /** Kick'in yayına gömdüğü otomatik altyazı (IVS) — yayının dilindeki iz. */
  private async kickSubtitles(sourceUrl: string, language: string, cacheFile: string, run: HuntRun, onProgress: (pct: number) => void): Promise<Cue[]> {
    const cached = readJson<Cue[] | null>(cacheFile, null);
    if (cached) {
      onProgress(100);
      return cached;
    }
    const info = await this.vodScanner.fetcher.masterInfo(sourceUrl);
    const track = info.subtitles.find((s: { language: string }) => s.language === language) ?? info.subtitles.find((s: { language: string }) => s.language.startsWith(language));
    if (!track) {
      onProgress(100);
      writeJson(cacheFile, []);
      return [];
    }
    const playlist = await axios.get(track.url, { headers: BROWSER_HEADERS, timeout: 20_000, signal: run.abort.signal });
    const parts = parseSubtitlePlaylist(String(playlist.data), track.url);
    const all: Cue[] = [];
    let done = 0;
    await mapLimit(parts, 12, async (part) => {
      this.checkAbort(run);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await axios.get(part.url, { headers: BROWSER_HEADERS, timeout: 15_000, responseType: 'text', signal: run.abort.signal });
          all.push(...parseVtt(String(res.data)));
          break;
        } catch (err) {
          if (run.abort.signal.aborted) throw err;
          if ((err as { response?: { status?: number } }).response?.status === 404) break;
          await sleep(800 * (attempt + 1));
        }
      }
      done++;
      if (done % 40 === 0) onProgress(Math.round((done / parts.length) * 100));
    });
    const cues = mergeRollingCues(all);
    writeJson(cacheFile, cues);
    onProgress(100);
    return cues;
  }

  /** Yayının tamamını yerel whisper ile yazıya döker (önbellekli). */
  private async whisperTranscript(audioPath: string, workDir: string, duration: number, language: string, run: HuntRun): Promise<Cue[]> {
    const cacheFile = path.join(workDir, 'whisper.json');
    const cached = readJson<Cue[] | null>(cacheFile, null);
    if (cached?.length) return cached;
    const tmp = path.join(workDir, 'whisper-tmp');
    try {
      const result = await ProcTracker.run(run.key, () => new Transcriber().transcribe(audioPath, tmp, { language, durationSec: duration }));
      this.checkAbort(run);
      const cues: Cue[] = (result?.segments ?? [])
        .map((s: { start: number; end: number; text: string }) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text || '').trim() }))
        .filter((c: Cue) => c.text && Number.isFinite(c.start) && c.end > c.start);
      writeJson(cacheFile, cues);
      return cues;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** Yalnız bölgeleri whisper ile yazıya döker (bölge başına önbellekli). */
  private async whisperRegions(audioPath: string, workDir: string, regions: { from: number; to: number }[], language: string, run: HuntRun, onRegion: (sec: number) => void): Promise<Cue[]> {
    const cacheFile = path.join(workDir, 'whisper-regions.json');
    const cache = readJson<Record<string, Cue[]>>(cacheFile, {});
    const out: Cue[] = [];
    for (const r of regions) {
      this.checkAbort(run);
      const key = `${Math.round(r.from)}-${Math.round(r.to)}`;
      if (!cache[key]) {
        const tmp = path.join(workDir, `whisper-${key}`);
        try {
          fs.mkdirSync(tmp, { recursive: true });
          const part = path.join(tmp, 'a.m4a');
          await runProc('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(r.from), '-i', audioPath, '-t', String(r.to - r.from), '-c', 'copy', part], run);
          const result = await ProcTracker.run(run.key, () => new Transcriber().transcribe(part, tmp, { language, durationSec: r.to - r.from }));
          this.checkAbort(run);
          cache[key] = (result?.segments ?? [])
            .map((s: { start: number; end: number; text: string }) => ({ start: r.from + Number(s.start), end: r.from + Number(s.end), text: String(s.text || '').trim() }))
            .filter((c: Cue) => c.text && c.end > c.start);
          writeJson(cacheFile, cache);
        } catch (err) {
          if (run.abort.signal.aborted) throw err;
          console.error(`[An avcısı] ${clock(r.from)} bölgesi yazıya dökülemedi:`, err instanceof Error ? err.message : err);
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }
      out.push(...(cache[key] ?? []));
      onRegion(r.to - r.from);
    }
    return out;
  }

  /* ── 2. İndirme ve klasörleme ──────────────────────────────────────── */

  private async downloadScenes(p: {
    id: number;
    userId: number;
    channel: string;
    video: Video;
    scenes: Scene[];
    chat: ChatMsg[];
    cues: Cue[];
    outDir: string;
    workDir: string;
    language: string;
    run: HuntRun;
  }) {
    const { id, userId, channel, video, scenes, chat, cues, outDir, workDir, language, run } = p;
    const duration = Number(video.durationSec) || Number.POSITIVE_INFINITY;

    // Sahne satırları (yeniden denemede var olanlar korunur).
    const existing = new Map(this.store.all('SELECT * FROM moment_hunt_clips WHERE hunt_id = ?', [id]).map((c) => [Number(c.rank), c]));
    scenes.forEach((s, i) => {
      if (existing.has(i + 1)) return;
      this.store.run(
        `INSERT INTO moment_hunt_clips (hunt_id, rank, start_sec, end_sec, kind, score, title, reason, chat) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, i + 1, s.start, s.end, s.kind, s.rank ?? s.score, s.title || null, s.reason || null, s.reaction ? JSON.stringify(s.reaction) : null],
      );
    });

    const attempts = new Map<number, number>();
    const total = scenes.length;
    for (;;) {
      this.checkAbort(run);
      const clips = this.store.all('SELECT * FROM moment_hunt_clips WHERE hunt_id = ? ORDER BY rank', [id]);
      const jobs = new Map(
        this.store.all('SELECT id, status, progress, vod_path, range_start_sec, range_end_sec, error FROM vod_scan_jobs WHERE hunt_id = ?', [id]).map((j) => [Number(j.id), j]),
      );
      let pending = 0;
      let progressSum = 0;
      for (const c of clips) {
        if (c.status === 'ready' || c.status === 'failed') {
          progressSum += 100;
          continue;
        }
        const job = c.vod_job_id ? jobs.get(Number(c.vod_job_id)) : null;
        const jobDead = !job || ['failed', 'cancelled', 'expired'].includes(job.status);
        if (jobDead) {
          const n = attempts.get(Number(c.id)) ?? 0;
          if (n >= 2) {
            this.store.run(`UPDATE moment_hunt_clips SET status = 'failed', error = ? WHERE id = ?`, [String(job?.error || 'indirilemedi').slice(0, 300), c.id]);
            progressSum += 100;
            continue;
          }
          attempts.set(Number(c.id), n + 1);
          const startSec = Math.max(0, Number(c.start_sec) - PAD_BEFORE);
          const endSec = Math.min(duration, Number(c.end_sec) + PAD_AFTER);
          try {
            const row = await this.vodScanner.enqueue(userId, { channelSlug: channel, videoId: String(video.id), quality: 'source', range: { startSec, endSec } });
            this.store.run('UPDATE vod_scan_jobs SET hunt_id = ?, title = ? WHERE id = ?', [id, `${c.rank}. ${c.title || 'Sahne'} — ${video.title || 'yayın'}`.slice(0, 200), row.id]);
            this.store.run(`UPDATE moment_hunt_clips SET vod_job_id = ?, status = 'downloading', error = NULL WHERE id = ?`, [row.id, c.id]);
          } catch (err) {
            this.store.run(`UPDATE moment_hunt_clips SET status = 'failed', error = ? WHERE id = ?`, [String(err instanceof Error ? err.message : err).slice(0, 300), c.id]);
          }
          pending++;
          continue;
        }
        if (job.status === 'downloaded' && job.vod_path && fs.existsSync(String(job.vod_path))) {
          try {
            const file = await this.finalizeClip({ clip: c, job, chat, cues, outDir, workDir, language, run });
            this.store.run(`UPDATE moment_hunt_clips SET status = 'ready', file_path = ? WHERE id = ?`, [file, c.id]);
          } catch (err) {
            if (run.abort.signal.aborted) throw err;
            this.store.run(`UPDATE moment_hunt_clips SET status = 'failed', error = ? WHERE id = ?`, [String(err instanceof Error ? err.message : err).slice(0, 300), c.id]);
          }
          progressSum += 100;
          this.emit(userId, id, 'downloading', 'sahne hazır', null, { clipId: Number(c.id) });
          continue;
        }
        pending++;
        progressSum += Number(job.progress) || 0;
      }
      const ready = clips.filter((c) => c.status === 'ready').length;
      this.setStep(userId, id, 'downloading', `sahneler kaynak kalitede iniyor (${ready}/${total})`, 0 + (progressSum / Math.max(1, total)) * 0.98);
      if (!pending) return;
      await sleep(POLL_MS);
    }
  }

  /** İnen sahneyi klasöre bağlar; yanına altyazı ve sohbet dökümü yazar. */
  private async finalizeClip(p: { clip: any; job: any; chat: ChatMsg[]; cues: Cue[]; outDir: string; workDir: string; language: string; run: HuntRun }) {
    const { clip, job, chat, cues, outDir, workDir, language, run } = p;
    const kind = (clip.kind in KIND_FOLDERS ? clip.kind : 'komik') as keyof typeof KIND_FOLDERS;
    const dir = path.join(outDir, KIND_FOLDERS[kind]);
    fs.mkdirSync(dir, { recursive: true });
    const base = `${String(clip.rank).padStart(2, '0')} - ${safeName(clip.title || 'Sahne', 60)} (${fileClock(Number(clip.start_sec))})`;
    const target = path.join(dir, `${base}.mp4`);
    const src = String(job.vod_path);
    fs.rmSync(target, { force: true });
    try {
      // Aynı diskte kopya yer kaplamasın: sabit bağlantı; olmazsa kopya.
      fs.linkSync(src, target);
    } catch {
      await fs.promises.copyFile(src, target);
    }

    const from = Number(job.range_start_sec) || 0;
    const to = Number(job.range_end_sec) || from + (Number(clip.end_sec) - Number(clip.start_sec));
    let srt = '';
    if (Transcriber.isAvailable()) {
      const tmp = path.join(workDir, `srt-${clip.id}`);
      try {
        const result = await ProcTracker.run(run.key, () => new Transcriber().transcribe(src, tmp, { language, durationSec: to - from }));
        const segs: Cue[] = (result?.segments ?? []).map((s: { start: number; end: number; text: string }) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text || '') }));
        if (segs.length) srt = toSrt(segs);
      } catch (err) {
        if (run.abort.signal.aborted) throw err;
        console.error(`[An avcısı] ${base} altyazısı çıkarılamadı, yayın altyazısı kullanılıyor:`, err instanceof Error ? err.message : err);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    if (!srt) srt = toSrt(cuesIn(cues, from, to), from, to - from);
    if (srt) fs.writeFileSync(path.join(dir, `${base}.srt`), srt);
    const log = chatLog(chat, from, to);
    if (log) fs.writeFileSync(path.join(dir, `${base} - sohbet.txt`), `${log}\n`);
    return target;
  }

  /** Yayın klasörüne sahne listesi (anlar.md) ve tam transkript. */
  private writeIndex(p: { id: number; userId: number; channel: string; video: Video; outDir: string; cues: Cue[]; stats: Stats }) {
    const { id, channel, video, outDir, cues, stats } = p;
    const clips = this.store.all('SELECT * FROM moment_hunt_clips WHERE hunt_id = ? ORDER BY rank', [id]);
    const lines = [
      `# ${video.title || 'Yayın'}`,
      '',
      `${channel} · ${video.startedAt ?? ''} (UTC) · ${clock(video.durationSec)} · ${stats.chatMessages ?? 0} sohbet mesajı`,
      `Transkript: ${TRANSCRIPT_LABEL[stats.transcript?.source ?? 'yok']} · Değerlendiren: ${stats.analyzer ?? '-'}`,
      '',
    ];
    for (const c of clips) {
      const r = parse<any>(c.chat, null);
      const kind = KIND_FOLDERS[(c.kind in KIND_FOLDERS ? c.kind : 'komik') as keyof typeof KIND_FOLDERS];
      lines.push(`## ${c.rank}. ${c.title || 'Sahne'} — ${kind}`);
      lines.push(`- Yayında: ${clock(Number(c.start_sec))} – ${clock(Number(c.end_sec))} (${clock(Number(c.end_sec) - Number(c.start_sec))})`);
      if (c.reason) lines.push(`- ${c.reason}`);
      if (r) lines.push(`- Sohbet: olağanın ${r.peakMultiple} katı, ${r.messages} mesaj, kahkaha ${r.laugh}${r.top?.length ? ` · ${r.top.join(' ')}` : ''}`);
      if (c.file_path) lines.push(`- Dosya: ${path.relative(outDir, String(c.file_path))}`);
      else if (c.status === 'failed') lines.push(`- İndirilemedi: ${c.error || ''}`);
      lines.push('');
    }
    fs.writeFileSync(path.join(outDir, 'anlar.md'), lines.join('\n'));
    if (cues.length) fs.writeFileSync(path.join(outDir, 'transkript.txt'), cues.map((c) => `[${clock(c.start)}] ${c.text}`).join('\n') + '\n');
  }
}

/* ── Yardımcılar ─────────────────────────────────────────────────────── */

function parse<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v !== 'string') return v as T;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
    fs.renameSync(`${file}.tmp`, file);
  } catch {
    /* önbellek isteğe bağlı */
  }
}

function localDay(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Alt süreç; avın iptalinde öldürülebilsin diye kayda girer. */
function runProc(cmd: string, args: string[], run: Run): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    run.procs.add(proc);
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      run.procs.delete(proc);
      if (run.abort.signal.aborted) reject(new HttpError(499, 'İptal edildi'));
      else if (code === 0) resolve();
      else reject(new Error(`${cmd} (code ${code}): ${stderr.slice(0, 200)}`));
    });
  });
}

/** En fazla `limit` iş aynı anda; sonuç sırası girdiyle aynı. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
