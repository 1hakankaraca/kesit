/**
 * An avcısının saf hesapları: altyazı ayrıştırma, sohbet zaman çizelgesi,
 * LLM'e gidecek bağlam metni, sahne sınırları, birleştirme ve dosya
 * çıktıları (SRT, sohbet dökümü). Ağ ya da disk işi yok — MomentHunter veriyi
 * toplar, burası hesaplar (birim testi kolay olsun diye).
 */
import { MomentSignals } from '../engine.ts';

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export interface ChatMsg {
  t: number;
  u: string;
  x: string;
}

export const KINDS = ['komik', 'heyecanli', 'aksiyon', 'duygusal'] as const;
export type Kind = (typeof KINDS)[number];
export const KIND_FOLDERS: Record<Kind, string> = { komik: 'Komik', heyecanli: 'Heyecanlı', aksiyon: 'Aksiyon', duygusal: 'Duygusal' };

/** Sahnenin en kısa ve (bir konunun bile aşmaması gereken) en uzun süresi. */
export const SCENE_MIN_SEC = 8;
export const SCENE_MAX_SEC = 10 * 60;

/* ── Saat biçimleri ──────────────────────────────────────────────────── */

/** 3723 → "1:02:03", 63 → "1:03". */
export function clock(sec: number) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/** "1:02:03" | "62:03" | "3723" | 3723 → saniye; anlaşılmazsa null. */
export function parseClock(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  const text = String(v ?? '').trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const parts = text.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

/* ── Kick altyazısı (IVS otomatik altyazı, HLS içinde WebVTT) ─────────── */

/** Altyazı playlist'indeki parçalar ve yayın içindeki başlangıçları. */
export function parseSubtitlePlaylist(text: string, baseUrl: string) {
  const lines = String(text || '').split('\n').map((l) => l.trim());
  const out: { url: string; start: number; dur: number }[] = [];
  let t = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXTINF:')) continue;
    const dur = Number.parseFloat(lines[i].slice(8)) || 0;
    const rel = lines[i + 1];
    if (rel && !rel.startsWith('#')) out.push({ url: new URL(rel, baseUrl).toString(), start: t, dur });
    t += dur;
  }
  return out;
}

const VTT_TIME = /^((?:\d+:)?\d{1,2}:\d{2}(?:\.\d+)?)\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}(?:\.\d+)?)/;

/** WebVTT parçasındaki ipuçları. Kick'te zamanlar doğrudan yayın saniyesidir. */
export function parseVtt(text: string): Cue[] {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const cues: Cue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = VTT_TIME.exec(lines[i].trim());
    if (!m) continue;
    const body: string[] = [];
    while (i + 1 < lines.length && lines[i + 1].trim()) body.push(lines[++i].trim());
    const text = body
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/^-\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const start = parseClock(m[1]);
    const end = parseClock(m[2]);
    if (text && start !== null && end !== null && end >= start) cues.push({ start, end, text });
  }
  return cues;
}

/**
 * Canlı altyazı satırı yazıldıkça büyür ("abi" → "abi bak" → "abi bak şuna"):
 * birbirinin devamı olan ardışık ipuçları tek satıra indirilir, aynı satırın
 * parça sınırında tekrarı atılır.
 */
export function mergeRollingCues(input: Cue[]): Cue[] {
  const cues = [...input].sort((a, b) => a.start - b.start);
  const out: Cue[] = [];
  for (const c of cues) {
    const last = out[out.length - 1];
    if (last && c.start - last.end < 3) {
      const a = last.text.toLowerCase();
      const b = c.text.toLowerCase();
      if (b === a || a.startsWith(b)) {
        last.end = Math.max(last.end, c.end);
        continue;
      }
      if (b.startsWith(a)) {
        last.text = c.text;
        last.end = Math.max(last.end, c.end);
        continue;
      }
    }
    out.push({ ...c });
  }
  return out;
}

/** Yayının yüzde kaçında (30 sn'lik dilimler) konuşma metni var. */
export function transcriptCoverage(cues: Cue[], durationSec: number) {
  const n = Math.max(1, Math.ceil(durationSec / 30));
  const hit = new Set<number>();
  for (const c of cues) {
    for (let k = Math.floor(c.start / 30); k <= Math.floor(c.end / 30) && k < n; k++) hit.add(k);
  }
  return hit.size / n;
}

/** Aralıkla kesişen ipuçları. */
export function cuesIn(cues: Cue[], from: number, to: number) {
  return cues.filter((c) => c.end > from && c.start < to);
}

/* ── Sohbet zaman çizelgesi (10 sn) ──────────────────────────────────── */

export interface ChatBucket {
  t: number;
  count: number;
  base: number;
  multiple: number;
  users: number;
  laugh: number;
  hype: number;
  sad: number;
  top: string[];
  samples: string[];
}

export const TIMELINE_SEC = 10;

/**
 * Mesajları 10 sn'lik kovalara böler; her kovanın kanalın o saatteki olağan
 * hızına (±5 dk medyan) göre katı, tekil kişi, tepki türü ve örnek mesajlar.
 */
export function chatTimeline(messages: ChatMsg[], durationSec: number): ChatBucket[] {
  if (!messages.length) return [];
  const five = MomentSignals.chatBuckets(messages, durationSec) as {
    t: number;
    count: number;
    users: Set<string>;
    laugh: number;
    hype: number;
    sad: number;
    messages: ChatMsg[];
  }[];
  const buckets: { t: number; count: number; users: Set<string>; laugh: number; hype: number; sad: number; messages: ChatMsg[] }[] = [];
  for (let i = 0; i < five.length; i += 2) {
    const a = five[i];
    const b = five[i + 1];
    buckets.push({
      t: a.t,
      count: a.count + (b?.count ?? 0),
      users: new Set([...a.users, ...(b?.users ?? [])]),
      laugh: a.laugh + (b?.laugh ?? 0),
      hype: a.hype + (b?.hype ?? 0),
      sad: a.sad + (b?.sad ?? 0),
      messages: [...a.messages, ...(b?.messages ?? [])],
    });
  }
  const base = MomentSignals.rollingMedian(
    buckets.map((b) => b.count),
    30,
  ) as number[];
  return buckets.map((b, i) => {
    const emotes = new Map<string, number>();
    const samples: string[] = [];
    for (const m of b.messages) {
      for (const e of MomentSignals.emoteNames(m.x) as string[]) emotes.set(e, (emotes.get(e) || 0) + 1);
      const text = String(MomentSignals.plainText(m.x) || '').slice(0, 70);
      if (text && !text.startsWith('!') && samples.length < 6 && !samples.includes(text)) samples.push(text);
    }
    return {
      t: b.t,
      count: b.count,
      base: Math.round(base[i] * 10) / 10,
      multiple: Math.round(((b.count + 1) / (base[i] + 1)) * 10) / 10,
      users: b.users.size,
      laugh: b.laugh,
      hype: b.hype,
      sad: b.sad,
      top: [...emotes.entries()]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 4)
        .map(([e, c]) => `${e}×${c}`),
      samples,
    };
  });
}

/** Sahnenin sohbet tepkisi: aralık + tepki gecikmesi (15 sn) boyunca. */
export function reactionOf(timeline: ChatBucket[], start: number, end: number) {
  const inRange = timeline.filter((b) => b.t + TIMELINE_SEC > start && b.t < end + 15);
  if (!inRange.length) return null;
  const peak = inRange.reduce((a, b) => (b.multiple > a.multiple ? b : a));
  const emotes = new Map<string, number>();
  for (const b of inRange) {
    for (const s of b.top) {
      const [name, n] = s.split('×');
      emotes.set(name, (emotes.get(name) || 0) + (Number(n) || 0));
    }
  }
  return {
    messages: inRange.reduce((n, b) => n + b.count, 0),
    peakMultiple: peak.multiple,
    peakAt: peak.t,
    laugh: inRange.reduce((n, b) => n + b.laugh, 0),
    hype: inRange.reduce((n, b) => n + b.hype, 0),
    sad: inRange.reduce((n, b) => n + b.sad, 0),
    top: [...emotes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([e, c]) => `${e}×${c}`),
  };
}
export type Reaction = NonNullable<ReturnType<typeof reactionOf>>;

/* ── LLM bağlamı ─────────────────────────────────────────────────────── */

/**
 * [from, to) aralığının zamana dizili dökümü: konuşma satırları, olağanın
 * üstündeki sohbet kovaları ve ses yükselmeleri. Uzun konuşma satırları kısaltılır.
 */
export function contextText(from: number, to: number, cues: Cue[], timeline: ChatBucket[], levels: number[] = []) {
  const rows: { t: number; line: string }[] = [];
  for (const c of cuesIn(cues, from, to)) rows.push({ t: c.start, line: `[${clock(c.start)}] konuşma: ${c.text.slice(0, 220)}` });
  for (const b of timeline) {
    if (b.t + TIMELINE_SEC <= from || b.t >= to) continue;
    const loud = b.multiple >= 1.6 && b.count >= 4;
    if (!loud && b.laugh < 3 && b.hype < 4) continue;
    const parts = [`sohbet ${b.multiple}x (${b.count} mesaj, ${b.users} kişi)`];
    if (b.laugh) parts.push(`kahkaha ${b.laugh}`);
    if (b.hype) parts.push(`heyecan ${b.hype}`);
    if (b.sad) parts.push(`hüzün ${b.sad}`);
    if (b.top.length) parts.push(b.top.join(' '));
    if (b.samples.length) parts.push(b.samples.slice(0, 4).map((s) => `"${s}"`).join(' | '));
    rows.push({ t: b.t + 0.5, line: `[${clock(b.t)}] ${parts.join(' · ')}` });
  }
  // Ses: 10 sn'lik kovada çevresinden belirgin yüksekse bir satır.
  if (levels.length) {
    for (let s = Math.max(0, Math.floor(from / 10) * 10); s < Math.min(to, levels.length); s += 10) {
      const slice = levels.slice(s, s + 10);
      const around = levels.slice(Math.max(0, s - 120), s + 130).filter((v) => v > -85).sort((a, b) => a - b);
      if (!slice.length || around.length < 20) continue;
      const base = around[Math.floor(around.length / 2)];
      const top = Math.max(...slice);
      if (top - base >= 9) rows.push({ t: s + 0.7, line: `[${clock(s)}] ses: çevresinden +${Math.round(top - base)} dB (bağırma/kahkaha/patlama olabilir)` });
    }
  }
  rows.sort((a, b) => a.t - b.t);
  return rows.map((r) => r.line).join('\n');
}

/* ── Bölgeler: yakın adaylar tek LLM çağrısında ──────────────────────── */

export interface Candidate {
  t: number;
  start: number;
  end: number;
  score: number;
  sources?: string[];
  chat?: { laugh?: number; hype?: number; sad?: number; multiple?: number; users?: number; top?: string[] } | null;
  audio?: { deltaDb: number } | null;
}

export interface Region {
  from: number;
  to: number;
  candidates: Candidate[];
}

/**
 * Her adayın çevresi (önce `before`, sonra `after` sn) bir bağlam penceresidir;
 * çakışan pencereler `maxSpan`'ı aşmadan tek bölgede birleşir.
 */
export function regionsFor(candidates: Candidate[], durationSec: number, { before = 180, after = 75, maxSpan = 900 } = {}): Region[] {
  const sorted = [...candidates].sort((a, b) => a.t - b.t);
  const out: Region[] = [];
  for (const c of sorted) {
    const from = Math.max(0, c.t - before);
    const to = Math.min(durationSec || Number.POSITIVE_INFINITY, c.t + after);
    const last = out[out.length - 1];
    if (last && from <= last.to && to - last.from <= maxSpan) {
      last.to = Math.max(last.to, to);
      last.candidates.push(c);
    } else {
      out.push({ from, to, candidates: [c] });
    }
  }
  return out;
}

/**
 * Bölgelerin birleşimi (örtüşenler tek aralık), en fazla `chunk` sn'lik
 * parçalara bölünmüş: her saniye bir kez yazıya dökülsün diye.
 */
export function coverSpans(regions: { from: number; to: number }[], chunk = 600) {
  const sorted = [...regions].sort((a, b) => a.from - b.from);
  const merged: { from: number; to: number }[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else merged.push({ from: r.from, to: r.to });
  }
  const out: { from: number; to: number }[] = [];
  for (const m of merged) {
    for (let t = m.from; t < m.to; t += chunk) out.push({ from: Math.round(t), to: Math.round(Math.min(m.to, t + chunk)) });
  }
  return out;
}

/** Yayın süresine ve istenen sahne sayısına göre en fazla aday sayısı (saatte ~15). */
export function candidateLimit(durationSec: number, maxScenes: number) {
  const byHour = Math.ceil((durationSec / 3600) * 15) + 5;
  return Math.max(10, Math.min(60, maxScenes * 3, byHour));
}

/* ── Sahneler ────────────────────────────────────────────────────────── */

export interface Scene {
  start: number;
  end: number;
  kind: Kind;
  /** 0–10: LLM'in mizah/önem puanı ya da sinyalden türetilen puan. */
  score: number;
  title: string;
  reason: string;
  /** Sıralamada kullanılan son puan (sohbet tepkisiyle birlikte). */
  rank?: number;
  reaction?: Reaction | null;
}

export function normKind(k: unknown): Kind {
  const v = String(k ?? '').toLowerCase().replace('ı', 'i');
  if (v.startsWith('kom') || v.startsWith('mizah')) return 'komik';
  if (v.startsWith('hey')) return 'heyecanli';
  if (v.startsWith('aks')) return 'aksiyon';
  if (v.startsWith('duy')) return 'duygusal';
  return 'komik';
}

/** LLM'in döndürdüğü sahneleri doğrular, bölgeye ve yayına kırpar. */
export function sanitizeScenes(raw: unknown, region: Region, durationSec: number): Scene[] {
  const list: any[] = Array.isArray((raw as any)?.scenes) ? (raw as any).scenes : Array.isArray(raw) ? (raw as any[]) : [];
  const out: Scene[] = [];
  const lo = Math.max(0, region.from - 60);
  const hi = Math.min(durationSec || Number.POSITIVE_INFINITY, region.to + 60);
  for (const s of list) {
    let start = parseClock(s?.start);
    let end = parseClock(s?.end);
    if (start === null || end === null) continue;
    start = Math.max(lo, start);
    end = Math.min(hi, end);
    if (end - start < SCENE_MIN_SEC) continue;
    if (end - start > SCENE_MAX_SEC) end = start + SCENE_MAX_SEC;
    const score = Math.max(0, Math.min(10, Number(s?.score) || 0));
    out.push({
      start: Math.round(start),
      end: Math.round(end),
      kind: normKind(s?.kind),
      score,
      title: String(s?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      reason: String(s?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    });
  }
  return out;
}

/**
 * LLM olmadan sahne sınırı: sohbet tepkisi olaydan ~10 sn sonra gelir; olay
 * anından geriye, konuşma kesintisiz sürdükçe (araya 4 sn'den uzun sessizlik
 * girmeden, en fazla 90 sn) gidilir; sohbet olağana dönünce sahne biter.
 */
export function heuristicBounds(c: Candidate, cues: Cue[], timeline: ChatBucket[], durationSec: number) {
  const event = Math.max(0, c.t - 10);
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  let start = Math.max(0, event - 25);
  let idx = -1;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].start <= event) idx = i;
    else break;
  }
  if (idx >= 0 && event - sorted[idx].end < 6) {
    let i = idx;
    while (i > 0 && sorted[i].start - sorted[i - 1].end < 4 && event - sorted[i - 1].start <= 90) i--;
    start = Math.max(0, Math.min(sorted[i].start - 1, event - 8));
  }
  let end = c.t + 8;
  const after = timeline.filter((b) => b.t >= c.t);
  for (const b of after) {
    end = b.t + TIMELINE_SEC;
    if (b.multiple < 1.3 || b.t - c.t >= 40) break;
  }
  end = Math.min(durationSec || end, Math.max(end, c.t + 8));
  if (end - start < 15) start = Math.max(0, end - 15);
  return { start: Math.round(start), end: Math.round(end) };
}

/**
 * Sinyal puanından 0–7 aralığına kaba eşleme (LLM yokken ya da bir bölge
 * değerlendirilemediğinde). LLM'in "kesin kullan" dediği sahnelerin (8+)
 * önüne geçmesin diye tavanı 7'dir.
 */
export function signalScore(c: Candidate) {
  return Math.max(1, Math.min(7, Math.round(c.score * 2)));
}

/** Son sıralama puanı: LLM/sinyal puanı + sohbet patlamasının gücü + kahkaha payı. */
export function rankScore(s: Scene) {
  const r = s.reaction;
  let bonus = 0;
  if (r) {
    bonus += Math.min(3, Math.log2(Math.max(1, r.peakMultiple)));
    bonus += Math.min(1.5, r.laugh / Math.max(10, r.messages) * 3);
  }
  if (s.kind === 'komik') bonus += 0.5;
  return Math.round((s.score + bonus) * 100) / 100;
}

/**
 * Çakışan sahneleri birleştirir: puanı yüksek olan kalır; daha zayıf olan
 * onun içinde kalıyorsa ya da kısa olanın yarısından fazlası örtüşüyorsa atılır.
 */
export function mergeScenes(scenes: Scene[]): Scene[] {
  const sorted = [...scenes].sort((a, b) => (b.rank ?? b.score) - (a.rank ?? a.score));
  const kept: Scene[] = [];
  for (const s of sorted) {
    const clash = kept.some((k) => {
      const overlap = Math.min(k.end, s.end) - Math.max(k.start, s.start);
      if (overlap <= 0) return false;
      return overlap >= 0.5 * Math.min(k.end - k.start, s.end - s.start);
    });
    if (!clash) kept.push(s);
  }
  return kept;
}

/* ── Dosya çıktıları ─────────────────────────────────────────────────── */

export function safeName(title: string, max = 70) {
  return (
    String(title || '')
      .replace(/[\\/:*?"<>|\n\r\t]+/g, ' ')
      .replace(/^\.+/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
      .trim() || 'Sahne'
  );
}

/** Dosya adında saat: 3723 → "1.02.03". */
export function fileClock(sec: number) {
  return clock(sec).replace(/:/g, '.');
}

function srtTime(sec: number) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const r = ms % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

/** Klibe göre (offset çıkarılmış) SRT. */
export function toSrt(cues: Cue[], offset = 0, length = Number.POSITIVE_INFINITY) {
  const rows = cues
    .map((c) => ({ start: Math.max(0, c.start - offset), end: Math.min(length, c.end - offset), text: c.text.trim() }))
    .filter((c) => c.text && c.end > c.start && c.start < length);
  return rows.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
}

/** Klibin sohbet dökümü: "[0:12] kullanıcı: mesaj" (klip başından). */
export function chatLog(messages: ChatMsg[], from: number, to: number) {
  return messages
    .filter((m) => m.t >= from && m.t < to)
    .map((m) => `[${clock(m.t - from)}] ${m.u}: ${String(MomentSignals.plainText(m.x) || '').trim()}`)
    .join('\n');
}
