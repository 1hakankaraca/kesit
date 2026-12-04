/**
 * VisionLLM — klip editörünün LLM köprüsü (görüntü analizi + metin üretimi)
 *
 * Birincil: OpenAI Responses API (OPENAI_API_KEY, varsayılan gpt-5.6-luna —
 * en güncel ailenin verimli kademesi; 5.4 ileride kaldırılabilir).
 * Gerçek kliple test edildi: kutu tespitinde Gemini kadar isabetli
 * (gerçek [476,0,735,256] → luna [478,0,740,259], 5.4-mini [476,0,738,262]).
 * NOT: OpenAI'da ucuz kademe için otomatik-güncel alias YOK (gpt-5.6 alias'ı
 * pahalı sol'a gider) — yeni aile çıkınca .env'den OPENAI_VISION_MODEL /
 * OPENAI_TEXT_MODEL güncellenir, kod değişikliği gerekmez.
 * Yedek: Google Gemini (GEMINI_API_KEY) — OpenAI anahtarı yoksa veya çağrı
 * kalıcı hata verirse otomatik düşülür; iki anahtar da yoksa modül kapalıdır.
 *
 * Claude (ANTHROPIC_API_KEY, Ayarlar → "Anlar için Claude"): `prefer: 'claude'`
 * diyen çağrılarda (yayın an taraması) önce o denenir; diğer işlerde yalnız
 * OpenAI ve Gemini anahtarı yoksa son çare olarak kullanılır.
 *
 * NVIDIA NIM (NVIDIA_API_KEY, Ayarlar → "Yapay zekâ"): OpenAI uyumlu
 * chat/completions. Yalnız metin işlerinde (görüntüsüz çağrı) kullanılır;
 * `prefer: 'claude'` diyen metin analizlerinde Claude'dan sonra denenir.
 *
 * Modeller env ile değiştirilebilir:
 *   OPENAI_VISION_MODEL (görüntü işleri) / OPENAI_TEXT_MODEL (metin üretimi)
 *   ANTHROPIC_MODEL (varsayılan claude-sonnet-5-5)
 *   NVIDIA_MODEL (varsayılan nvidia/nemotron-3-ultra-550b-a55b)
 */
const axios = require('axios');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1';
const NVIDIA_DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';

class VisionLLM {
    /** Görüntü işleri de yapabilen bir sağlayıcı var mı (NVIDIA burada sayılmaz). */
    static isAvailable() {
        return !!(process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY || process.env.ANTHROPIC_API_KEY);
    }

    /** Yalnız metin analizi (an taraması, An avcısı) için bir sağlayıcı var mı. */
    static isTextAvailable() {
        return VisionLLM.isAvailable() || !!process.env.NVIDIA_API_KEY;
    }

    static hasClaude() {
        return !!process.env.ANTHROPIC_API_KEY;
    }

    static hasNvidia() {
        return !!process.env.NVIDIA_API_KEY;
    }

    /** Metin analizinde kullanılacak sağlayıcının adı (arayüzde gösterilir). */
    static textProvider() {
        if (process.env.ANTHROPIC_API_KEY) return 'claude';
        if (process.env.NVIDIA_API_KEY) return 'nvidia';
        if (process.env.OPENAI_API_KEY) return 'openai';
        if (process.env.GEMINI_API_KEY) return 'gemini';
        return null;
    }

    /**
     * Prompt + görüntülerden JSON yanıt üret.
     * @param {object} p
     *   - prompt: string
     *   - images: Array<{data: string(base64 jpeg), label?: string}>
     *   - purpose: 'vision' | 'text' (OpenAI model seçimi)
     *   - maxOutput: beklenen yanıt token bütçesi
     *   - temperature: yalnız Gemini yedeğinde kullanılır (gpt-5.x desteklemez)
     *   - geminiModel: Gemini yedeğinde kullanılacak model (ops.)
     * @returns {object} parse edilmiş JSON — başarısızlıkta throw
     */
    static async generateJson({ prompt, images = [], purpose = 'vision', maxOutput = 800, temperature = 0, timeout = 45000, geminiModel, schema, prefer } = {}) {
        const others = !!(process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY);
        const textFirst = prefer === 'claude' || !others;
        const tries = [];
        if (process.env.ANTHROPIC_API_KEY && textFirst) {
            tries.push(['Claude', () => VisionLLM._anthropic({ prompt, images, maxOutput, timeout })]);
        }
        if (process.env.NVIDIA_API_KEY && textFirst && !images.length) {
            tries.push(['NVIDIA', () => VisionLLM._nvidia({ prompt, maxOutput, temperature, timeout })]);
        }
        if (process.env.OPENAI_API_KEY) {
            tries.push(['OpenAI', () => VisionLLM._openai({ prompt, images, purpose, maxOutput, timeout, schema })]);
        }
        if (process.env.GEMINI_API_KEY) {
            tries.push(['Gemini', () => VisionLLM._gemini({ prompt, images, maxOutput, temperature, timeout, geminiModel })]);
        }
        if (!tries.length) {
            throw new Error('LLM anahtarı yok (Claude, NVIDIA, OPENAI_API_KEY veya GEMINI_API_KEY gerekli)');
        }
        for (let i = 0; i < tries.length; i++) {
            const [name, call] = tries[i];
            try {
                return await call();
            } catch (err) {
                if (i === tries.length - 1) throw err;
                console.error(`[VisionLLM] ${name} hatası (${err.response?.status || err.message}) — ${tries[i + 1][0]} yedeğine düşülüyor`);
            }
        }
        throw new Error('LLM yanıt vermedi');
    }

    /**
     * NVIDIA NIM — OpenAI uyumlu chat/completions. Varsayılan model akıl yürüten
     * bir model olduğundan token bütçesi düşünme payıyla birlikte verilir.
     */
    static async _nvidia({ prompt, maxOutput, temperature, timeout }) {
        const model = process.env.NVIDIA_MODEL || NVIDIA_DEFAULT_MODEL;
        let res;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                res = await axios.post(`${NVIDIA_URL}/chat/completions`, {
                    model,
                    messages: [{ role: 'user', content: `${prompt}\n\nYanıtı yalnız geçerli JSON olarak ver; JSON dışında hiçbir şey yazma.` }],
                    max_tokens: Math.min(32000, Math.max(4000, maxOutput * 3 + 2000)),
                    temperature: Number.isFinite(temperature) ? temperature : 0.3,
                }, {
                    headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json' },
                    timeout,
                });
                break;
            } catch (e) {
                const st = e.response?.status;
                if (attempt < 2 && (st === 429 || st >= 500 || !st)) {
                    await new Promise(r => setTimeout(r, 3000 * (attempt + 1)));
                    continue;
                }
                throw e;
            }
        }
        const text = res.data?.choices?.[0]?.message?.content || '';
        if (!text.trim()) throw new Error('NVIDIA boş yanıt verdi');
        return VisionLLM._parse(text);
    }

    /**
     * NVIDIA anahtarını doğrular. /models anahtarsız da 200 döndüğü için
     * kullanılacak modele tek belirteçlik istek atılır: geçersiz anahtar 401/403.
     */
    static async checkNvidiaKey(key) {
        await axios.post(`${NVIDIA_URL}/chat/completions`, {
            model: process.env.NVIDIA_MODEL || NVIDIA_DEFAULT_MODEL,
            messages: [{ role: 'user', content: 'a' }],
            max_tokens: 1,
        }, { headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, timeout: 30000 });
        return true;
    }

    static async _openai({ prompt, images, purpose, maxOutput, timeout, schema }) {
        const model = purpose === 'text'
            ? (process.env.OPENAI_TEXT_MODEL || 'gpt-5.6-luna')
            : (process.env.OPENAI_VISION_MODEL || 'gpt-5.6-luna');

        const content = [{ type: 'input_text', text: prompt }];
        for (const img of images) {
            if (img.label) content.push({ type: 'input_text', text: img.label });
            content.push({ type: 'input_image', image_url: `data:image/jpeg;base64,${img.data}`, detail: 'high' });
        }

        const body = {
            model,
            // Kutu/karar işleri için düşük akıl yürütme yeterli ve hızlı
            reasoning: { effort: 'low' },
            // gpt-5.x akıl yürütme tokenleri de bu bütçeden düşer — pay bırak
            max_output_tokens: Math.max(1000, maxOutput + 600),
            input: [{ role: 'user', content }],
            // JSON zorlaması: modelin serbest metin/bozuk JSON dönmesi engellenir.
            // Eskiden zorlama yoktu; "Expected ',' or ']'" parse hataları alınıp
            // sessizce Gemini'ye düşülüyordu (tespit tutarsızlığının ana kaynağı).
            text: schema
                ? { format: { type: 'json_schema', name: schema.name, strict: true, schema: schema.schema } }
                : { format: { type: 'json_object' } },
        };

        // Geçici hatalarda (429/5xx/ağ) bir kez tekrar dene
        let res;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                res = await axios.post('https://api.openai.com/v1/responses', body, {
                    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
                    timeout,
                });
                break;
            } catch (e) {
                const st = e.response?.status;
                if (attempt === 0 && (st === 429 || st >= 500 || !st)) {
                    await new Promise(r => setTimeout(r, 2000));
                    continue;
                }
                throw e;
            }
        }

        const msg = (res.data?.output || []).find(o => o.type === 'message');
        const text = msg?.content?.map(c => c.text || '').join('') || '';
        return VisionLLM._parse(text);
    }

    static async _gemini({ prompt, images, maxOutput, temperature, timeout, geminiModel }) {
        const model = geminiModel || process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
        const parts = [{ text: prompt }];
        for (const img of images) {
            if (img.label) parts.push({ text: img.label });
            parts.push({ inline_data: { mime_type: 'image/jpeg', data: img.data } });
        }

        let res;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                res = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
                    {
                        contents: [{ parts }],
                        generationConfig: { temperature, maxOutputTokens: maxOutput, responseMimeType: 'application/json' },
                    },
                    { headers: { 'Content-Type': 'application/json' }, timeout }
                );
                break;
            } catch (e) {
                const st = e.response?.status;
                if (attempt === 0 && (st === 503 || st === 429 || !st)) {
                    await new Promise(r => setTimeout(r, 2000));
                    continue;
                }
                throw e;
            }
        }

        const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        return VisionLLM._parse(text);
    }

    static async _anthropic({ prompt, images, maxOutput, timeout }) {
        const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
        const content = [];
        for (const img of images) {
            if (img.label) content.push({ type: 'text', text: img.label });
            content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.data } });
        }
        content.push({ type: 'text', text: `${prompt}\n\nYanıtı yalnız geçerli JSON olarak ver; JSON dışında hiçbir şey yazma.` });

        let res;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                res = await axios.post(ANTHROPIC_URL, {
                    model,
                    max_tokens: Math.max(1000, maxOutput + 400),
                    messages: [{ role: 'user', content }],
                }, {
                    headers: {
                        'x-api-key': process.env.ANTHROPIC_API_KEY,
                        'anthropic-version': ANTHROPIC_VERSION,
                        'content-type': 'application/json',
                    },
                    timeout,
                });
                break;
            } catch (e) {
                const st = e.response?.status;
                if (attempt === 0 && (st === 429 || st === 529 || st >= 500 || !st)) {
                    await new Promise(r => setTimeout(r, 2500));
                    continue;
                }
                throw e;
            }
        }
        const text = (res.data?.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
        return VisionLLM._parse(text);
    }

    /** Claude anahtarını doğrular (ücretsiz uç nokta: model listesi). */
    static async checkClaudeKey(key) {
        await axios.get('https://api.anthropic.com/v1/models', {
            headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
            params: { limit: 1 },
            timeout: 15000,
        });
        return true;
    }

    static _parse(text) {
        const cleaned = String(text).replace(/```json\s*|\s*```/g, '').trim();
        try {
            return JSON.parse(cleaned);
        } catch (err) {
            // Model JSON'un önüne/arkasına açıklama eklediyse ilk { … son } aralığını dene
            const a = cleaned.indexOf('{');
            const b = cleaned.lastIndexOf('}');
            if (a >= 0 && b > a) return JSON.parse(cleaned.slice(a, b + 1));
            throw err;
        }
    }
}

module.exports = VisionLLM;
