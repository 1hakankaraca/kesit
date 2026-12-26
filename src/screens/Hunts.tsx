import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../components/Icon.tsx';
import { Empty, Field, Modal, Pill, Progress, Segmented, Spinner, WorkspaceHead } from '../components/basics.tsx';
import { api, query } from '../lib/api.ts';
import { clockText } from '../lib/clock.ts';
import { openInEditor } from '../lib/editorOpen.ts';
import { count, dateTime, duration, relative } from '../lib/format.ts';
import { navigate, sectionPath } from '../lib/router.ts';
import { useSession } from '../lib/session.ts';
import { useSocketEvent } from '../lib/socket.ts';
import { deleteWithUndo, toast, toastError } from '../lib/toast.ts';
import { useResource } from '../lib/useResource.ts';
import type { VodVideo } from '../lib/types.ts';

export interface Hunt {
  id: number;
  channel: string;
  videoId: string;
  title: string | null;
  thumbnailUrl: string | null;
  startedAt: string | null;
  durationSec: number;
  status: 'queued' | 'analyzing' | 'downloading' | 'done' | 'failed' | 'cancelled';
  step: string;
  progress: number;
  error: string | null;
  options: { max?: number; transcript?: 'auto' | 'whisper' };
  transcript: { source: string; coverage: number; lines: number } | null;
  chatMessages: number | null;
  chatNote: string | null;
  analyzer: string | null;
  outDir: string | null;
  clipsTotal: number;
  clipsReady: number;
  createdAt: string;
  completedAt: string | null;
}

interface HuntClip {
  id: number;
  rank: number;
  start: number;
  end: number;
  kind: string | null;
  score: number | null;
  title: string | null;
  reason: string | null;
  chat: { messages: number; peakMultiple: number; laugh: number; hype: number; sad: number; top: string[] } | null;
  status: 'pending' | 'downloading' | 'ready' | 'failed';
  error: string | null;
  vodJobId: number | null;
  progress: number | null;
  videoUrl: string | null;
  fileName: string | null;
}

interface AiStatus {
  provider: string | null;
}

const ACTIVE = ['queued', 'analyzing', 'downloading'];
const MAX_OPTIONS = [10, 15, 25, 40] as const;
const KINDS: Record<string, { label: string; color: string }> = {
  komik: { label: 'Komik', color: '#f59e0b' },
  heyecanli: { label: 'Heyecanlı', color: '#ec4899' },
  aksiyon: { label: 'Aksiyon', color: '#ef4444' },
  duygusal: { label: 'Duygusal', color: '#3b82f6' },
};
const kindOf = (k: string | null) => KINDS[k ?? ''] ?? { label: 'Sahne', color: '#a3a3a3' };
const PROVIDERS: Record<string, string> = { claude: 'Claude', nvidia: 'NVIDIA NIM', openai: 'OpenAI', gemini: 'Gemini', sinyal: 'sinyaller (yapay zekâ yok)', yok: '—' };
const TRANSCRIPTS: Record<string, string> = {
  kick: "Kick'in otomatik altyazısı",
  whisper: 'whisper (yayının tamamı)',
  'kick+whisper': 'Kick altyazısı + sahne çevreleri whisper',
  yok: 'yok',
};

function statusPill(h: Hunt) {
  if (h.status === 'done') return <Pill tone="ok">Bitti</Pill>;
  if (h.status === 'failed') return <Pill>Başarısız</Pill>;
  if (h.status === 'cancelled') return <Pill>İptal edildi</Pill>;
  if (h.status === 'queued') return <Pill>Sırada</Pill>;
  return <Pill tone="on">{h.status === 'downloading' ? 'İniyor' : 'Taranıyor'}</Pill>;
}

/** An avcısı: geçmiş yayınlardan en komik / en çok tepki alan sahneleri bulup indirir. */
export function Hunts({ openId }: { openId: number | null }) {
  return openId ? <HuntDetail id={openId} /> : <HuntList />;
}

function useHunts() {
  const hunts = useResource(() => api.get<{ hunts: Hunt[] }>('/api/hunts').then((r) => r.hunts));
  useSocketEvent<{ huntId: number; status: string; step: string; progress: number | null }>('hunt:update', (e) => {
    if (e.status === 'deleted') return void hunts.reload();
    const known = hunts.data?.find((h) => h.id === e.huntId);
    if (!known || known.status !== e.status || e.status === 'done' || e.status === 'failed') return void hunts.reload();
    hunts.setData((list) => list?.map((h) => (h.id === e.huntId ? { ...h, step: e.step || h.step, progress: e.progress ?? h.progress } : h)) ?? list);
  });
  return hunts;
}

function HuntList() {
  const { user } = useSession();
  const [channel, setChannel] = useState(user?.channelSlug ?? '');
  useEffect(() => {
    if (user?.channelSlug) setChannel(user.channelSlug);
  }, [user?.channelSlug]);
  const videos = useResource(() => (channel ? api.get<{ videos: VodVideo[] }>(`/api/vods${query({ channel })}`).then((r) => r.videos) : Promise.resolve([])), [channel]);
  const ai = useResource(() => api.get<AiStatus>('/api/ai'));
  const hunts = useHunts();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [max, setMax] = useState<(typeof MAX_OPTIONS)[number]>(15);
  const [transcript, setTranscript] = useState<'auto' | 'whisper'>('auto');
  const [busy, setBusy] = useState(false);

  useEffect(() => setPicked(new Set()), [channel]);

  const huntFor = (v: VodVideo) => hunts.data?.find((h) => h.videoId === String(v.id) && h.status !== 'cancelled');
  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const start = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ created: number[]; skipped: string[] }>('/api/hunts', { channel, videoIds: [...picked], max, transcript });
      if (r.created.length) toast(`${r.created.length} yayın sıraya alındı — sahneler bulununca kaynak kalitede inecek`, 'ok');
      if (r.skipped.length) toast(`${r.skipped.length} yayın zaten taranıyor`, 'info');
      setPicked(new Set());
      await hunts.reload();
      if (r.created.length === 1) navigate(sectionPath('anlar', r.created[0]));
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const list = hunts.data ?? [];
  const noAi = !!ai.data && !ai.data.provider;

  return (
    <>
      <WorkspaceHead
        guide="anlar"
        title="An avcısı"
        lead="Geçmiş yayınlardan sohbetin en çok tepki verdiği, en komik sahneleri bulur; yalnız onları kaynak kalitede indirip klasörler."
      />

      {noAi && <AiKeyPrompt onConnected={() => void ai.reload()} />}

      {list.length > 0 && (
        <section className="ws-stack" aria-labelledby="hunts-title">
          <h2 id="hunts-title" className="section-title">
            Taramalar
          </h2>
          <ul className="hunt-list">
            {list.map((h) => (
              <li key={h.id}>
                <HuntRow hunt={h} onChange={() => void hunts.reload()} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="ws-stack pad-top-section" aria-labelledby="hunt-pick-title">
        <div className="toolbar panel">
          <form
            className="toolbar-search"
            onSubmit={(e) => {
              e.preventDefault();
              const v = new FormData(e.currentTarget).get('channel');
              setChannel(String(v || '').trim());
            }}
          >
            <div className="search search-large">
              <Icon name="search" size={18} />
              <input key={channel} name="channel" className="search-input" defaultValue={channel} placeholder="Kanal adı" aria-label="Kanal" />
            </div>
            <button type="submit" className="btn btn-primary">
              Yayınları getir
            </button>
          </form>
          <div className="toolbar-filters">
            <span className="eyebrow">En fazla sahne</span>
            <Segmented size="small" label="En fazla sahne" value={max} onChange={setMax} options={MAX_OPTIONS.map((n) => ({ value: n, label: String(n) }))} />
            <span className="eyebrow">Transkript</span>
            <Segmented
              size="small"
              label="Transkript"
              value={transcript}
              onChange={setTranscript}
              options={[
                { value: 'auto', label: 'Hızlı' },
                { value: 'whisper', label: 'Tam whisper' },
              ]}
            />
          </div>
        </div>
        <p className="field-help">
          <b>Hızlı</b>: Kick'in altyazısı + sahne adaylarının çevresi whisper. <b>Tam whisper</b>: yayının tamamı yazıya dökülür (daha iyi transkript; 9 saatlik yayında ~45 dk).
        </p>

        <h2 id="hunt-pick-title" className="section-title">
          {channel ? `${channel} — taranacak yayınları seç` : 'Taranacak yayınları seç'}
        </h2>
        {!channel ? (
          <div className="panel">
            <Empty icon="film" title="Önce bir kanal seç">
              Üst ortadaki kanal sekmelerinden birini seç ya da buraya bir kanal adı yaz.
            </Empty>
          </div>
        ) : videos.loading && !videos.data ? (
          <div className="center-pad">
            <Spinner size={22} />
          </div>
        ) : videos.error ? (
          <p className="field-error">{videos.error}</p>
        ) : !videos.data?.length ? (
          <div className="panel">
            <Empty icon="film" title="Bu kanalın kayıtlı yayını yok">
              Kick yayınları bir süre saklar; yayıncı kaydı kapatmış da olabilir.
            </Empty>
          </div>
        ) : (
          <ul className="vod-grid">
            {videos.data
              .filter((v) => !v.isLive)
              .map((v) => {
                const id = String(v.id);
                const on = picked.has(id);
                const h = huntFor(v);
                return (
                  <li key={id}>
                    <button type="button" className={on ? 'clip-card clip-card-on' : 'clip-card'} onClick={() => toggle(id)} aria-pressed={on}>
                      <span className="clip-thumb">
                        {v.thumbnailUrl ? <img src={v.thumbnailUrl} alt="" loading="lazy" /> : <Icon name="film" size={26} />}
                        <span className="clip-badge clip-badge-dur">{duration(v.durationSec)}</span>
                        {h && <span className="clip-badge clip-badge-done">{h.status === 'done' ? `${h.clipsReady} sahne` : ACTIVE.includes(h.status) ? 'taranıyor' : 'tarandı'}</span>}
                        <span className="clip-check" aria-hidden="true">
                          <Icon name="check" size={14} />
                        </span>
                      </span>
                      <span className="clip-card-body">
                        <span className="clip-card-title">{v.title || 'Başlıksız yayın'}</span>
                        <span className="clip-card-meta">
                          {dateTime(v.startedAt)} · {count(v.viewCount)} izlenme
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
          </ul>
        )}
      </section>

      {picked.size > 0 && (
        <div className="hunt-bar" role="region" aria-label="Seçim">
          <span>
            <b>{picked.size}</b> yayın seçildi · en fazla {max} sahne / yayın
          </span>
          <button type="button" className="btn btn-quiet btn-small" onClick={() => setPicked(new Set())}>
            Seçimi temizle
          </button>
          <button type="button" className="btn btn-accent" onClick={() => void start()} disabled={busy}>
            {busy ? <Spinner size={14} /> : <Icon name="target" size={16} />} Sahneleri bul ve indir
          </button>
        </div>
      )}
    </>
  );
}

function HuntRow({ hunt: h, onChange }: { hunt: Hunt; onChange: () => void }) {
  const active = ACTIVE.includes(h.status);
  return (
    <article className="hunt-card">
      <button type="button" className="hunt-thumb" onClick={() => navigate(sectionPath('anlar', h.id))} aria-label={`${h.title || 'Yayın'} — sahneler`}>
        {h.thumbnailUrl ? <img src={h.thumbnailUrl} alt="" loading="lazy" /> : <Icon name="film" size={22} />}
        {active && (
          <span className="thumb-progress" aria-hidden="true">
            <span style={{ width: `${h.progress}%` }} />
          </span>
        )}
      </button>
      <div className="hunt-body">
        <div className="row-gap">
          {statusPill(h)}
          <h3 className="clip-card-title">{h.title || `Yayın #${h.videoId}`}</h3>
        </div>
        <p className="clip-card-meta">
          {h.channel} · {dateTime(h.startedAt)} · {duration(h.durationSec)}
          {h.clipsTotal ? ` · ${h.clipsReady}/${h.clipsTotal} sahne hazır` : ''}
        </p>
        <p className="muted hunt-step">{h.status === 'failed' ? h.error || h.step : h.step}</p>
      </div>
      <HuntActions hunt={h} onChange={onChange} compact />
    </article>
  );
}

function HuntActions({ hunt: h, onChange, compact = false }: { hunt: Hunt; onChange: () => void; compact?: boolean }) {
  const active = ACTIVE.includes(h.status);
  const call = async (path: string, ok?: string) => {
    try {
      await api.post(path);
      if (ok) toast(ok, 'ok');
      onChange();
    } catch (err) {
      toastError(err);
    }
  };
  const remove = () =>
    deleteWithUndo({
      label: 'Tarama silindi (klasördeki dosyalar duruyor)',
      hide: () => navigate(sectionPath('anlar'), true),
      restore: onChange,
      commit: () => api.del(`/api/hunts/${h.id}`).then(onChange),
    });
  return (
    <div className="row-gap hunt-actions">
      {compact && (
        <button type="button" className="btn btn-secondary btn-small" onClick={() => navigate(sectionPath('anlar', h.id))}>
          Sahneler
        </button>
      )}
      {h.outDir && (
        <button type="button" className="btn btn-secondary btn-small" onClick={() => void call(`/api/hunts/${h.id}/reveal`)} title={h.outDir}>
          <Icon name="folder" size={14} /> Klasörü aç
        </button>
      )}
      {active ? (
        <button type="button" className="btn btn-quiet btn-small" onClick={() => void call(`/api/hunts/${h.id}/cancel`, 'Tarama iptal edildi')}>
          <Icon name="x" size={14} /> İptal
        </button>
      ) : (
        <>
          {h.status !== 'done' && (
            <button type="button" className="btn btn-secondary btn-small" onClick={() => void call(`/api/hunts/${h.id}/retry`, 'Yeniden deneniyor')}>
              <Icon name="refresh" size={14} /> Yeniden dene
            </button>
          )}
          {!compact && (
            <button
              type="button"
              className="btn btn-quiet btn-small"
              onClick={() => void call(`/api/hunts/${h.id}/reanalyze`, 'Sahneler yeniden seçiliyor')}
              title="Sohbet ve transkript yeniden çekilmez; sahneler baştan seçilir. İnmiş sahneler korunur."
            >
              <Icon name="refresh" size={14} /> Yeniden değerlendir
            </button>
          )}
        </>
      )}
      <button type="button" className="btn btn-quiet btn-icon" onClick={remove} aria-label="Taramayı sil">
        <Icon name="trash" size={14} />
      </button>
    </div>
  );
}

function HuntDetail({ id }: { id: number }) {
  const detail = useResource(() => api.get<{ hunt: Hunt; clips: HuntClip[] }>(`/api/hunts/${id}`), [id]);
  const [playing, setPlaying] = useState<HuntClip | null>(null);
  const [filter, setFilter] = useState<string>('hepsi');

  useSocketEvent<{ huntId: number; status: string; step: string; progress: number | null }>('hunt:update', (e) => {
    if (e.huntId !== id) return;
    if (e.status === 'deleted') return navigate(sectionPath('anlar'), true);
    detail.setData((d) => d && { ...d, hunt: { ...d.hunt, status: e.status as Hunt['status'], step: e.step || d.hunt.step, progress: e.progress ?? d.hunt.progress } });
    void detail.reload();
  });

  const d = detail.data;
  if (!d) {
    return detail.error ? (
      <div className="panel">
        <Empty icon="target" title="Tarama bulunamadı" action={<button type="button" className="btn btn-secondary" onClick={() => navigate(sectionPath('anlar'))}>An avcısına dön</button>}>
          {detail.error}
        </Empty>
      </div>
    ) : (
      <div className="center-pad">
        <Spinner size={22} />
      </div>
    );
  }
  const h = d.hunt;
  const active = ACTIVE.includes(h.status);
  const kinds = [...new Set(d.clips.map((c) => c.kind ?? ''))].filter((k) => k in KINDS);
  const clips = d.clips.filter((c) => filter === 'hepsi' || c.kind === filter);

  return (
    <>
      <button type="button" className="link hunt-back" onClick={() => navigate(sectionPath('anlar'))}>
        <Icon name="chevron" size={14} className="icon-back" /> An avcısı
      </button>
      <WorkspaceHead guide="anlar" title={h.title || `Yayın #${h.videoId}`} tape={h.channel} lead={`${dateTime(h.startedAt)} · ${duration(h.durationSec)} · ${relative(h.createdAt)} tarandı`} actions={<HuntActions hunt={h} onChange={() => void detail.reload()} />} />

      <section className="panel stack-s">
        <div className="row-gap">
          {statusPill(h)}
          <span>{h.status === 'failed' ? h.error || h.step : h.step}</span>
        </div>
        {active && <Progress value={h.progress} label="Tarama ilerlemesi" />}
        <dl className="hunt-facts">
          <div>
            <dt>Transkript</dt>
            <dd>{h.transcript ? `${TRANSCRIPTS[h.transcript.source] ?? h.transcript.source} · %${Math.round(h.transcript.coverage * 100)} kapsama` : '—'}</dd>
          </div>
          <div>
            <dt>Sohbet</dt>
            <dd>{h.chatMessages != null ? `${count(h.chatMessages)} mesaj` : '—'}{h.chatNote ? ` · ${h.chatNote}` : ''}</dd>
          </div>
          <div>
            <dt>Değerlendiren</dt>
            <dd>{h.analyzer ? PROVIDERS[h.analyzer] ?? h.analyzer : '—'}</dd>
          </div>
          <div>
            <dt>Klasör</dt>
            <dd className="hunt-path">{h.outDir ?? 'sahneler inince oluşur'}</dd>
          </div>
        </dl>
      </section>

      <section className="ws-stack pad-top-section" aria-labelledby="scenes-title">
        <div className="row-gap row-between">
          <h2 id="scenes-title" className="section-title">
            Sahneler {d.clips.length ? `· ${d.clips.filter((c) => c.status === 'ready').length}/${d.clips.length} hazır` : ''}
          </h2>
          {kinds.length > 1 && (
            <Segmented size="small" label="Tür" value={filter} onChange={setFilter} options={[{ value: 'hepsi', label: 'Hepsi' }, ...kinds.map((k) => ({ value: k, label: KINDS[k].label }))]} />
          )}
        </div>
        {!d.clips.length ? (
          <div className="panel">
            <Empty icon="target" title={active ? 'Sahneler aranıyor' : 'Sahne yok'}>
              {active ? 'Sohbet, ses ve konuşma taranıyor; bulunan sahneler burada listelenip kaynak kalitede inecek.' : 'Bu yayında belirgin bir tepki ya da komik sahne bulunamadı.'}
            </Empty>
          </div>
        ) : (
          <ol className="scene-list">
            {clips.map((c) => (
              <li key={c.id}>
                <SceneRow clip={c} huntTitle={h.title} onPlay={() => setPlaying(c)} />
              </li>
            ))}
          </ol>
        )}
      </section>

      <Modal open={!!playing} onClose={() => setPlaying(null)} title={playing ? `${playing.rank}. ${playing.title || 'Sahne'}` : 'Sahne'} wide>
        {playing?.videoUrl && (
          <div className="stage stage-h">
            <video className="stage-video" src={playing.videoUrl} controls autoPlay playsInline />
          </div>
        )}
        {playing?.reason && <p className="muted pad-top">{playing.reason}</p>}
      </Modal>
    </>
  );
}

function SceneRow({ clip: c, huntTitle, onPlay }: { clip: HuntClip; huntTitle: string | null; onPlay: () => void }) {
  const k = kindOf(c.kind);
  const len = Math.max(0, c.end - c.start);
  return (
    <article className="scene-row">
      <span className="scene-rank">{c.rank}</span>
      <button type="button" className="scene-play" onClick={onPlay} disabled={!c.videoUrl} aria-label="Sahneyi izle">
        {c.videoUrl ? <Icon name="play" size={18} /> : c.status === 'failed' ? <Icon name="x" size={18} /> : <Spinner size={16} />}
      </button>
      <div className="scene-body">
        <div className="row-gap">
          <span className="moment-kind" style={{ color: k.color, borderColor: k.color }}>
            {k.label}
          </span>
          <h3 className="scene-title">{c.title || 'Sahne'}</h3>
          {c.score != null && <span className="scene-score" title="Sıralama puanı">{c.score.toFixed(1)}</span>}
        </div>
        <p className="scene-meta">
          <span className="moment-time">
            {clockText(c.start)}–{clockText(c.end)}
          </span>{' '}
          · {duration(len)}
          {c.chat ? ` · sohbet ${c.chat.peakMultiple}x, ${count(c.chat.messages)} mesaj${c.chat.laugh ? `, ${c.chat.laugh} kahkaha` : ''}` : ''}
          {c.chat?.top?.length ? ` · ${c.chat.top.slice(0, 3).join(' ')}` : ''}
        </p>
        {c.reason && <p className="moment-reason">{c.reason}</p>}
        <p className="scene-state">
          {c.status === 'ready' ? (
            <span className="status status-ready">Klasörde · {c.fileName}</span>
          ) : c.status === 'failed' ? (
            <span className="field-error">İnemedi: {c.error}</span>
          ) : c.vodJobId ? (
            <span className="muted">Kaynak kalitede iniyor{c.progress ? ` %${c.progress}` : ''}</span>
          ) : (
            <span className="muted">Sırada</span>
          )}
        </p>
      </div>
      <div className="row-gap scene-actions">
        {c.vodJobId && c.videoUrl && (
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void openInEditor({ type: 'vod', id: c.vodJobId! }, { title: c.title || huntTitle || undefined })}>
            <Icon name="layers" size={14} /> Editörde aç
          </button>
        )}
        {c.videoUrl && (
          <a className="btn btn-quiet btn-small" href={c.videoUrl} download={c.fileName ?? undefined}>
            <Icon name="download" size={14} /> İndir
          </a>
        )}
      </div>
    </article>
  );
}

/* ── Yapay zekâ anahtarı ───────────────────────────────────────────── */

const AI_CHOICES = {
  nvidia: {
    label: 'NVIDIA NIM',
    path: '/api/ai/nvidia',
    placeholder: 'nvapi-…',
    url: 'https://build.nvidia.com/settings/api-keys',
    site: 'build.nvidia.com',
    note: 'Ücretsiz katmanla çalışır.',
  },
  claude: {
    label: 'Claude',
    path: '/api/ai/claude',
    placeholder: 'sk-ant-…',
    url: 'https://console.anthropic.com/settings/keys',
    site: 'console.anthropic.com',
    note: 'Bir yayın genelde birkaç kuruş tutar.',
  },
} as const;

/**
 * Sahneleri yapay zekâ değerlendirir; anahtar projede durmaz, kullanıcıdan
 * istenir ve yalnız bu bilgisayarda şifreli saklanır. Anahtar yoksa ekranın
 * başında sorulur; vazgeçilirse sinyal sezgisiyle devam edilir.
 */
function AiKeyPrompt({ onConnected }: { onConnected: () => void }) {
  const { local } = useSession();
  const [choice, setChoice] = useState<keyof typeof AI_CHOICES>('nvidia');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const c = AI_CHOICES[choice];

  const connect = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.put(c.path, { apiKey: key.trim() });
      setKey('');
      toast(`${c.label} bağlandı — sahneler yapay zekâyla değerlendirilecek`, 'ok');
      onConnected();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  if (!local) {
    return (
      <p className="notice-box">
        <Icon name="key" size={14} /> Yapay zekâ anahtarı bağlı değil. Anahtar yalnız Kesit'in kurulu olduğu bilgisayardan girilebilir; o zamana kadar sahneler sohbet ve konuşmadan kabaca çıkarılır.
      </p>
    );
  }

  return (
    <form className="panel hunt-ai" onSubmit={connect} aria-labelledby="hunt-ai-title">
      <h2 id="hunt-ai-title" className="section-title">
        <Icon name="key" size={16} /> Yapay zekâ anahtarı
      </h2>
      <p className="muted">
        Sahnelerin nerede başlayıp bittiğine, neyin komik olduğuna yapay zekâ karar verir. Anahtar projede tutulmaz; buraya girdiğin anahtar şifrelenip yalnız bu bilgisayarda saklanır.
      </p>
      <Segmented
        label="Sağlayıcı"
        value={choice}
        onChange={(v) => setChoice(v as keyof typeof AI_CHOICES)}
        options={Object.entries(AI_CHOICES).map(([value, o]) => ({ value, label: o.label }))}
      />
      <Field
        label={`${c.label} API anahtarı`}
        htmlFor="hunt-ai-key"
        help={
          <>
            <a className="link" href={c.url} target="_blank" rel="noreferrer">
              {c.site}
            </a>{' '}
            → API Keys. {c.note}
          </>
        }
      >
        <input
          id="hunt-ai-key"
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={c.placeholder}
        />
      </Field>
      <div className="hunt-ai-actions">
        <button type="submit" className="btn btn-primary btn-small" disabled={busy || key.trim().length < 20}>
          {busy ? <Spinner size={12} /> : null} Bağla
        </button>
        <span className="muted">Anahtarsız da çalışır: sahne sınırları sohbet ve konuşmadan kabaca çıkarılır.</span>
      </div>
    </form>
  );
}
