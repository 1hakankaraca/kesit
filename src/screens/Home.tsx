import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useState } from 'react';
import { Icon, type IconName } from '../components/Icon.tsx';
import { Pill, Spinner } from '../components/basics.tsx';
import { api } from '../lib/api.ts';
import { bytes, dayKey, relative } from '../lib/format.ts';
import { jobsStore } from '../lib/jobs.ts';
import { liveStore } from '../lib/live.ts';
import { navigate, sectionPath, type Section } from '../lib/router.ts';
import { isActiveTask, refreshTasks, tasksStore, type LiveDownload, type Task } from '../lib/tasks.ts';
import { toast, toastError } from '../lib/toast.ts';
import { useInterval } from '../lib/useResource.ts';
import { etaLabel, speedLabel, stepLabel } from '../lib/words.ts';

const QUICK: { section: Section; icon: IconName; title: string; text: string }[] = [
  { section: 'canli', icon: 'live', title: 'Canlı yayın', text: 'Kaydet ya da anlık kesit al' },
  { section: 'klipler', icon: 'clip', title: 'Kick klipleri', text: 'Seç, dikey videoya çevir' },
  { section: 'yayinlar', icon: 'film', title: 'Geçmiş yayınlar', text: 'İndir ve kes' },
  { section: 'anlar', icon: 'target', title: 'An avcısı', text: 'Komik sahneleri bul ve indir' },
];

/** Video hazırlama hattının adımları — kartta hangi adımda olduğu gösterilir. */
const PIPELINE: { key: string; label: string; match: RegExp }[] = [
  { key: 'indir', label: 'İndir', match: /indiriliyor|hazırlanıyor|kaynak/ },
  { key: 'kamera', label: 'Kamera', match: /facecam|hareket|yüz/ },
  { key: 'yazi', label: 'Yazı', match: /transkript|küfür/ },
  { key: 'video', label: 'Video', match: /video oluşturuluyor|kırpılıyor/ },
  { key: 'kontrol', label: 'Kontrol', match: /kontrol|kalite|açıklama|viral/ },
];

const KIND_LABEL: Record<Task['kind'], string> = {
  yayin: 'Yayın iniyor',
  'klip-indir': 'Klip iniyor',
  video: 'Video hazırlanıyor',
  kayit: 'Canlı kayıt',
  'hazir-video': 'Paylaşıma hazırlanıyor',
  model: 'Altyazı modeli iniyor',
  proje: 'Dışa aktarılıyor',
  kesit: 'Yayından kesit alınıyor',
  an: 'An avcısı çalışıyor',
};

/** Biten işin türü: kapağın üstündeki kısa etiket. */
const KIND_DONE: Record<Task['kind'], string> = {
  yayin: 'Yayın',
  'klip-indir': 'Klip',
  video: 'Video',
  kayit: 'Canlı kayıt',
  'hazir-video': 'Paylaşım videosu',
  model: 'Model',
  proje: 'Proje',
  kesit: 'Kesit',
  an: 'An avcısı',
};

const KIND_ICON: Record<Task['kind'], IconName> = {
  yayin: 'film',
  'klip-indir': 'clip',
  video: 'vertical',
  kayit: 'record',
  'hazir-video': 'share',
  model: 'text',
  proje: 'scissors',
  kesit: 'bolt',
  an: 'target',
};

/** Kartta "ne oluyor" cümlesi: türüne göre kısa, anlaşılır açıklama. */
const KIND_HINT: Record<Task['kind'], string> = {
  yayin: 'Yayın bilgisayara iniyor; bitince Geçmiş yayınlar\'dan kesebilirsin.',
  'klip-indir': 'Kick\'e eklenen klip indiriliyor.',
  video: 'Klip dikey/yatay videoya çevriliyor; bitince Galeri\'ye düşer.',
  kayit: 'Canlı yayın dosyaya kaydediliyor.',
  'hazir-video': 'Kayda logo ve açılış/kapanış ekleniyor, boyutu küçültülüyor.',
  model: 'Altyazı modeli bir kez indiriliyor.',
  proje: 'Editör projesi videoya dönüştürülüyor.',
  kesit: 'Yayının son saniyeleri Kick kaydından alınıyor.',
  an: 'Yayın, sohbet ve konuşmadan en komik sahneler bulunuyor; bulunanlar kaynak kalitede inip klasörlenir.',
};

/** Anasayfa: hızlı başlangıç, süren işler ve son bitenler (video, indirilen yayın, sahne). */
export function Home() {
  const { tasks, live: liveDownloads } = tasksStore.use();
  const { jobs, progress } = jobsStore.use();
  const live = liveStore.use();
  const [, tick] = useState(0);

  useEffect(() => {
    void refreshTasks();
  }, []);
  const active = useMemo(() => tasks.filter(isActiveTask), [tasks]);
  useInterval(() => tick((n) => n + 1), active.length ? 1000 : null);

  const today = dayKey(new Date());
  const ready = jobs.filter((j) => j.status === 'ready');
  const todayCount = ready.filter((j) => dayKey(j.created_at) === today).length;
  const recent = tasks
    // Bir taramanın onlarca sahnesi tek tek değil, taramanın kendisi olarak görünür.
    .filter((t) => t.group === 'bitti' && t.link && t.kind !== 'model' && !t.huntId)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 12);
  const summary = [todayCount ? `Bugün ${todayCount} video hazırlandı` : null, ready.length ? `${ready.length} hazır video` : null, active.length ? `${active.length} iş sürüyor` : null].filter(Boolean).join(' · ');

  return (
    <div className="home">
      <header className="dash-head">
        <div>
          <h1 className="ws-title">Anasayfa</h1>
          {summary && <p className="dash-lead">{summary}</p>}
        </div>
        <div className="dash-actions">
          <button type="button" className="btn btn-secondary" onClick={() => void newProject()}>
            <Icon name="scissors" size={16} /> Editörü aç
          </button>
          <button type="button" className="btn btn-accent" onClick={() => navigate(sectionPath('klipler'))}>
            <Icon name="plus" size={16} /> Dikey klip üret
          </button>
        </div>
      </header>

      {live && (live.recorder.recording || live.watcher.watching || live.autopilot.config.enabled) && (
        <div className="dash-pills">
          {live.recorder.recording && (
            <button type="button" className="pill-button" onClick={() => navigate(sectionPath('canli'))}>
              <Pill tone="live">Kaydediliyor · {live.recorder.channel}</Pill>
            </button>
          )}
          {live.watcher.watching && (
            <button type="button" className="pill-button" onClick={() => navigate(sectionPath('canli'))}>
              <Pill tone="on">Klipler dinleniyor · {live.watcher.channel}</Pill>
            </button>
          )}
          {live.autopilot.config.enabled && (
            <button type="button" className="pill-button" onClick={() => navigate(sectionPath('nobet'))}>
              <Pill tone={live.autopilot.live ? 'live' : 'ok'}>{live.autopilot.live ? 'Bot: yayında' : `Bot bekliyor · ${live.autopilot.config.channel}`}</Pill>
            </button>
          )}
        </div>
      )}

      <div className="dash-quick">
        {QUICK.map((q) => (
          <button key={q.section} type="button" className="dash-tile" onClick={() => navigate(sectionPath(q.section))}>
            <Icon name={q.icon} size={24} />
            <b>{q.title}</b>
            <span>{q.text}</span>
          </button>
        ))}
      </div>

      {active.length > 0 && (
        <section className="home-section" aria-labelledby="now-title">
          <div className="home-section-head">
            <h2 id="now-title" className="section-title">
              Şu an hazırlananlar <span className="eyebrow-count">{active.length}</span>
            </h2>
            <button type="button" className="link" onClick={() => navigate(sectionPath('gorevler'))}>
              Görevler
            </button>
          </div>
          <ul className="now-grid">
            <AnimatePresence>
              {active.map((t) => (
                <motion.li key={t.key} layout initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.96 }}>
                  <NowCard task={t} live={t.vodJobId ? liveDownloads[t.vodJobId] : undefined} jobProgress={t.kind === 'video' ? progress[Number(t.key.replace('video-', ''))] : undefined} />
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        </section>
      )}

      <section className="home-section" aria-labelledby="recent-title">
        <div className="home-section-head">
          <h2 id="recent-title" className="section-title">
            Son bitenler
          </h2>
          <button type="button" className="link" onClick={() => navigate(sectionPath('gorevler'))}>
            Tümünü gör
          </button>
        </div>
        {recent.length === 0 ? (
          <p className="muted">İndirdiğin yayınlar, bulunan sahneler ve hazır videolar burada sıralanır.</p>
        ) : (
          <ul className="recent-row">
            {recent.map((t) => (
              <li key={t.key}>
                <button type="button" className="recent-card" onClick={() => t.link && navigate(sectionPath(t.link.section as Section, t.link.sub))}>
                  <span className="recent-thumb">
                    {t.thumbUrl ? <img src={t.thumbUrl} alt="" loading="lazy" /> : <Icon name={KIND_ICON[t.kind]} size={28} />}
                    <span className="clip-badge recent-badge">{KIND_DONE[t.kind]}</span>
                  </span>
                  <span className="recent-title">{t.title.replace(/^An avcısı · /, '')}</span>
                  <span className="recent-meta">{[t.channel, relative(t.at)].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

async function newProject() {
  try {
    const res = await api.post<{ project: { id: number } }>('/api/projects', {});
    navigate(sectionPath('editor', res.project.id));
  } catch (err) {
    toastError(err);
  }
}

/** Süren bir işin kartı: görsel + halka ilerleme + adımlar + hız/kalan süre + iptal. */
function NowCard({ task: t, live, jobProgress }: { task: Task; live?: LiveDownload; jobProgress?: number }) {
  const [busy, setBusy] = useState(false);
  const pct = live?.progress ?? t.progress ?? jobProgress ?? null;
  const stepIndex = t.kind === 'video' ? PIPELINE.findIndex((p) => p.match.test((t.step || '').toLocaleLowerCase('tr'))) : -1;
  const details = [live?.bytes ? `${bytes(live.bytes)} indi` : null, speedLabel(live?.speedBps), etaLabel(pct, live?.startedAt)].filter(Boolean);
  const go = () => t.link && navigate(sectionPath(t.link.section as Section, t.link.sub));
  const cancel = async () => {
    if (!t.cancel) return;
    setBusy(true);
    try {
      await api.post(t.cancel);
      toast(`${t.title} iptal edildi`, 'ok');
      await refreshTasks();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="now-card">
      <button type="button" className="now-visual" onClick={go} aria-label={t.link?.label ?? t.title}>
        {t.thumbUrl ? <img src={t.thumbUrl} alt="" loading="lazy" /> : <span className="now-visual-empty"><Icon name={KIND_ICON[t.kind]} size={24} /></span>}
        <span className="now-visual-ring">
          <Ring value={pct} size={52} />
        </span>
      </button>
      <span className="now-body">
        <span className="now-kind">
          <b>{KIND_LABEL[t.kind]}</b>
          {t.channel ? ` · ${t.channel}` : ''}
        </span>
        <b className="now-title">{t.title}</b>
        <span className="now-step">
          <Spinner size={11} /> {stepLabel(t.step)}
          {pct !== null ? ` · %${Math.round(pct)}` : ''}
        </span>
        {t.kind === 'video' && (
          <span className="pipeline" aria-hidden="true">
            {PIPELINE.map((p, i) => (
              <span key={p.key} className={i < stepIndex ? 'pipe pipe-done' : i === stepIndex ? 'pipe pipe-now' : 'pipe'}>
                <i />
                {p.label}
              </span>
            ))}
          </span>
        )}
        <span className="now-hint">{details.length > 0 ? details.join(' · ') : KIND_HINT[t.kind]}</span>
        <span className="now-actions">
          {t.link && (
            <button type="button" className="btn btn-quiet btn-small" onClick={go}>
              {t.link.label}
            </button>
          )}
          {t.cancel && (
            <button type="button" className="btn btn-quiet btn-small now-cancel" disabled={busy} onClick={() => void cancel()}>
              {busy ? <Spinner size={12} /> : <Icon name="x" size={12} />} İptal
            </button>
          )}
        </span>
      </span>
    </div>
  );
}

/** Halka ilerleme; yüzde yoksa dönen belirsiz halka. */
export function Ring({ value, size = 64 }: { value: number | null; size?: number }) {
  const r = (size - 8) / 2;
  const c = 2 * Math.PI * r;
  const pct = value === null ? 30 : Math.max(0, Math.min(100, value));
  return (
    <span className={value === null ? 'ring ring-spin' : 'ring'} style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} aria-hidden="true">
        <circle className="ring-track" cx={size / 2} cy={size / 2} r={r} />
        <circle className="ring-fill" cx={size / 2} cy={size / 2} r={r} strokeDasharray={c} strokeDashoffset={c * (1 - pct / 100)} />
      </svg>
      {value !== null && <b>%{Math.round(value)}</b>}
    </span>
  );
}
