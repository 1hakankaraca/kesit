/**
 * KickVodFetcher — kanalın geçmiş yayınlarını (VOD) listeler ve indirir.
 *
 * Kick'in resmi bir VOD API'si yok; `kick.com/api/v2/channels/{slug}/videos`
 * ters mühendislikle bulunmuş, her öğede doğrudan (auth gerektirmeyen)
 * master.m3u8 linkini (`source`) veriyor. Endpoint yalnızca kanalın en
 * son ~18 yayınını döndürüyor, sayfalama (cursor/offset/page) çalışmıyor —
 * bu Kick'in kendi VOD saklama sınırı, istemci tarafında çözülemez.
 *
 * DİKKAT: KickClipFetcher.js'teki Cloudflare uyarısı burada da geçerli —
 * aynı minimal header seti kullanılır, ekleme yapılmaz.
 */
const axios = require('axios');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { BROWSER_HEADERS, SLUG_PATTERN } = require('./KickClipFetcher');

// master.m3u8'deki GROUP-ID değerleri (Kick'in AWS IVS kaynaklı HLS'i sabit
// olarak bu adları kullanıyor). 'source' = master.m3u8'in kendisi — ffmpeg
// AUTOSELECT/DEFAULT işaretli varyantı (genelde en yüksek kalite) seçer.
const QUALITY_GROUP_IDS = { '1080p': '1080p60', '720p': '720p60', '480p': '480p30', '360p': '360p30', '160p': '160p30' };

// GROUP-ID adları yayıncının kodlayıcısına göre değişebiliyor (ör. 1080p30).
// Bu yüzden GROUP-ID tutmazsa çözünürlük yüksekliğinden eşleştirilir.
const QUALITY_HEIGHTS = { '1080p': 1080, '720p': 720, '480p': 480, '360p': 360, '160p': 160 };

const GECERLI_KALITELER = ['source', '1080p', '720p', '480p', '360p'];

// Bu süreye kadar olan aralıklar koşut parça indirmesiyle alınır (duraklatma
// yalnız ffmpeg yolunda çalışır; uzun aralıklar ve tam yayın onunla iner).
const FAST_RANGE_MAX_SEC = 30 * 60;

class KickVodFetcher {
    /** yeni API video kimliği → recording_url (bitmiş yayınlar; adres değişmez) */
    static _kaynakOnbellek = new Map();
    /** yeni API video kimliği → 403 alınan zaman (abonelere özel kayıt) */
    static _erisimYok = new Map();

    /**
     * Kanalın yayın kayıtlarını listele (en yeniden eskiye, en fazla ~18 kayıt).
     *
     * SÜREN yayının da bir kaydı vardır (`is_live: true`) ve `source` linki
     * yayın başından O ANA kadarki bölümü EVENT tipi playlist olarak verir —
     * yani yayın akarken geçmişi indirilebilir. Varsayılan olarak listelenmez
     * (Yayın Tarama yalnız bitmiş yayınları gösterir); canlı kayıt akışı
     * `includeLive: true` ile ister.
     *
     * @param {string} channelSlug
     * @param {{includeLive?: boolean, pick?: (raw) => boolean, sources?: boolean}} opts
     * @returns {Array<{id, title, startedAt, durationSec, viewCount, thumbnailUrl, sourceUrl, isLive}>}
     */
    async listVideos(channelSlug, { includeLive = false, pick = null, sources = true } = {}) {
        const slug = String(channelSlug || '').trim().toLowerCase();
        if (!SLUG_PATTERN.test(slug)) {
            throw new Error('Geçersiz kanal adı');
        }

        let res;
        try {
            res = await axios.get(`https://kick.com/api/v2/channels/${slug}/videos`, {
                headers: BROWSER_HEADERS,
                timeout: 15000,
            });
        } catch (err) {
            if (err.response?.status === 404) {
                throw new Error(`"${slug}" kanalı bulunamadı`);
            }
            throw err;
        }

        // `pick`: tek yayın arayan çağrılar (indirme, canlı kayıt) yalnız onun
        // bağlantısını çözsün — hepsini çözmek Kick'ten 429 alıyor.
        const videos = (Array.isArray(res.data) ? res.data : [])
            .filter(v => (includeLive || !v.is_live) && (!pick || pick(v)));
        // `sources: false`: yalnız künye (başlangıç saati vb.) isteyenler için
        // bağlantı çözülmez ve kaynaksız kayıtlar da listede kalır.
        if (sources) await this._fillMissingSources(videos);
        return videos
            .filter(v => !sources || v.source)
            .map(v => ({
                id: v.id,
                title: v.session_title || '',
                startedAt: v.start_time || null,
                // Süren yayında `duration` 0 gelir (yayın bitmediği için) —
                // o ana kadarki uzunluk başlangıç saatinden hesaplanır ki
                // indirme ilerleme yüzdesi çalışsın.
                durationSec: v.is_live
                    ? KickVodFetcher._elapsedSec(v.start_time)
                    : Math.round((v.duration || 0) / 1000),
                viewCount: v.views || 0,
                thumbnailUrl: v.thumbnail?.src || '',
                sourceUrl: v.source || null,
                isLive: v.is_live === true,
            }));
    }

    /**
     * Kick (2026-12) v2 listesinde `source` alanını boş göndermeye başladı.
     * m3u8 artık yalnız yeni API'nin TEKİL video yanıtında (`recording_url`)
     * var: web.kick.com/api/v1/channels/{channelId}/videos[/{videoId}].
     * Yeni API'nin video kimlikleri (UUIDv7) v2'dekilerle aynı değil; kayıtlı
     * işler v2 kimliğini tuttuğu için o kimlik korunur, eşleştirme yayın
     * başlangıç saatinden yapılır. Bağlantı sabit olduğundan önbelleğe alınır.
     * Eşleşmeyen (yeni API'de görünmeyen — gizli/silinmiş) kayıt listeden düşer.
     */
    async _fillMissingSources(videos) {
        const eksik = videos.filter(v => !v.source);
        if (!eksik.length) return;
        const channelId = eksik.find(v => v.channel_id)?.channel_id;
        if (!channelId) return;

        let yeni = [];
        try {
            const r = await axios.get(`https://web.kick.com/api/v1/channels/${channelId}/videos`, {
                headers: BROWSER_HEADERS, timeout: 15000,
            });
            yeni = Array.isArray(r.data?.data) ? r.data.data : [];
        } catch (err) {
            console.warn(`[KickVod] Yeni video listesi alınamadı: ${err.message}`);
            return;
        }
        const zaman = t => Date.parse(String(t || '').replace(' ', 'T').replace(/Z?$/, 'Z'));
        const adaylar = yeni.map(n => ({ id: n.id, live: n.is_live === true, t: zaman(n.start_time), url: n.recording_url || '' }));

        const isler = eksik.map(v => async () => {
            const t = zaman(v.start_time);
            if (!Number.isFinite(t)) return;
            const es = adaylar.find(a => Number.isFinite(a.t) && Math.abs(a.t - t) <= 120000);
            if (!es) return;
            // Süren yayının playlist'i büyüdüğü için onun adresi önbelleğe alınmaz.
            let url = es.url || (!es.live && KickVodFetcher._kaynakOnbellek.get(es.id)) || '';
            const red = KickVodFetcher._erisimYok.get(es.id);
            if (!url && red && Date.now() - red < 10 * 60 * 1000) return;
            if (!url) {
                try {
                    const r = await axios.get(`https://web.kick.com/api/v1/channels/${channelId}/videos/${es.id}`, {
                        headers: BROWSER_HEADERS, timeout: 15000,
                    });
                    url = r.data?.data?.recording_url || '';
                } catch (err) {
                    // 403: abonelere özel kayıt — 10 dk yeniden sorulmaz.
                    if (err.response?.status === 403) { KickVodFetcher._erisimYok.set(es.id, Date.now()); return; }
                    console.warn(`[KickVod] ${es.id} kaynağı alınamadı: ${err.message}`);
                }
            }
            if (!/^https:\/\/stream\.kick\.com\//.test(url)) return;
            if (!es.live) KickVodFetcher._kaynakOnbellek.set(es.id, url);
            v.source = url;
        });
        // Kick'i boğmamak için aynı anda en fazla 3 istek.
        for (let i = 0; i < isler.length; i += 3) {
            await Promise.all(isler.slice(i, i + 3).map(f => f()));
        }
    }

    /**
     * Kanalda SÜREN yayının kaydı (yoksa null). Kick `start_time`'ı UTC verir.
     */
    async getLiveVideo(channelSlug) {
        const videos = await this.listVideos(channelSlug, { includeLive: true, pick: v => v.is_live === true });
        return videos.find(v => v.isLive) || null;
    }

    /** Tek kayıt (v2 kimliğiyle); yalnız onun kaynağı çözülür. */
    async getVideo(channelSlug, videoId) {
        const videos = await this.listVideos(channelSlug, { includeLive: true, pick: v => String(v.id) === String(videoId) });
        return videos.find(v => String(v.id) === String(videoId)) || null;
    }

    /** Master playlist'ten istenen kalitenin varyant adresi (geçmişe dönük kayıt bunu izler). */
    resolveVariantUrl(masterUrl, quality) {
        return this._resolveVariantUrl(masterUrl, quality);
    }

    /** "2026-09-16 18:14:00" (UTC) → şu ana kadar geçen saniye. */
    static _elapsedSec(startTime) {
        if (!startTime) return 0;
        const baslangic = Date.parse(String(startTime).replace(' ', 'T') + 'Z');
        if (!Number.isFinite(baslangic)) return 0;
        return Math.max(0, Math.round((Date.now() - baslangic) / 1000));
    }

    /**
     * master.m3u8'i indirip istenen kalite varyantının (720p/480p/360p)
     * doğrudan playlist URL'sini döndürür. Kick'in CDN'i burada segment
     * başına ~1.5MB/s ile sınırlı ölçüldü — 1080p60 kaynağı saatlerce süren
     * yayınlarda onlarca GB'a çıkıp indirmeyi gerçekçi olmayan sürelere
     * taşıyor; düşük kalite aynı süre için çok daha az veri gerektirir.
     * Varyant bulunamazsa (beklenmeyen playlist yapısı) orijinal master'a
     * sessizce düşülür — indirme yine de çalışsın diye.
     */
    async _resolveVariantUrl(masterUrl, quality) {
        if (quality === 'source') return this._bestVariantUrl(masterUrl);
        const groupId = QUALITY_GROUP_IDS[quality];
        if (!groupId) return masterUrl;

        try {
            const res = await axios.get(masterUrl, { headers: BROWSER_HEADERS, timeout: 15000 });
            const lines = String(res.data).split('\n').map(l => l.trim());
            let cozunurlukEslesmesi = null;

            for (let i = 0; i < lines.length; i++) {
                if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
                const rel = lines[i + 1];
                if (!rel || rel.startsWith('#')) continue;

                if (lines[i].includes(`VIDEO="${groupId}"`)) {
                    return new URL(rel, masterUrl).toString();
                }
                // GROUP-ID adı farklıysa (ör. 1080p30) çözünürlükten yakala
                const m = lines[i].match(/RESOLUTION=\d+x(\d+)/);
                if (m && Number(m[1]) === QUALITY_HEIGHTS[quality]) {
                    cozunurlukEslesmesi = new URL(rel, masterUrl).toString();
                }
            }
            if (cozunurlukEslesmesi) return cozunurlukEslesmesi;
        } catch { /* çözülemezse master'a düş */ }
        return masterUrl;
    }

    /**
     * 'source': master'daki en yüksek bant genişlikli varyant. Master'ın kendisi
     * ffmpeg'e verilirse altyazı izleri (WebVTT) de varsayılan eşlemeye girip
     * mp4'e kopyalanamayabiliyor; tek varyant bunu önler.
     */
    async _bestVariantUrl(masterUrl) {
        try {
            const res = await axios.get(masterUrl, { headers: BROWSER_HEADERS, timeout: 15000 });
            const best = KickVodFetcher.parseMaster(String(res.data), masterUrl).variants
                .sort((a, b) => b.bandwidth - a.bandwidth)[0];
            if (best) return best.url;
        } catch { /* çözülemezse master'a düş */ }
        return masterUrl;
    }

    /** Master playlist'in varyantları ve altyazı izleri (saf fonksiyon). */
    static parseMaster(text, masterUrl) {
        const lines = String(text || '').split('\n').map(l => l.trim());
        const variants = [];
        const subtitles = [];
        const attr = (line, key) => {
            const m = new RegExp(`${key}=(?:"([^"]*)"|([^,]*))`).exec(line);
            return m ? (m[1] ?? m[2]) : null;
        };
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-MEDIA:') && attr(line, 'TYPE') === 'SUBTITLES' && attr(line, 'URI')) {
                subtitles.push({
                    language: String(attr(line, 'LANGUAGE') || '').toLowerCase(),
                    name: attr(line, 'NAME') || '',
                    url: new URL(attr(line, 'URI'), masterUrl).toString(),
                });
            } else if (line.startsWith('#EXT-X-STREAM-INF')) {
                const rel = lines[i + 1];
                if (!rel || rel.startsWith('#')) continue;
                const res = /RESOLUTION=\d+x(\d+)/.exec(line);
                variants.push({
                    url: new URL(rel, masterUrl).toString(),
                    bandwidth: Number(attr(line, 'BANDWIDTH')) || 0,
                    height: res ? Number(res[1]) : 0,
                    group: attr(line, 'VIDEO') || '',
                });
            }
        }
        return { variants, subtitles };
    }

    /** Master playlist'i indirip ayrıştırır (altyazı izlerini bulmak için). */
    async masterInfo(sourceUrl) {
        if (!sourceUrl || !/^https:\/\/stream\.kick\.com\//.test(sourceUrl)) throw new Error('Geçersiz VOD kaynağı');
        const res = await axios.get(sourceUrl, { headers: BROWSER_HEADERS, timeout: 15000 });
        return KickVodFetcher.parseMaster(String(res.data), sourceUrl);
    }

    /**
     * Medya playlist'indeki parçalar ve yayın içindeki başlangıçları (saf fonksiyon).
     * @returns {Array<{url: string, start: number, dur: number}>}
     */
    static parseMediaPlaylist(text, playlistUrl) {
        const lines = String(text || '').split('\n').map(l => l.trim());
        const out = [];
        let t = 0;
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXTINF:')) continue;
            const dur = parseFloat(lines[i].slice(8)) || 0;
            const rel = lines[i + 1];
            if (rel && !rel.startsWith('#')) out.push({ url: new URL(rel, playlistUrl).toString(), start: t, dur });
            t += dur;
        }
        return out;
    }

    /**
     * Bir kalitenin parçalarını KOŞUT indirip sırayla tek bir .ts dosyasına
     * ekler. Kick'in CDN'i tek bağlantıda parça başına ~0.4 sn harcıyor; ffmpeg
     * parçaları sırayla çektiği için 160p bile ancak ~4x gerçek zamanda iniyordu.
     * Koşut çekimde aynı iş ~100x+ hızlanır. Sıra dışı biten parçalar en fazla
     * `ahead` parça kadar bellekte bekler.
     *
     * @param {string} sourceUrl master.m3u8
     * @param {string} outPath .ts çıktı
     * @param {{quality?: string, concurrency?: number, ahead?: number, signal?: AbortSignal,
     *          onProgress?: (percent: number, meta: {bytesDownloaded: number}) => void,
     *          startSec?: number|null, endSec?: number|null}} opts
     *   startSec/endSec verilirse yalnız o aralıkla kesişen parçalar iner; dönüşteki
     *   `offset`, dosyanın başının yayındaki saniyesidir.
     * @returns {Promise<{path: string, offset: number, segments: number}>}
     */
    async downloadSegments(sourceUrl, outPath, {
        quality = '160p', concurrency = 12, ahead = 48, signal, onProgress, startSec = null, endSec = null,
    } = {}) {
        if (!sourceUrl || !/^https:\/\/stream\.kick\.com\//.test(sourceUrl)) throw new Error('Geçersiz VOD kaynağı');
        const variantUrl = await this._resolveVariantUrl(sourceUrl, quality);
        if (variantUrl === sourceUrl) throw new Error(`${quality} kalitesi bulunamadı`);
        const res = await axios.get(variantUrl, { headers: BROWSER_HEADERS, timeout: 20000, signal });
        let segments = KickVodFetcher.parseMediaPlaylist(String(res.data), variantUrl);
        if (Number.isFinite(startSec) || Number.isFinite(endSec)) {
            const a = Number.isFinite(startSec) ? startSec : 0;
            const b = Number.isFinite(endSec) ? endSec : Infinity;
            segments = segments.filter(sg => sg.start + sg.dur > a && sg.start < b);
        }
        if (!segments.length) throw new Error('Yayında indirilecek parça yok');

        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        const tmp = `${outPath}.part`;
        const out = fs.createWriteStream(tmp);
        const done = new Map();
        let next = 0;          // sıradaki indirilecek
        let written = 0;       // diske yazılan parça sayısı
        let bytes = 0;
        let failed = null;
        const waiters = [];
        const wake = () => { while (waiters.length) waiters.shift()(); };
        const write = (buf) => new Promise((resolve, reject) => {
            out.write(buf, err => (err ? reject(err) : resolve()));
        });
        const flush = async () => {
            while (done.has(written)) {
                const buf = done.get(written);
                done.delete(written);
                await write(buf);
                bytes += buf.length;
                written++;
                if (written % 10 === 0 || written === segments.length) {
                    onProgress?.(Math.min(100, Math.round((written / segments.length) * 100)), { bytesDownloaded: bytes });
                }
            }
            wake();
        };
        let flushing = Promise.resolve();
        const fetchOne = async (sg) => {
            let lastErr;
            for (let attempt = 0; attempt < 5; attempt++) {
                if (signal?.aborted) throw new Error('İndirme iptal edildi');
                try {
                    const r = await axios.get(sg.url, { headers: BROWSER_HEADERS, timeout: 30000, responseType: 'arraybuffer', signal });
                    return Buffer.from(r.data);
                } catch (err) {
                    lastErr = err;
                    if (signal?.aborted) throw new Error('İndirme iptal edildi');
                    await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
                }
            }
            throw new Error(`Parça indirilemedi: ${lastErr?.message || 'bilinmeyen hata'}`);
        };
        const worker = async () => {
            while (!failed && next < segments.length) {
                // Sıra dışı tampon dolduysa yazıcının yetişmesini bekle
                while (!failed && next - written > ahead) await new Promise(r => waiters.push(r));
                if (failed || next >= segments.length) return;
                const i = next++;
                try {
                    done.set(i, await fetchOne(segments[i]));
                    flushing = flushing.then(flush);
                    await flushing;
                } catch (err) {
                    failed = failed || err;
                    wake();
                }
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));
            await flushing;
            if (failed) throw failed;
            await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
            fs.renameSync(tmp, outPath);
        } catch (err) {
            out.destroy();
            try { fs.rmSync(tmp, { force: true }); } catch { /* yok */ }
            throw err;
        }
        return { path: outPath, offset: segments[0].start, segments: segments.length };
    }

    /**
     * VOD'u mp4 olarak indir (HLS → stream copy, yeniden kodlama yok — hız
     * ve kalite kaybı olmaması için).
     *
     * Saatlerce sürebilen bir yayında ağ tıkanırsa/CDN bağlantısı donarsa
     * ffmpeg süresiz beklerdi (gerçek bir olayda 2 saat boyunca 0 byte
     * yazılmadan takılı kaldı) — bu yüzden ilerleme (`-progress`) izlenir;
     * belirli bir süre hiç ilerleme olmazsa süreç öldürülüp hata verilir.
     *
     * @param {string} sourceUrl - listVideos'tan gelen master.m3u8 linki
     * @param {string} outputPath
     * @param {object} opts
     *   - durationSec: VOD toplam süresi (yüzde hesaplamak için)
     *   - onProgress: (percent, {bytesDownloaded, speedBps}) => void — periyodik ilerleme bildirimi
     *   - stallTimeoutMs: bu süre boyunca hiç ilerleme olmazsa indirme iptal edilir (varsayılan 5dk)
     *   - quality: 'source'|'720p'|'480p'|'360p' — indirme kalitesi (varsayılan 720p, saatlerce süren
     *     yayınlarda indirme süresini ciddi kısaltır; 'source' orijinal en yüksek kaliteyi indirir)
     *   - signal: AbortSignal — kullanıcı elle iptal ederse indirme süreci anında öldürülür
     *   - onProcess: (proc: ChildProcess) => void — çağıran, süreci duraklatabilsin/devam
     *     ettirebilsin diye (SIGSTOP/SIGCONT) ffmpeg süreç referansını dışarı verir
     *   - isPaused: () => boolean — true dönerse stall-timer o tur sayılmaz (duraklatılmışken
     *     "ilerleme yok" diye otomatik iptal etmesin)
     *   - audioOnly: true ise yalnız ses yazılır (.m4a çıktı beklenir)
     *   - startSec / endSec: yalnız bu aralık indirilir (yayın başından saniye). İkisi de
     *     boşsa yayının tamamı iner; `durationSec` bu durumda aralığın uzunluğu olmalı.
     * @returns {string} indirilen dosyanın yolu
     */
    async download(sourceUrl, outputPath, {
        durationSec = 0, onProgress, stallTimeoutMs = 5 * 60 * 1000, quality = '720p', signal, onProcess, isPaused,
        startSec = null, endSec = null, audioOnly = false,
    } = {}) {
        if (!sourceUrl || !/^https:\/\/stream\.kick\.com\//.test(sourceUrl)) {
            throw new Error('Geçersiz VOD kaynağı');
        }
        if (signal?.aborted) throw new Error('İndirme iptal edildi');
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });

        // Kısa aralık: parçalar koşut iner, sonra tek ffmpeg kopyasıyla kesilir.
        // (Sıralı ffmpeg okuması kaynak kalitede saniyede ~1 parça; koşutta onlarca.)
        const hasRange = Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec;
        if (hasRange && !audioOnly && endSec - startSec <= FAST_RANGE_MAX_SEC) {
            try {
                return await this._downloadRangeFast(sourceUrl, outputPath, { quality, startSec, endSec, signal, onProgress });
            } catch (err) {
                if (signal?.aborted) throw new Error('İndirme iptal edildi');
                console.warn(`[KickVod] Hızlı aralık indirmesi olmadı, ffmpeg ile deneniyor: ${err.message}`);
            }
        }

        const fetchUrl = await this._resolveVariantUrl(sourceUrl, quality);

        await new Promise((resolve, reject) => {
            const proc = childProcess.spawn('ffmpeg', KickVodFetcher.buildDownloadArgs(fetchUrl, outputPath, { startSec, endSec, audioOnly }));
            onProcess?.(proc);

            let stderr = '';
            let settled = false;
            let lastProgressAt = Date.now();
            const finish = (fn, arg) => {
                if (settled) return;
                settled = true;
                clearInterval(stallTimer);
                signal?.removeEventListener('abort', onAbort);
                fn(arg);
            };

            const onAbort = () => {
                proc.kill('SIGKILL');
                finish(reject, new Error('İndirme iptal edildi'));
            };
            signal?.addEventListener('abort', onAbort);

            const checkIntervalMs = Math.max(50, Math.min(15000, stallTimeoutMs / 3));
            const stallTimer = setInterval(() => {
                // Kullanıcı bilerek duraklattıysa "ilerleme yok" sayılmasın —
                // sayaç sürekli sıfırlanır, duraklatma süresince tetiklenmez.
                if (isPaused?.()) { lastProgressAt = Date.now(); return; }
                if (Date.now() - lastProgressAt > stallTimeoutMs) {
                    proc.kill('SIGKILL');
                    finish(reject, new Error(`VOD indirme durdu (${Math.round(stallTimeoutMs / 60000)} dk boyunca ilerleme yok) — bağlantı kesilmiş olabilir`));
                }
            }, checkIntervalMs);
            stallTimer.unref?.();

            let stdoutBuf = '';
            let lastSizeBytes = 0;
            let lastSampleAt = Date.now();
            // out_time= ve total_size= normalde aynı ffmpeg progress bloğunda
            // birlikte gelir, ama chunk sınırı teorik olarak ikisini ayırabilir —
            // percent'i her zaman SON bilinen değerde tutup NaN/undefined bildirimi
            // olmasın diye kalıcı (chunk'lar arası) bir değişkende saklanır.
            let lastKnownPercent;
            proc.stdout.on('data', chunk => {
                lastProgressAt = Date.now(); // ffmpeg canlı, en azından çıktı üretiyor
                stdoutBuf += chunk.toString();
                const lines = stdoutBuf.split('\n');
                stdoutBuf = lines.pop(); // son satır yarım olabilir, sakla

                let pendingMeta;
                for (const line of lines) {
                    const timeMatch = line.match(/^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
                    if (timeMatch && durationSec > 0) {
                        const sec = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseFloat(timeMatch[3]);
                        lastKnownPercent = Math.max(0, Math.min(99, Math.round((sec / durationSec) * 100)));
                    }
                    const sizeMatch = line.match(/^total_size=(\d+)/);
                    if (sizeMatch) {
                        const size = parseInt(sizeMatch[1], 10);
                        const now = Date.now();
                        const elapsedSec = (now - lastSampleAt) / 1000;
                        // Çok kısa aralıkta örnekleme gürültülü hız üretir — en az ~0.5sn beklenir
                        if (elapsedSec >= 0.5) {
                            const speedBps = Math.max(0, (size - lastSizeBytes) / elapsedSec);
                            pendingMeta = { bytesDownloaded: size, speedBps };
                            lastSizeBytes = size;
                            lastSampleAt = now;
                        } else {
                            pendingMeta = { bytesDownloaded: size, speedBps: undefined };
                        }
                    }
                }
                // ffmpeg tek "chunk"ta birden çok satır gönderebilir — her satırda
                // değil, chunk başına en fazla 1 kez bildir (gereksiz çağrıyı önler)
                if (onProgress && (lastKnownPercent !== undefined || pendingMeta !== undefined)) {
                    onProgress(lastKnownPercent, pendingMeta);
                }
            });

            proc.stderr.on('data', d => { stderr += d.toString(); });
            proc.on('error', err => finish(reject, err));
            proc.on('exit', code => {
                if (code === 0) finish(resolve);
                else finish(reject, new Error(`VOD indirme hatası (code ${code}): ${stderr.slice(0, 300)}`));
            });
        });

        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < (audioOnly ? 10000 : 100000)) {
            throw new Error('İndirilen VOD dosyası boş veya bozuk');
        }
        return outputPath;
    }

    /** Aralığı koşut parça indirmesiyle alır; ffmpeg yalnız yerel dosyadan keser. */
    async _downloadRangeFast(sourceUrl, outputPath, { quality, startSec, endSec, signal, onProgress }) {
        const tsPath = `${outputPath}.ranges.ts`;
        try {
            const { offset } = await this.downloadSegments(sourceUrl, tsPath, {
                quality, startSec, endSec, signal, concurrency: 8, ahead: 16,
                onProgress: (pct, meta) => onProgress?.(Math.min(95, Math.round(pct * 0.95)), meta),
            });
            if (signal?.aborted) throw new Error('İndirme iptal edildi');
            const args = [
                '-y', '-loglevel', 'error',
                ...(startSec - offset > 0.05 ? ['-ss', (startSec - offset).toFixed(3)] : []),
                '-i', tsPath,
                '-t', (endSec - startSec).toFixed(3),
                '-c', 'copy', '-movflags', '+faststart',
                outputPath,
            ];
            await new Promise((resolve, reject) => {
                const proc = childProcess.spawn('ffmpeg', args);
                let stderr = '';
                const onAbort = () => proc.kill('SIGKILL');
                signal?.addEventListener('abort', onAbort);
                proc.stderr.on('data', d => { stderr += d.toString(); });
                proc.on('error', reject);
                proc.on('exit', code => {
                    signal?.removeEventListener('abort', onAbort);
                    if (signal?.aborted) reject(new Error('İndirme iptal edildi'));
                    else if (code === 0) resolve();
                    else reject(new Error(`aralık kesilemedi (code ${code}): ${stderr.slice(0, 200)}`));
                });
            });
            if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100000) throw new Error('Kesilen aralık boş');
            onProgress?.(99, undefined);
            return outputPath;
        } catch (err) {
            try { fs.rmSync(outputPath, { force: true }); } catch { /* yok */ }
            throw err;
        } finally {
            try { fs.rmSync(tsPath, { force: true }); } catch { /* yok */ }
        }
    }

    /**
     * ffmpeg argümanları (saf fonksiyon). Aralık verilirse `-ss` girdi tarafında
     * konur: HLS okuyucu doğrudan o anı içeren parçaya atlar (baştan indirmez) ve
     * yeniden kodlama olmadığından çıktı ilk anahtar kareden (~2 sn içinde) başlar.
     * `-t` aralığın uzunluğunu sınırlar.
     *
     * @param {string} fetchUrl
     * @param {string} outputPath
     * @param {{startSec?: number|null, endSec?: number|null}} [range]
     * @returns {string[]}
     */
    static buildDownloadArgs(fetchUrl, outputPath, { startSec = null, endSec = null, audioOnly = false } = {}) {
        const bas = Number.isFinite(startSec) && startSec > 0 ? startSec : 0;
        const son = Number.isFinite(endSec) && endSec > bas ? endSec : null;
        return [
            '-y', '-loglevel', 'error',
            '-user_agent', BROWSER_HEADERS['User-Agent'],
            ...(bas > 0 ? ['-ss', bas.toFixed(3)] : []),
            '-i', fetchUrl,
            ...(son !== null ? ['-t', (son - bas).toFixed(3)] : []),
            // Yalnız ses: parçalar yine tam iner ama diske yalnız ses yazılır (an analizi).
            ...(audioOnly ? ['-map', '0:a:0', '-vn'] : []),
            '-c', 'copy',
            '-movflags', '+faststart',
            '-progress', 'pipe:1', '-nostats',
            outputPath,
        ];
    }
}

module.exports = KickVodFetcher;
module.exports.GECERLI_KALITELER = GECERLI_KALITELER;
