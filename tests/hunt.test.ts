import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KickVodFetcher } from '../server/engine.ts';
import {
  candidateLimit,
  chatLog,
  chatTimeline,
  contextText,
  coverSpans,
  heuristicBounds,
  mergeRollingCues,
  mergeScenes,
  parseClock,
  parseSubtitlePlaylist,
  parseVtt,
  rankScore,
  reactionOf,
  regionsFor,
  safeName,
  sanitizeScenes,
  toSrt,
  transcriptCoverage,
  type Scene,
} from '../server/services/huntSignals.ts';

test('saat ayrıştırma: S:DD:SS, DD:SS, saniye', () => {
  assert.equal(parseClock('1:02:03'), 3723);
  assert.equal(parseClock('62:03'), 3723);
  assert.equal(parseClock('3723'), 3723);
  assert.equal(parseClock(90.5), 90.5);
  assert.equal(parseClock('04:21:21.400'), 15681.4);
  assert.equal(parseClock('abc'), null);
  assert.equal(parseClock(''), null);
  assert.equal(parseClock('1:2:3:4'), null);
});

test('Kick altyazı playlist: parça başlangıçları EXTINF toplamından', () => {
  const m3u8 = ['#EXTM3U', '#EXT-X-TARGETDURATION:13', '#EXTINF:10.000,', '0.vtt', '#EXTINF:6.817,', '1.vtt', '#EXTINF:10.000,', '2.vtt'].join('\n');
  const parts = parseSubtitlePlaylist(m3u8, 'https://stream.kick.com/x/subtitles/tr/playlist.m3u8');
  assert.deepEqual(
    parts.map((p) => [p.url.split('/').pop(), p.start]),
    [
      ['0.vtt', 0],
      ['1.vtt', 10],
      ['2.vtt', 16.817],
    ],
  );
  assert.ok(parts[0].url.startsWith('https://stream.kick.com/x/subtitles/tr/'));
});

test('WebVTT ipuçları ve büyüyen canlı altyazının birleştirilmesi', () => {
  const vtt = `WEBVTT
X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:5582970

04:21:21.400 --> 04:21:23.400
abi şimdi bu adamı

04:21:23.400 --> 04:21:25.400
abi şimdi bu adamı ezersem

04:21:25.400 --> 04:21:27.345
abi şimdi bu adamı ezersem polis gelir mi


04:21:37.250 --> 04:21:39.250
- Ne?
`;
  const cues = parseVtt(vtt);
  assert.equal(cues.length, 4);
  assert.equal(cues[0].start, 15681.4);
  assert.equal(cues[3].text, 'Ne?');
  const merged = mergeRollingCues([...cues, cues[2]]); // parça sınırında tekrar da gelir
  assert.equal(merged.length, 2);
  assert.equal(merged[0].text, 'abi şimdi bu adamı ezersem polis gelir mi');
  assert.equal(merged[0].start, 15681.4);
  assert.ok(Math.abs(merged[0].end - 15687.345) < 1e-6);
});

test('transkript kapsaması 30 sn dilimlerle', () => {
  const cues = [
    { start: 5, end: 20, text: 'a' },
    { start: 65, end: 70, text: 'b' },
  ];
  assert.equal(transcriptCoverage(cues, 120), 0.5);
  assert.equal(transcriptCoverage([], 120), 0);
});

/** Olağan sohbet (her 3 sn'de bir) + `at` anında kahkaha seli. */
function chatWithBurst(duration: number, at: number) {
  const out: { t: number; u: string; x: string }[] = [];
  for (let t = 0; t < duration; t += 3) out.push({ t, u: `u${t % 7}`, x: 'selam' });
  for (let i = 0; i < 60; i++) out.push({ t: at + (i % 15), u: `k${i}`, x: i % 2 ? 'KEKW KEKW' : 'ahahahaha' });
  return out.sort((a, b) => a.t - b.t);
}

test('sohbet zaman çizelgesi patlamayı olağanın katı olarak gösterir', () => {
  const tl = chatTimeline(chatWithBurst(1200, 600), 1200);
  const peak = tl.reduce((a, b) => (b.multiple > a.multiple ? b : a));
  assert.ok(peak.t >= 600 && peak.t <= 615, `tepe ${peak.t}`);
  assert.ok(peak.multiple >= 5, `kat ${peak.multiple}`);
  assert.ok(peak.laugh >= 20);
  const r = reactionOf(tl, 580, 605);
  assert.ok(r && r.peakMultiple >= 5 && r.laugh >= 20);
  assert.equal(reactionOf([], 0, 10), null);
});

test('bağlam dökümü konuşma ve sohbet satırlarını zamana dizer', () => {
  const tl = chatTimeline(chatWithBurst(1200, 600), 1200);
  const cues = [
    { start: 590, end: 596, text: 'abi bak şuna' },
    { start: 700, end: 702, text: 'aralık dışı' },
  ];
  const doc = contextText(560, 640, cues, tl);
  const lines = doc.split('\n');
  assert.ok(lines[0].includes('konuşma: abi bak şuna'));
  assert.ok(lines.some((l) => /sohbet \d+(\.\d)?x/.test(l) && l.includes('kahkaha')));
  assert.ok(!doc.includes('aralık dışı'));
});

test('bölgeler: yakın adaylar birleşir, uzun bölge bölünür; birleşim tek sefer', () => {
  const cands = [600, 700, 2000, 2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800].map((t) => ({ t, start: t - 30, end: t + 10, score: 2 }));
  const regions = regionsFor(cands, 4000, { before: 180, after: 75, maxSpan: 900 });
  assert.equal(regions[0].candidates.length, 2);
  assert.equal(regions[0].from, 420);
  assert.ok(regions.every((r) => r.to - r.from <= 900));
  const spans = coverSpans(regions, 600);
  const covered = spans.reduce((n, s) => n + (s.to - s.from), 0);
  const union = (775 - 420) + (2875 - 1820);
  assert.equal(covered, union);
  assert.ok(spans.every((s) => s.to - s.from <= 600));
  for (let i = 1; i < spans.length; i++) assert.ok(spans[i].from >= spans[i - 1].to);
});

test('aday sınırı yayın süresi ve sahne sayısıyla ölçeklenir', () => {
  assert.equal(candidateLimit(3600, 15), 20);
  assert.equal(candidateLimit(9 * 3600, 15), 45);
  assert.equal(candidateLimit(9 * 3600, 40), 60);
  assert.equal(candidateLimit(600, 10), 10);
});

test('LLM sahneleri doğrulanır ve bölgeye kırpılır', () => {
  const region = { from: 600, to: 900, candidates: [] };
  const raw = {
    scenes: [
      { start: '10:30', end: '11:45', kind: 'Komik', score: 8, title: '  Polis   geldi ', reason: 'Ezince polis geliyor.' },
      { start: '9:00', end: '9:03', kind: 'komik', score: 9 }, // çok kısa
      { start: 'x', end: '11:00', kind: 'komik', score: 9 }, // bozuk saat
      { start: '0:10', end: '20:00', kind: 'heyecanlı', score: 12 }, // kırpılır, puan 10
      { start: '14:00', end: '35:00', kind: 'aksiyon', score: 6 }, // 10 dk sınırı
    ],
  };
  const out = sanitizeScenes(raw, region, 3600);
  assert.equal(out.length, 3);
  assert.deepEqual([out[0].start, out[0].end, out[0].kind, out[0].title], [630, 705, 'komik', 'Polis geldi']);
  assert.deepEqual([out[1].start, out[1].end, out[1].kind, out[1].score], [540, 960, 'heyecanli', 10]);
  assert.deepEqual([out[2].start, out[2].end], [840, 960]); // bölge sınırı + 60 sn
  const long = sanitizeScenes({ scenes: [{ start: '10:00', end: '40:00', kind: 'komik', score: 7 }] }, { from: 0, to: 3000, candidates: [] }, 3600);
  assert.equal(long[0].end - long[0].start, 600); // tek sahne en fazla 10 dk
  assert.deepEqual(sanitizeScenes(null, region, 3600), []);
});

test('LLM yokken sınır: olaydan geriye kesintisiz konuşma, sohbet sönünce son', () => {
  const tl = chatTimeline(chatWithBurst(1200, 600), 1200);
  const cues = [
    { start: 540, end: 548, text: 'başka konu' },
    { start: 560, end: 566, text: 'abi bak' },
    { start: 567, end: 575, text: 'şimdi bunu ezersem' },
    { start: 577, end: 590, text: 'polis gelir mi' },
    { start: 591, end: 596, text: 'aaa geldi' },
  ];
  const b = heuristicBounds({ t: 605, start: 575, end: 620, score: 3 }, cues, tl, 1200);
  assert.equal(b.start, 559);
  assert.ok(b.end > 605 && b.end <= 650, `son ${b.end}`);
});

test('çakışan sahnelerden güçlü olan kalır', () => {
  const s = (start: number, end: number, score: number): Scene => ({ start, end, kind: 'komik', score, title: '', reason: '' });
  const kept = mergeScenes([s(100, 160, 6), s(110, 150, 9), s(300, 340, 5), s(158, 220, 7)]);
  assert.deepEqual(
    kept.map((k) => k.score),
    [9, 7, 5],
  );
});

test('sıralama puanı sohbet tepkisini ve komediyi ödüllendirir', () => {
  const base: Scene = { start: 0, end: 30, kind: 'heyecanli', score: 7, title: '', reason: '' };
  const quiet = rankScore(base);
  const loud = rankScore({ ...base, reaction: { messages: 100, peakMultiple: 8, peakAt: 10, laugh: 40, hype: 0, sad: 0, top: [] } });
  const funny = rankScore({ ...base, kind: 'komik' });
  assert.equal(quiet, 7);
  assert.ok(loud > quiet + 3);
  assert.equal(funny, 7.5);
});

test('SRT ve sohbet dökümü klip başına göre', () => {
  const srt = toSrt(
    [
      { start: 100, end: 102.5, text: 'merhaba' },
      { start: 103, end: 200, text: 'uzun' },
      { start: 50, end: 60, text: 'önce' },
    ],
    100,
    10,
  );
  assert.equal(srt, '1\n00:00:00,000 --> 00:00:02,500\nmerhaba\n\n2\n00:00:03,000 --> 00:00:10,000\nuzun\n');
  const log = chatLog(
    [
      { t: 99, u: 'a', x: 'önce' },
      { t: 105, u: 'b', x: 'ahah [emote:1:KEKW]' },
      { t: 130, u: 'c', x: 'sonra' },
    ],
    100,
    120,
  );
  assert.equal(log, '[0:05] b: ahah KEKW');
});

test('dosya adı güvenli', () => {
  assert.equal(safeName('a/b:c*?"<>|  d'), 'a b c d');
  assert.equal(safeName('...gizli'), 'gizli');
  assert.equal(safeName(''), 'Sahne');
});

test('master playlist: varyantlar ve altyazı izleri, en iyi varyant', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="Turkish",AUTOSELECT=YES,DEFAULT=NO,FORCED=NO,URI="subtitles/tr/playlist.m3u8",LANGUAGE="tr"
#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="1080p60",NAME="1080p60",AUTOSELECT=YES,DEFAULT=YES
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=6396549,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x1080,VIDEO="1080p60",FRAME-RATE=60.000,SUBTITLES="subtitles"
1080p60/playlist.m3u8
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=230000,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=284x160,VIDEO="160p30",FRAME-RATE=30.000,SUBTITLES="subtitles"
160p30/playlist.m3u8`;
  const info = KickVodFetcher.parseMaster(master, 'https://stream.kick.com/a/media/hls/master.m3u8');
  assert.deepEqual(info.subtitles, [{ language: 'tr', name: 'Turkish', url: 'https://stream.kick.com/a/media/hls/subtitles/tr/playlist.m3u8' }]);
  assert.deepEqual(
    info.variants.map((v: { group: string; height: number; bandwidth: number }) => [v.group, v.height, v.bandwidth]),
    [
      ['1080p60', 1080, 6396549],
      ['160p30', 160, 230000],
    ],
  );
  const segs = KickVodFetcher.parseMediaPlaylist('#EXTM3U\n#EXTINF:10.000,\n0.ts\n#EXTINF:4.5,\n1.ts\n', 'https://stream.kick.com/a/160p30/playlist.m3u8');
  assert.deepEqual(
    segs.map((s: { url: string; start: number }) => [s.url, s.start]),
    [
      ['https://stream.kick.com/a/160p30/0.ts', 0],
      ['https://stream.kick.com/a/160p30/1.ts', 10],
    ],
  );
  const args = KickVodFetcher.buildDownloadArgs('https://stream.kick.com/a.m3u8', '/tmp/a.m4a', { audioOnly: true });
  assert.ok(args.includes('-vn') && args.join(' ').includes('-map 0:a:0'));
});
