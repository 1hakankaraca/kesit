import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlignDialog, normalizeLayout } from '../components/AlignDialog.tsx';
import { ChannelScopeToggle } from '../components/ChannelScopeToggle.tsx';
import { Icon, type IconName } from '../components/Icon.tsx';
import { PublishDialog, platformLabel } from '../components/PublishDialog.tsx';
import { openMenu, openMenuAt } from '../components/ContextMenu.tsx';
import { DropTarget, FolderGlyph, RenameInput, folderActions, loadCwd, moveTargets, pathTo, saveCwd, setDragPayload, subtree, type DragPayload } from './galleryFolders.tsx';
import { Empty, Field, Progress, Segmented, Spinner, WorkspaceHead } from '../components/basics.tsx';
import { spring } from '../lib/motion.ts';
import { api } from '../lib/api.ts';
import { useChannelScope } from '../lib/channelScope.ts';
import { openInEditor } from '../lib/editorOpen.ts';
import { bytes, dateTime, duration, parseJson, relative } from '../lib/format.ts';
import { isActive, jobsStore, refreshJobs, removeJobsLocally, restoreJobLocally } from '../lib/jobs.ts';
import { navigate, sectionPath } from '../lib/router.ts';
import { takeSnapshot } from '../lib/snapshot.ts';
import { useSocketEvent } from '../lib/socket.ts';
import { deleteWithUndo, toast, toastError } from '../lib/toast.ts';
import type { GalleryFolder, GalleryLayout, Job, ProjectSummary, RecorderStatus, Recording, ZernioSummary } from '../lib/types.ts';
import { useResource } from '../lib/useResource.ts';
import { stepLabel } from '../lib/words.ts';

type Kind = 'all' | 'vertical' | 'horizontal' | 'recording' | 'project';
type Status = 'all' | 'ready' | 'busy' | 'failed';
type Sort = 'new' | 'old' | 'long' | 'short';

const SOURCE_LABELS: Record<string, string> = {
  popular: 'Kick klibi',
  link: 'Bağlantıdan',
  live: 'Canlıda yakalandı',
  chat: 'Chat klibi',
  vod: 'Geçmiş yayın',
  vodscan: 'Geçmiş yayın',
  recording: 'Yayın kaydı',
  editor: 'Editörden',
};

const PUBLISH_LABELS: Record<string, string> = {
  publishing: 'Gönderiliyor',
  pending: 'Sırada',
  scheduled: 'Planlandı',
  published: 'Paylaşıldı',
  partial: 'Kısmen paylaşıldı',
  failed: 'Paylaşılamadı',
  unknown: 'Sonuç belirsiz',
};

const REC_STATUS: Record<Recording['status'], string> = { recording: 'Kayıtta', processing: 'Düzenleniyor', ready: 'Hazır', failed: 'Başarısız' };
const FINAL: Record<string, string> = { processing: 'Hazırlanıyor', ready: 'Hazır', failed: 'Hazırlanamadı', cancelled: 'İptal edildi' };
const COMPRESS_PROFILES = ['1080p', '720p', '480p'];

export const isHorizontal = (j: Job) => parseJson<{ outputFormat?: string }>(j.options, {}).outputFormat === 'horizontal';
export const jobTitle = (j: Job) => j.gen_title || j.title || `Video #${j.id}`;

interface Item {
  key: string;
  kind: 'video' | 'recording' | 'project';
  title: string;
  thumb: string | null;
  duration: number;
  at: string;
  channel: string | null;
  status: 'ready' | 'busy' | 'failed';
  statusLabel: string;
  format: 'vertical' | 'horizontal';
  previewUrl: string | null;
  href: string;
  job?: Job;
  rec?: Recording;
  project?: ProjectSummary;
}

/**
 * Galeri: hazırlanan videolar, yayın kayıtları ve editör projeleri tek
 * ızgarada. Üstte süzgeçler; karta tıklayınca izleme sayfası açılır.
 */
export function Gallery({ focus }: { focus: string | null }) {
  const { jobs: allJobs, loaded, progress } = jobsStore.use();
  const recs = useResource(() => api.get<{ recordings: Recording[]; recorder: RecorderStatus }>('/api/recordings'));
  const projects = useResource(() => api.get<{ projects: ProjectSummary[] }>('/api/projects').then((r) => r.projects));
  const reloadRecs = () => void recs.reload();
  useSocketEvent('recorder:finished', reloadRecs);
  useSocketEvent('recorder:edited', reloadRecs);
  useSocketEvent('recorder:publish', reloadRecs);
  useSocketEvent<{ recordingId: number; status: string; percent: number }>('recorder:final', (e) => {
    if (e.status === 'processing') recs.setData((d) => d && { ...d, recordings: d.recordings.map((r) => (r.id === e.recordingId ? { ...r, final_status: 'processing', final_percent: e.percent } : r)) });
    else reloadRecs();
  });
  useSocketEvent('project:render', () => void projects.reload());

  if (focus) {
    const recId = focus.startsWith('k') ? Number(focus.slice(1)) : null;
    if (recId) {
      const rec = recs.data?.recordings.find((r) => r.id === recId);
      if (!recs.data) return <Loading />;
      if (!rec) return <Missing what="Kayıt" />;
      return <RecordingDetail rec={rec} others={recs.data.recordings.filter((r) => r.id !== rec.id)} onChange={reloadRecs} />;
    }
    const job = allJobs.find((j) => j.id === Number(focus));
    if (!loaded) return <Loading />;
    if (!job) return <Missing what="Video" />;
    return <VideoDetail job={job} progress={progress[job.id]} others={allJobs.filter((j) => j.id !== job.id)} />;
  }

  const refreshAll = () => Promise.all([refreshJobs(), recs.reload(), projects.reload()]);
  return <Grid jobs={allJobs} loaded={loaded && !!recs.data} recordings={recs.data?.recordings ?? []} projects={projects.data ?? []} progress={progress} onDeleted={refreshAll} />;
}

function Loading() {
  return (
    <div className="center-pad">
      <Spinner size={24} />
    </div>
  );
}

function Missing({ what }: { what: string }) {
  return (
    <div className="panel">
      <Empty
        icon="library"
        title={`${what} bulunamadı`}
        action={
          <button type="button" className="btn btn-secondary" onClick={() => navigate(sectionPath('galeri'))}>
            Galeri'ye dön
          </button>
        }
      >
        Silinmiş olabilir.
      </Empty>
    </div>
  );
}

/* ── Izgara ─────────────────────────────────────────────────────────────── */

function toItems(jobs: Job[], recordings: Recording[], projects: ProjectSummary[]): Item[] {
  const items: Item[] = jobs.map((j) => ({
    key: `v${j.id}`,
    kind: 'video',
    title: jobTitle(j),
    thumb: j.thumbnail_url,
    duration: j.duration,
    at: j.created_at,
    channel: j.channel_slug,
    status: j.status === 'ready' ? 'ready' : j.status === 'failed' ? 'failed' : 'busy',
    statusLabel: j.status === 'ready' ? (j.publish_status ? PUBLISH_LABELS[j.publish_status] : 'Hazır') : j.status === 'failed' ? 'Başarısız' : j.status === 'queued' ? 'Sırada' : stepLabel(j.step),
    format: isHorizontal(j) ? 'horizontal' : 'vertical',
    previewUrl: j.status === 'ready' ? j.video_url : null,
    href: sectionPath('galeri', j.id),
    job: j,
  }));
  for (const r of recordings) {
    items.push({
      key: `k${r.id}`,
      kind: 'recording',
      title: r.title || `${r.channel_slug} yayın kaydı`,
      thumb: null,
      duration: r.duration_sec,
      at: r.started_at,
      channel: r.channel_slug,
      status: r.status === 'ready' ? 'ready' : r.status === 'failed' ? 'failed' : 'busy',
      statusLabel: REC_STATUS[r.status],
      format: 'horizontal',
      previewUrl: r.available ? `/api/recordings/${r.id}/stream` : null,
      href: sectionPath('galeri', `k${r.id}`),
      rec: r,
    });
  }
  for (const p of projects) {
    items.push({
      key: `p${p.id}`,
      kind: 'project',
      title: p.title,
      thumb: p.thumbUrl,
      duration: p.durationSec,
      at: p.updatedAt,
      channel: null,
      status: p.rendering && !p.rendering.jobId && !p.rendering.error ? 'busy' : 'ready',
      statusLabel: p.rendering && !p.rendering.jobId && !p.rendering.error ? `Dışa aktarılıyor %${p.rendering.percent}` : 'Proje',
      format: p.format,
      previewUrl: null,
      href: sectionPath('editor', p.id),
      project: p,
    });
  }
  return items;
}

const KIND_WORD: Record<Item['kind'], string> = { video: 'Video', recording: 'Kayıt', project: 'Proje' };

/** Kartın sol üst etiketi: ne tür bir öğe olduğunu renkli ve okunur yazar. */
const kindLabel = (i: Item) => (i.kind === 'recording' ? 'Yayın kaydı' : i.kind === 'project' ? 'Editör projesi' : i.format === 'vertical' ? 'Dikey video' : 'Yatay video');

/** Hazırlanmakta olan öğeler sunucuda silinemez; seçime de alınmaz. */
const canDelete = (i: Item) => i.status !== 'busy';

/** Türüne göre doğru uç noktaya gider; videolar tek istekte toplu silinir. */
async function deleteOnServer(targets: Item[]) {
  const jobIds = targets.filter((i) => i.kind === 'video').map((i) => i.job!.id);
  const others = targets.filter((i) => i.kind !== 'video');
  const calls: Promise<unknown>[] = others.map((i) => api.del(i.kind === 'recording' ? `/api/recordings/${i.rec!.id}` : `/api/projects/${i.project!.id}`));
  if (jobIds.length === 1) calls.push(api.del(`/api/jobs/${jobIds[0]}`));
  else if (jobIds.length > 1)
    calls.push(
      api.post<{ removed: number }>('/api/jobs/bulk-delete', { ids: jobIds }).then((r) => {
        if (r.removed < jobIds.length) throw new Error(`${jobIds.length - r.removed} video silinemedi`);
      }),
    );
  const results = await Promise.allSettled(calls);
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (!failed.length) return;
  const first = (failed[0].reason as Error)?.message || 'Silinemedi';
  throw new Error(failed.length === 1 ? first : `${failed.length} öğe silinemedi — ${first}`);
}

function Grid({ jobs, loaded, recordings, projects, progress, onDeleted }: { jobs: Job[]; loaded: boolean; recordings: Recording[]; projects: ProjectSummary[]; progress: Record<number, number>; onDeleted: () => Promise<unknown> }) {
  const { inScope } = useChannelScope();
  const [kind, setKind] = useState<Kind>('all');
  const [status, setStatus] = useState<Status>('all');
  const [sort, setSort] = useState<Sort>('new');
  const [q, setQ] = useState('');
  /** Geri alınabilir silme sürerken ekrandan kaldırılan öğeler. */
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hiddenFolders, setHiddenFolders] = useState<Set<number>>(() => new Set());
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const lastPick = useRef<string | null>(null);

  /* Klasörler (dosya yöneticisi) */
  const layout = useResource(() => api.get<GalleryLayout>('/api/gallery/folders'));
  const folderOps = folderActions(layout);
  const allFolders = useMemo(() => (layout.data?.folders ?? []).filter((f) => !hiddenFolders.has(f.id)), [layout.data, hiddenFolders]);
  const [cwd, setCwdState] = useState<number | null>(() => loadCwd());
  const [renaming, setRenaming] = useState<number | null>(null);
  const setCwd = (id: number | null) => {
    setCwdState(id);
    saveCwd(id);
    setSelected(new Set());
  };
  // Açık klasör silinmişse köke dön.
  useEffect(() => {
    if (layout.data && cwd != null && !allFolders.some((f) => f.id === cwd)) setCwd(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout.data, allFolders, cwd]);
  const folderIds = useMemo(() => new Set(allFolders.map((f) => f.id)), [allFolders]);
  const placementOf = (key: string) => {
    const f = layout.data?.placements[key];
    return f != null && folderIds.has(f) ? f : null;
  };
  const crumbs = pathTo(allFolders, cwd);
  const folderName = (id: number | null) => (id == null ? 'Galeri' : (allFolders.find((f) => f.id === id)?.name ?? 'Klasör'));

  const items = useMemo(() => toItems(jobs, recordings, projects).filter((i) => inScope(i.channel) && !hidden.has(i.key)), [jobs, recordings, projects, inScope, hidden]);
  const needle = q.trim().toLocaleLowerCase('tr');
  const visible = useMemo(() => {
    const placements = layout.data?.placements ?? {};
    const list = items.filter((i) => {
      // Arama tüm klasörlerde yapılır; aramıyorken yalnız açık klasörün içi görünür.
      if (!needle) {
        const f = placements[i.key];
        const where = f != null && folderIds.has(f) ? f : null;
        if (where !== cwd) return false;
      }
      if (kind === 'recording' && i.kind !== 'recording') return false;
      if (kind === 'project' && i.kind !== 'project') return false;
      if ((kind === 'vertical' || kind === 'horizontal') && (i.kind !== 'video' || i.format !== kind)) return false;
      if (status !== 'all' && i.status !== status) return false;
      if (needle && !`${i.title} ${i.channel ?? ''}`.toLocaleLowerCase('tr').includes(needle)) return false;
      return true;
    });
    return list.sort((a, b) => (sort === 'new' ? b.at.localeCompare(a.at) : sort === 'old' ? a.at.localeCompare(b.at) : sort === 'long' ? b.duration - a.duration : a.duration - b.duration));
  }, [items, kind, status, sort, needle, cwd, layout.data, folderIds]);
  const visibleFolders = useMemo(
    () =>
      allFolders
        .filter((f) => (needle ? f.name.toLocaleLowerCase('tr').includes(needle) : f.parentId === cwd))
        .sort((a, b) => a.name.localeCompare(b.name, 'tr', { numeric: true })),
    [allFolders, needle, cwd],
  );
  /** Klasör kartındaki sayı: içindeki öğe + alt klasör. */
  const folderCount = (id: number) => {
    const placements = layout.data?.placements ?? {};
    const inside = items.filter((i) => placements[i.key] === id).length;
    return inside + allFolders.filter((f) => f.parentId === id).length;
  };

  const counts = { video: items.filter((i) => i.kind === 'video').length, recording: items.filter((i) => i.kind === 'recording').length, project: items.filter((i) => i.kind === 'project').length };
  const selectable = useMemo(() => visible.filter(canDelete), [visible]);
  const chosen = useMemo(() => visible.filter((i) => selected.has(i.key)), [visible, selected]);

  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
    lastPick.current = null;
  };

  const toggle = (item: Item, range: boolean) => {
    if (!canDelete(item)) return;
    // Çapa, güncelleyici ertelenmeden önce okunur; yoksa son tık kendisi olur.
    const anchor = range && lastPick.current ? selectable.findIndex((i) => i.key === lastPick.current) : -1;
    const target = selectable.findIndex((i) => i.key === item.key);
    setSelected((s) => {
      const next = new Set(s);
      if (anchor >= 0 && target >= 0) {
        // Shift ile tıklama: son seçimle bu kart arasındaki görünen her şey seçilir.
        for (const i of selectable.slice(Math.min(anchor, target), Math.max(anchor, target) + 1)) next.add(i.key);
      } else if (next.has(item.key)) next.delete(item.key);
      else next.add(item.key);
      return next;
    });
    lastPick.current = item.key;
  };

  const remove = (targets: Item[]) => {
    const list = targets.filter(canDelete);
    if (!list.length) return;
    const keys = list.map((i) => i.key);
    const prune = () =>
      setHidden((s) => {
        const next = new Set(s);
        keys.forEach((k) => next.delete(k));
        return next;
      });
    deleteWithUndo({
      label: list.length === 1 ? `${KIND_WORD[list[0].kind]} silindi` : `${list.length} öğe silindi`,
      hide: () => {
        setHidden((s) => new Set([...s, ...keys]));
        setSelected((s) => {
          const next = new Set(s);
          keys.forEach((k) => next.delete(k));
          return next;
        });
      },
      restore: prune,
      // Kısmen başarısız olsa da liste tazelenir ki silinenler geri gelmesin.
      commit: () => deleteOnServer(list).finally(() => onDeleted().catch(() => {})),
      done: prune,
    });
  };

  /** Klasör silinir; içindekiler (videolar dahil) bir üst klasöre geçer — hiçbir video silinmez. */
  const removeFolder = (f: GalleryFolder) => {
    const unhide = () =>
      setHiddenFolders((s) => {
        const next = new Set(s);
        next.delete(f.id);
        return next;
      });
    deleteWithUndo({
      label: `"${f.name}" klasörü silindi, içindekiler ${f.parentId == null ? "Galeri'ye" : 'üst klasöre'} taşındı`,
      hide: () => setHiddenFolders((s) => new Set([...s, f.id])),
      restore: unhide,
      commit: () => api.del(`/api/gallery/folders/${f.id}`).finally(() => layout.reload()),
      done: unhide,
    });
  };

  const newFolder = async (parentId: number | null = cwd, thenMove?: string[]) => {
    const folder = await folderOps.create(parentId);
    if (!folder) return;
    if (thenMove?.length) await folderOps.moveItems(thenMove, folder.id, folder.name);
    setRenaming(folder.id);
  };

  const moveItems = (keys: string[], folderId: number | null) => {
    const movable = keys.filter((k) => (placementOf(k) ?? null) !== folderId);
    if (!movable.length) return;
    void folderOps.moveItems(movable, folderId, folderName(folderId));
    setSelected(new Set());
  };

  const onDropPayload = (target: number | null) => (p: DragPayload) => {
    if (p.folderId != null) {
      if (p.folderId === target) return;
      if (target != null && subtree(allFolders, p.folderId).has(target)) {
        toast('Klasör kendi içine taşınamaz', 'error');
        return;
      }
      void folderOps.moveFolder(p.folderId, target);
      return;
    }
    moveItems(p.keys, target);
  };

  /* Sağ tık menüleri */
  const itemMenu = (e: React.MouseEvent, it: Item) => {
    const multi = selected.has(it.key) && chosen.length > 1;
    if (multi) {
      const keys = chosen.map((i) => i.key);
      openMenu(
        e,
        [
          { label: `${chosen.length} öğeyi taşı`, icon: 'move', submenu: moveTargets(allFolders, { current: needle ? -1 : cwd, onPick: (id) => moveItems(keys, id), onNew: () => void newFolder(cwd, keys) }) },
          { label: 'Seçimi temizle', icon: 'x', onSelect: () => setSelected(new Set()) },
          { separator: true },
          { label: `${chosen.length} öğeyi sil`, icon: 'trash', danger: true, hint: '⌫', onSelect: () => remove(chosen) },
        ],
        `${chosen.length} öğe seçili`,
      );
      return;
    }
    const job = it.job;
    const ready = it.status === 'ready';
    openMenu(
      e,
      [
        { label: it.kind === 'project' ? 'Editörde aç' : 'Aç', icon: it.kind === 'project' ? 'scissors' : 'play', onSelect: () => navigate(it.href) },
        it.kind === 'video' && ready && { label: 'Editörde aç', icon: 'layers', onSelect: () => void openInEditor({ type: 'job', id: job!.id }, { title: it.title }) },
        it.kind === 'recording' && it.rec?.available && { label: 'Editörde aç', icon: 'layers', onSelect: () => void openInEditor({ type: 'recording', id: it.rec!.id }, { title: it.title }) },
        it.kind === 'video' && ready && { label: 'İndir', icon: 'download', onSelect: () => location.assign(`/api/jobs/${job!.id}/download`) },
        it.kind === 'recording' && it.rec?.available && { label: 'Ham kaydı indir', icon: 'download', onSelect: () => location.assign(`/api/recordings/${it.rec!.id}/download`) },
        { separator: true },
        { label: 'Klasöre taşı', icon: 'folder', submenu: moveTargets(allFolders, { current: placementOf(it.key), onPick: (id) => moveItems([it.key], id), onNew: () => void newFolder(cwd, [it.key]) }) },
        canDelete(it) && {
          label: 'Seç',
          icon: 'check',
          onSelect: () => {
            setSelecting(true);
            setSelected(new Set([it.key]));
            lastPick.current = it.key;
          },
        },
        { separator: true },
        it.kind === 'video' && it.status === 'busy'
          ? { label: 'Hazırlamayı iptal et', icon: 'x', danger: true, onSelect: () => void api.post(`/api/jobs/${job!.id}/cancel`).then(() => toast('İptal edildi', 'ok'), toastError) }
          : { label: 'Sil', icon: 'trash', danger: true, disabled: !canDelete(it), onSelect: () => remove([it]) },
      ],
      it.title,
    );
  };

  const folderMenu = (e: React.MouseEvent, f: GalleryFolder) =>
    openMenu(
      e,
      [
        { label: 'Aç', icon: 'folder', onSelect: () => setCwd(f.id) },
        { label: 'Yeniden adlandır', icon: 'text', hint: 'F2', onSelect: () => setRenaming(f.id) },
        { label: 'İçinde yeni klasör', icon: 'plus', onSelect: () => void newFolder(f.id).then(() => setCwd(f.id)) },
        { label: 'Taşı', icon: 'move', submenu: moveTargets(allFolders, { exclude: subtree(allFolders, f.id), current: f.parentId, onPick: (id) => void folderOps.moveFolder(f.id, id) }) },
        { separator: true },
        { label: 'Klasörü sil', icon: 'trash', danger: true, onSelect: () => removeFolder(f) },
      ],
      f.name,
    );

  const backgroundMenu = (e: React.MouseEvent) => {
    // Kartların ya da klasörlerin kendi menüsü varsa o açılır.
    if ((e.target as HTMLElement).closest('.gcard, .gfolder, input, textarea')) return;
    openMenu(e, [
      { label: 'Yeni klasör', icon: 'plus', hint: '⇧N', onSelect: () => void newFolder() },
      cwd != null && { label: 'Üst klasöre çık', icon: 'undo', onSelect: () => setCwd(crumbs.length > 1 ? crumbs[crumbs.length - 2].id : null) },
      { separator: true },
      selectable.length > 0 && {
        label: selecting ? 'Tümünü seç' : 'Seç',
        icon: 'check',
        hint: selecting ? '⌘A' : undefined,
        onSelect: () => {
          setSelecting(true);
          if (selecting) setSelected(new Set(selectable.map((i) => i.key)));
        },
      },
      { label: 'Yenile', icon: 'refresh', onSelect: () => void Promise.all([onDeleted(), layout.reload()]) },
    ]);
  };

  const viewMenu = (el: HTMLElement) =>
    openMenuAt(el, [
      { label: 'Durum', disabled: true },
      ...([
        ['all', 'Tümü'],
        ['ready', 'Hazır'],
        ['busy', 'Hazırlanan'],
        ['failed', 'Hatalı'],
      ] as [Status, string][]).map(([v, l]) => ({ label: l, icon: status === v ? ('check' as const) : undefined, onSelect: () => setStatus(v) })),
      { separator: true },
      { label: 'Sırala', disabled: true },
      ...([
        ['new', 'En yeni'],
        ['old', 'En eski'],
        ['long', 'En uzun'],
        ['short', 'En kısa'],
      ] as [Sort, string][]).map(([v, l]) => ({ label: l, icon: sort === v ? ('check' as const) : undefined, onSelect: () => setSort(v) })),
    ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.shiftKey && e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        void newFolder();
        return;
      }
      if (e.key === 'Backspace' && !selecting && cwd != null && (e.metaKey || e.altKey)) {
        setCwd(crumbs.length > 1 ? crumbs[crumbs.length - 2].id : null);
        return;
      }
      if (!selecting) return;
      if (e.key === 'Escape') stopSelecting();
      else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelected(new Set(selectable.map((i) => i.key)));
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && chosen.length) {
        e.preventDefault();
        remove(chosen);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selecting, selectable, chosen, cwd, crumbs.length]);

  const dragKeys = (it: Item) => (selected.has(it.key) && chosen.length > 1 ? chosen.map((i) => i.key) : [it.key]);
  const empty = loaded && items.length === 0 && allFolders.length === 0;

  return (
    <>
      <WorkspaceHead
        guide="galeri"
        title="Galeri"
        tape={`${items.length}`}
        lead="Videoların, yayın kayıtların ve projelerin. Sağ tıkla klasör oluştur, kartları klasörlere sürükle."
        actions={
          <>
            <ChannelScopeToggle />
            <button type="button" className="btn btn-secondary" onClick={() => void newFolder()} title="Yeni klasör (Shift+N)">
              <Icon name="folder" size={16} /> Yeni klasör
            </button>
            <button type="button" className="btn btn-accent" onClick={() => navigate(sectionPath('klipler'))}>
              <Icon name="plus" size={16} /> Dikey klip üret
            </button>
          </>
        }
      />

      <div className="gallery-filters panel">
        <div className="search gallery-search">
          <Icon name="search" size={16} />
          <input className="search-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Tüm klasörlerde ara" aria-label="Galeride ara" />
        </div>
        <Segmented
          size="small"
          label="Tür"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'all', label: 'Hepsi' },
            { value: 'vertical', label: 'Dikey' },
            { value: 'horizontal', label: 'Yatay' },
            { value: 'recording', label: `Kayıtlar${counts.recording ? ` (${counts.recording})` : ''}` },
            { value: 'project', label: `Projeler${counts.project ? ` (${counts.project})` : ''}` },
          ]}
        />
        <button type="button" className={`btn btn-small ${status !== 'all' || sort !== 'new' ? 'btn-secondary' : 'btn-quiet'}`} onClick={(e) => viewMenu(e.currentTarget)} aria-haspopup="menu">
          <Icon name="more" size={14} /> {status !== 'all' ? STATUS_WORD[status] : 'Süz'} · {SORT_WORD[sort]}
        </button>
        {items.length > 0 && (
          <button
            type="button"
            className={`btn btn-small ${selecting ? 'btn-secondary' : 'btn-quiet'} gallery-select-toggle`}
            aria-pressed={selecting}
            title={selecting ? 'Seçimi bitir (Esc)' : 'Birden çok öğeyi seç: taşı ya da sil'}
            onClick={() => (selecting ? stopSelecting() : setSelecting(true))}
          >
            <Icon name={selecting ? 'x' : 'check'} size={14} /> {selecting ? 'Bitti' : 'Seç'}
          </button>
        )}
      </div>

      <nav className="gallery-crumbs" aria-label="Klasör yolu">
        {needle ? (
          <span className="muted">
            "{q.trim()}" için tüm klasörlerde {visible.length + visibleFolders.length} sonuç
          </span>
        ) : (
          <>
            <DropTarget className="crumb-drop" onDrop={onDropPayload(null)} title="Galeri'nin en üstüne taşı">
              <button type="button" className={cwd == null ? 'crumb-btn crumb-on' : 'crumb-btn'} onClick={() => setCwd(null)}>
                <Icon name="library" size={14} /> Galeri
              </button>
            </DropTarget>
            {crumbs.map((f) => (
              <span key={f.id} className="crumb-part">
                <span className="crumb-sep">›</span>
                <DropTarget className="crumb-drop" onDrop={onDropPayload(f.id)}>
                  <button type="button" className={f.id === cwd ? 'crumb-btn crumb-on' : 'crumb-btn'} onClick={() => setCwd(f.id)} onContextMenu={(e) => folderMenu(e, f)}>
                    {f.name}
                  </button>
                </DropTarget>
              </span>
            ))}
          </>
        )}
      </nav>

      <div className="gallery-area" onContextMenu={backgroundMenu}>
        {!loaded ? (
          <Loading />
        ) : empty ? (
          <div className="panel">
            <Empty
              icon="library"
              title="Galeri boş"
              action={
                <div className="row-gap">
                  <button type="button" className="btn btn-accent" onClick={() => navigate(sectionPath('klipler'))}>
                    Kliplerden başla
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={() => navigate(sectionPath('yayinlar'))}>
                    Yayın indir
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={() => navigate(sectionPath('editor'))}>
                    Editörü aç
                  </button>
                </div>
              }
            >
              Kick kliplerinden dikey video üret, bir yayın indir ya da editörde sıfırdan başla; hazırlanan her şey burada toplanır.
            </Empty>
          </div>
        ) : visible.length === 0 && visibleFolders.length === 0 ? (
          <div className="gallery-empty-folder">
            <Icon name="folder" size={28} />
            <p>{needle ? 'Aramaya uyan bir şey yok.' : cwd != null ? 'Bu klasör boş. Kartları buraya sürükleyebilir ya da sağ tıklayıp "Klasöre taşı" diyebilirsin.' : 'Bu süzgeçte bir şey yok.'}</p>
          </div>
        ) : (
          <>
            {visibleFolders.length > 0 && (
              <ul className="gallery-folders" aria-label="Klasörler">
                {visibleFolders.map((f) => (
                  <motion.li key={`f${f.id}`} layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
                    <DropTarget className="gfolder-drop" onDrop={onDropPayload(f.id)}>
                      <div
                        role="button"
                        tabIndex={0}
                        className="gfolder"
                        draggable={renaming !== f.id}
                        onDragStart={(e) => setDragPayload(e, { keys: [], folderId: f.id }, f.name)}
                        onClick={() => renaming !== f.id && setCwd(f.id)}
                        onKeyDown={(e) => {
                          if (renaming === f.id) return;
                          if (e.key === 'Enter') setCwd(f.id);
                          else if (e.key === 'F2') setRenaming(f.id);
                        }}
                        onContextMenu={(e) => folderMenu(e, f)}
                      >
                        <FolderGlyph color={f.color} />
                        <span className="gfolder-body">
                          {renaming === f.id ? (
                            <RenameInput
                              value={f.name}
                              onDone={(name) => {
                                setRenaming(null);
                                if (name && name.trim() && name.trim() !== f.name) void folderOps.rename(f.id, name);
                              }}
                            />
                          ) : (
                            <span className="gfolder-name">{f.name}</span>
                          )}
                          <span className="gfolder-meta">
                            {needle && f.parentId != null ? `${folderName(f.parentId)} içinde · ` : ''}
                            {folderCount(f.id) || 'Boş'}
                            {folderCount(f.id) ? ' öğe' : ''}
                          </span>
                        </span>
                      </div>
                    </DropTarget>
                  </motion.li>
                ))}
              </ul>
            )}
            {visible.length > 0 && (
              <ul className={`gallery-grid${selecting ? ' gallery-selecting' : ''}`}>
                {visible.map((it, i) => (
                  <motion.li key={it.key} layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: Math.min(i, 16) * 0.02 }}>
                    <GalleryCard
                      item={it}
                      progress={it.job ? progress[it.job.id] : undefined}
                      selecting={selecting}
                      selected={selected.has(it.key)}
                      where={needle ? folderName(placementOf(it.key)) : null}
                      onToggle={(range) => toggle(it, range)}
                      onPickWithModifier={() => {
                        if (!canDelete(it)) return;
                        setSelecting(true);
                        toggle(it, false);
                      }}
                      onContextMenu={(e) => itemMenu(e, it)}
                      onDragStart={(e) => {
                        const keys = dragKeys(it);
                        setDragPayload(e, { keys }, keys.length > 1 ? `${keys.length} öğe` : it.title);
                      }}
                    />
                    {!selecting && canDelete(it) && (
                      <button type="button" className="gcard-x" title={`${KIND_WORD[it.kind]} sil`} aria-label={`${it.title} — sil`} onClick={() => remove([it])}>
                        <Icon name="trash" size={14} />
                      </button>
                    )}
                    {!selecting && it.kind === 'video' && it.status === 'busy' && (
                      <button type="button" className="gcard-x" title="Hazırlamayı iptal et" aria-label={`${it.title} — iptal`} onClick={() => void api.post(`/api/jobs/${it.job!.id}/cancel`).then(() => toast('İptal edildi', 'ok'), toastError)}>
                        <Icon name="x" size={14} />
                      </button>
                    )}
                  </motion.li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <AnimatePresence>
        {selecting && (
          <motion.div className="action-bar" initial={{ y: 80, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 80, opacity: 0 }} transition={spring} role="toolbar" aria-label="Seçim işlemleri">
            <b>{chosen.length ? `${chosen.length} öğe seçildi` : 'Kartlara tıklayarak seç'}</b>
            {chosen.length < selectable.length && (
              <button type="button" className="btn btn-quiet btn-small" onClick={() => setSelected(new Set(selectable.map((i) => i.key)))}>
                Tümünü seç{selectable.length < visible.length ? ` (${selectable.length})` : ''}
              </button>
            )}
            {chosen.length > 0 && (
              <button type="button" className="btn btn-quiet btn-small" onClick={() => setSelected(new Set())}>
                Temizle
              </button>
            )}
            <button type="button" className="btn btn-quiet btn-small" onClick={stopSelecting}>
              Vazgeç
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!chosen.length}
              onClick={(e) => {
                const keys = chosen.map((i) => i.key);
                openMenuAt(e.currentTarget, moveTargets(allFolders, { current: needle ? -1 : cwd, onPick: (id) => moveItems(keys, id), onNew: () => void newFolder(cwd, keys) }), 'Klasöre taşı');
              }}
            >
              <Icon name="folder" size={16} /> Taşı
            </button>
            <button type="button" className="btn btn-danger" disabled={!chosen.length} onClick={() => remove(chosen)}>
              <Icon name="trash" size={16} /> Sil{chosen.length ? ` (${chosen.length})` : ''}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

const STATUS_WORD: Record<Status, string> = { all: 'Tümü', ready: 'Hazır', busy: 'Hazırlanan', failed: 'Hatalı' };
const SORT_WORD: Record<Sort, string> = { new: 'En yeni', old: 'En eski', long: 'En uzun', short: 'En kısa' };

/** YouTube benzeri kart: üstünde bekleyince kart büyür ve video sesli oynar; seçim modunda tıklamak seçer. */
function GalleryCard({
  item,
  progress,
  selecting,
  selected,
  where,
  onToggle,
  onPickWithModifier,
  onContextMenu,
  onDragStart,
}: {
  item: Item;
  progress?: number;
  selecting: boolean;
  selected: boolean;
  /** Aramada: öğenin bulunduğu klasör. */
  where?: string | null;
  onToggle: (range: boolean) => void;
  onPickWithModifier?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onDragStart?: (e: React.DragEvent) => void;
}) {
  const [hover, setHover] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enter = () => {
    if (!item.previewUrl || selecting) return;
    timer.current = setTimeout(() => setHover(true), 350);
  };
  const leave = () => {
    if (timer.current) clearTimeout(timer.current);
    setHover(false);
  };
  // Tarayıcı sesli otomatik oynatmaya izin vermezse sessiz dener.
  const playLoud = (v: HTMLVideoElement) => {
    v.muted = false;
    v.volume = 0.8;
    v.play().catch(() => {
      v.muted = true;
      void v.play().catch(() => {});
    });
  };
  const kindIcon: IconName = item.kind === 'recording' ? 'record' : item.kind === 'project' ? 'scissors' : item.format === 'vertical' ? 'vertical' : 'horizontal';
  const pickable = canDelete(item);
  const cls = ['gcard', `gcard-${item.format}`, hover && 'gcard-live', selecting && selected && 'gcard-on', selecting && !pickable && 'gcard-off'].filter(Boolean).join(' ');
  return (
    <a
      href={item.href}
      className={cls}
      draggable
      aria-selected={selecting ? selected : undefined}
      aria-disabled={selecting && !pickable ? true : undefined}
      onMouseEnter={enter}
      onMouseLeave={leave}
      onContextMenu={(e) => {
        leave();
        onContextMenu?.(e);
      }}
      onDragStart={(e) => {
        leave();
        onDragStart?.(e);
      }}
      onClick={(e) => {
        e.preventDefault();
        if (selecting) onToggle(e.shiftKey);
        else if ((e.metaKey || e.ctrlKey) && onPickWithModifier) onPickWithModifier();
        else navigate(item.href);
      }}
    >
      <span className="gcard-thumb">
        {selecting && pickable && (
          <span className="gcard-check" aria-hidden="true">
            <Icon name="check" size={14} />
          </span>
        )}
        {item.thumb ? <img src={item.thumb} alt="" loading="lazy" draggable={false} /> : <Icon name={kindIcon} size={28} />}
        {hover && item.previewUrl && <video className="gcard-preview" src={item.previewUrl} loop playsInline preload="none" ref={(v) => {
              if (v) playLoud(v);
            }} />}
        {item.status === 'busy' && (
          <span className="gcard-busy">
            <Spinner size={14} /> {item.statusLabel}
            {item.job && typeof progress === 'number' && <i style={{ width: `${progress}%` }} />}
          </span>
        )}
        {item.duration > 0 && <span className="clip-badge clip-badge-dur">{duration(item.duration)}</span>}
        <span className={`gcard-kind gcard-kind-${item.kind === 'video' ? item.format : item.kind}`}>
          <Icon name={kindIcon} size={12} /> {kindLabel(item)}
        </span>
      </span>
      <span className="gcard-body">
        <span className="gcard-title">{item.title}</span>
        <span className="gcard-meta">
          <span className={`status status-${item.status === 'ready' ? 'ready' : item.status === 'failed' ? 'failed' : 'busy'}`}>{item.statusLabel}</span>
          {item.channel ? ` · ${item.channel}` : ''} · {relative(item.at)}
          {where ? ` · ${where}` : ''}
        </span>
      </span>
    </a>
  );
}

/* ── Video sayfası ──────────────────────────────────────────────────────── */

export function JobStatusLine({ job, progress }: { job: Job; progress?: number }) {
  if (job.status === 'ready') {
    const publish = job.publish_status ? PUBLISH_LABELS[job.publish_status] : null;
    return (
      <span className="clip-row-meta">
        <span className="status status-ready">{publish ?? 'Hazır'}</span>
        <span>{relative(job.created_at)}</span>
      </span>
    );
  }
  if (job.status === 'failed') return <span className="status status-failed">Başarısız</span>;
  return (
    <span className="clip-row-progress">
      <span className="status status-busy">{job.status === 'queued' ? 'Sırada' : stepLabel(job.step)}</span>
      <Progress value={job.status === 'queued' ? 0 : (progress ?? null)} />
    </span>
  );
}

function VideoDetail({ job, progress, others }: { job: Job; progress?: number; others: Job[] }) {
  const horizontal = isHorizontal(job);
  const [busy, setBusy] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [compressing, setCompressing] = useState<string | null>(null);
  const canReprocess = !horizontal && (job.status === 'ready' || job.status === 'failed') && (!!job.raw_url || !!job.source_clip_id);
  const savedLayout = normalizeLayout(parseJson<{ manualLayout?: unknown }>(job.options, {}).manualLayout);
  const videoRef = useRef<HTMLVideoElement>(null);
  const tags = parseJson<string[]>(job.gen_hashtags, []);
  const platforms = parseJson<{ platform: string; status: string; url?: string }[]>(job.publish_platforms, []);
  const issues = parseJson<string[]>(job.qc_issues, []);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [job.id]);

  const act = async (label: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(label);
    try {
      await fn();
      if (done) toast(done, 'ok');
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(null);
    }
  };

  const remove = () =>
    deleteWithUndo({
      label: 'Video silindi',
      hide: () => {
        removeJobsLocally([job.id]);
        navigate(sectionPath('galeri'), true);
      },
      restore: () => {
        restoreJobLocally(job);
        navigate(sectionPath('galeri', job.id), true);
      },
      commit: () => api.del(`/api/jobs/${job.id}`),
    });

  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast('Kopyalandı', 'ok'), () => toast('Kopyalanamadı', 'error'));

  const reprocess = (manualLayout: unknown) =>
    act(
      'reprocess',
      async () => {
        await api.post(`/api/jobs/${job.id}/reprocess`, manualLayout ? { manualLayout } : {});
        setFixing(false);
        await refreshJobs();
      },
      'Yeniden üretiliyor — bitince burada yenilenir',
    );

  const compress = (p: string) =>
    act(
      `c-${p}`,
      async () => {
        setCompressing(p);
        try {
          const res = await api.post<{ downloadUrl: string }>(`/api/jobs/${job.id}/compress`, { profile: p });
          location.assign(res.downloadUrl);
        } finally {
          setCompressing(null);
        }
      },
      `${p} sürüm hazır`,
    );

  return (
    <div className="watch">
      <div className="crumb">
        <button type="button" className="link" onClick={() => navigate(sectionPath('galeri'))}>
          ← Galeri
        </button>
      </div>
      <div className="watch-grid">
        <div className="watch-main">
          <div className={horizontal ? 'stage stage-h' : 'stage stage-v watch-stage-v'}>
            {job.status === 'ready' && job.video_url ? (
              <video ref={videoRef} key={job.video_url} className="stage-video" src={job.video_url} poster={job.thumbnail_url ?? undefined} controls autoPlay playsInline preload="metadata" />
            ) : (
              <div className="stage-placeholder">
                {job.status === 'failed' ? (
                  <>
                    <Icon name="x" size={28} />
                    <p>{job.error || 'Üretim başarısız oldu'}</p>
                  </>
                ) : (
                  <>
                    <Spinner size={26} />
                    <p>{job.status === 'queued' ? 'Sırada bekliyor' : stepLabel(job.step)}</p>
                    <div className="stage-progress">
                      <Progress value={job.status === 'queued' ? 0 : (progress ?? null)} />
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <h1 className="watch-title">{jobTitle(job)}</h1>
          <p className="watch-sub">
            {SOURCE_LABELS[job.source] ?? job.source}
            {job.channel_slug ? ` · ${job.channel_slug}` : ''} · {dateTime(job.created_at)} · {horizontal ? 'Yatay 16:9' : 'Dikey 9:16'}
            {job.status === 'ready' ? ` · ${duration(job.duration)}` : ''}
            {job.file_size_bytes ? ` · ${bytes(job.file_size_bytes)}` : ''}
          </p>
          <div className="watch-actions">
            {job.status === 'ready' && (
              <>
                <button type="button" className="btn btn-accent" onClick={() => void openInEditor({ type: 'job', id: job.id }, { title: jobTitle(job) })}>
                  <Icon name="scissors" size={16} /> Editörde aç
                </button>
                <button type="button" className="btn btn-primary" onClick={() => setPublishing(true)} disabled={!!job.publish_status && job.publish_status !== 'failed'}>
                  <Icon name="share" size={16} /> {job.publish_status && job.publish_status !== 'failed' ? PUBLISH_LABELS[job.publish_status] : 'Paylaş'}
                </button>
                <a className="btn btn-secondary" href={`/api/jobs/${job.id}/download`}>
                  <Icon name="download" size={16} /> İndir
                </a>
                {job.raw_url && (
                  <a className="btn btn-secondary" href={job.raw_url} title="İşlenmemiş kaynak klibi indir">
                    <Icon name="download" size={16} /> Ham
                  </a>
                )}
                <button type="button" className="btn btn-secondary" onClick={() => void takeSnapshot('clip', job.id, videoRef.current?.currentTime ?? 0)} title="Videonun o anki karesini kaydet">
                  <Icon name="image" size={16} /> Ekran görüntüsü
                </button>
                <div className="btn-group" role="group" aria-label="Küçültülmüş indir">
                  {COMPRESS_PROFILES.map((p) => (
                    <button key={p} type="button" className="btn btn-quiet btn-small" disabled={!!busy} onClick={() => compress(p)}>
                      {busy === `c-${p}` ? <Spinner size={12} /> : p}
                    </button>
                  ))}
                  {compressing && (
                    <button type="button" className="btn btn-quiet btn-small" onClick={() => void api.post(`/api/jobs/${job.id}/compress/cancel`, { profile: compressing }).catch(toastError)}>
                      <Icon name="x" size={12} /> İptal
                    </button>
                  )}
                </div>
              </>
            )}
            {canReprocess && (
              <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => setFixing(true)} title="Yayın alanını ve kameraları (yok, bir ya da birkaç) kendin çizip videoyu yeniden ürettir">
                <Icon name="crop" size={16} /> Kadrajı düzelt
              </button>
            )}
            {job.status === 'failed' && (
              <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => act('retry', () => api.post(`/api/jobs/${job.id}/retry`).then(refreshJobs), 'Yeniden sıraya alındı')}>
                <Icon name="refresh" size={16} /> Yeniden dene
              </button>
            )}
            {isActive(job) && (
              <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => act('cancel', () => api.post(`/api/jobs/${job.id}/cancel`).then(refreshJobs), 'İptal edildi')}>
                <Icon name="x" size={16} /> İptal et
              </button>
            )}
            <button type="button" className="btn btn-quiet stage-delete" onClick={remove} disabled={isActive(job)}>
              <Icon name="trash" size={16} /> Sil
            </button>
          </div>

          {job.viral_reason && !/LLM/i.test(job.viral_reason) && <p className="inspector-note">{job.viral_reason}</p>}
          {job.qc_verdict === 'broken' && <p className="notice-box">Otomatik kontrol bir sorun buldu{issues.length ? `: ${issues.join(', ')}` : ''}. Paylaşmadan önce izle.</p>}
          {job.gen_description && (
            <section className="copy-block">
              <header>
                <h3>Açıklama</h3>
                <button type="button" className="link" onClick={() => copy(job.gen_description!)}>
                  Kopyala
                </button>
              </header>
              <p>{job.gen_description}</p>
            </section>
          )}
          {tags.length > 0 && (
            <section className="copy-block">
              <header>
                <h3>Etiketler</h3>
                <button type="button" className="link" onClick={() => copy(tags.map((t) => `#${t}`).join(' '))}>
                  Kopyala
                </button>
              </header>
              <p className="tags">
                {tags.map((t) => (
                  <span key={t} className="tag">
                    #{t}
                  </span>
                ))}
              </p>
            </section>
          )}
          {platforms.length > 0 && (
            <section className="copy-block">
              <header>
                <h3>Paylaşım</h3>
                {job.scheduled_for && <span className="muted">{dateTime(job.scheduled_for)}</span>}
              </header>
              <ul className="platform-list">
                {platforms.map((p) => (
                  <li key={p.platform}>
                    <span className={`platform-badge platform-${p.platform}`}>{platformLabel(p.platform).slice(0, 2)}</span>
                    <span>{platformLabel(p.platform)}</span>
                    <span className="muted">{PUBLISH_LABELS[p.status] ?? p.status}</span>
                    {p.url && (
                      <a className="link" href={p.url} target="_blank" rel="noreferrer">
                        Aç
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <aside className="watch-side" aria-label="Diğer videolar">
          <h2 className="section-title">Diğer videolar</h2>
          <ul className="watch-list">
            {others.slice(0, 30).map((j) => (
              <li key={j.id}>
                <button type="button" className="clip-row" onClick={() => navigate(sectionPath('galeri', j.id))}>
                  <span className={isHorizontal(j) ? 'clip-row-thumb clip-row-thumb-h' : 'clip-row-thumb'}>
                    {j.thumbnail_url ? <img src={j.thumbnail_url} alt="" loading="lazy" /> : <Icon name={isHorizontal(j) ? 'horizontal' : 'vertical'} />}
                    {j.status === 'ready' && <span className="clip-row-dur">{duration(j.duration)}</span>}
                  </span>
                  <span className="clip-row-body">
                    <span className="clip-row-title">{jobTitle(j)}</span>
                    <JobStatusLine job={j} />
                  </span>
                </button>
              </li>
            ))}
            {!others.length && <li className="muted pad">Başka video yok.</li>}
          </ul>
        </aside>
      </div>
      <PublishDialog job={publishing ? job : null} onClose={() => setPublishing(false)} onDone={() => void refreshJobs()} />
      <AlignDialog
        open={fixing}
        frames={[{ id: String(job.id), title: jobTitle(job), imageUrl: job.raw_url ? `/api/jobs/${job.id}/raw-frame?t=${job.created_at}` : job.thumbnail_url }]}
        initial={savedLayout}
        submitting={busy === 'reprocess'}
        onClose={() => setFixing(false)}
        onSubmit={(layout) => void reprocess(layout)}
        title="Kadrajı düzelt ve yeniden üret"
        submitLabel="Bu kadrajla yeniden üret"
        lead={
          <>
            Ham kare üzerinde <b>Yayın alanı</b>nı ve istediğin kadar <b>Kamera</b> kutusunu yerleştir: kamera yoksa tek kare, bir kamera üstte, birden çoğu üst bantta yan yana. Video bu kadrajla baştan üretilir; eski video üzerine yazılır.
          </>
        }
      />
    </div>
  );
}

/* ── Yayın kaydı sayfası ────────────────────────────────────────────────── */

function RecordingDetail({ rec, others, onChange }: { rec: Recording; others: Recording[]; onChange: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [showFinal, setShowFinal] = useState(false);
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [rec.id]);
  const src = rec.final_available && showFinal ? `/api/recordings/${rec.id}/stream?final=1` : rec.available ? `/api/recordings/${rec.id}/stream` : null;
  const remove = () =>
    deleteWithUndo({
      label: 'Kayıt silindi',
      hide: () => navigate(sectionPath('galeri'), true),
      restore: () => {
        onChange();
        navigate(sectionPath('galeri', `k${rec.id}`), true);
      },
      commit: () => api.del(`/api/recordings/${rec.id}`),
      done: onChange,
    });

  return (
    <div className="watch">
      <div className="crumb">
        <button type="button" className="link" onClick={() => navigate(sectionPath('galeri'))}>
          ← Galeri
        </button>
      </div>
      <div className="watch-grid">
        <div className="watch-main">
          <div className="stage stage-h">
            {src ? (
              <video ref={videoRef} key={src} className="stage-video" src={src} controls playsInline preload="metadata" />
            ) : (
              <div className="stage-placeholder">
                <Icon name="record" size={28} />
                <p>{rec.status === 'recording' ? 'Kayıt sürüyor' : rec.status === 'processing' ? 'Düzenleme sürüyor' : rec.error || 'Kayıt dosyası yok'}</p>
              </div>
            )}
          </div>
          <h1 className="watch-title">{rec.title || `${rec.channel_slug} yayın kaydı`}</h1>
          <p className="watch-sub">
            Yayın kaydı · {rec.channel_slug} · {dateTime(rec.started_at)} · {duration(rec.duration_sec)} · {bytes(rec.file_size)} · <span className={`status status-${rec.status === 'ready' ? 'ready' : rec.status === 'failed' ? 'failed' : 'busy'}`}>{REC_STATUS[rec.status]}</span>
          </p>
          <div className="watch-actions">
            <button type="button" className="btn btn-accent" disabled={!rec.available} onClick={() => void openInEditor({ type: 'recording', id: rec.id }, { title: rec.title || `${rec.channel_slug} yayını` })}>
              <Icon name="scissors" size={16} /> Editörde aç
            </button>
            {rec.available && (
              <a className="btn btn-secondary" href={`/api/recordings/${rec.id}/download`}>
                <Icon name="download" size={16} /> Ham kaydı indir
              </a>
            )}
            {rec.final_available && (
              <>
                <a className="btn btn-secondary" href={`/api/recordings/${rec.id}/download?final=1`}>
                  <Icon name="download" size={16} /> Hazır videoyu indir
                </a>
                <button type="button" className="btn btn-quiet btn-small" onClick={() => setShowFinal((v) => !v)}>
                  {showFinal ? 'Ham kaydı göster' : 'Hazır videoyu göster'}
                </button>
              </>
            )}
            {rec.available && (
              <button type="button" className="btn btn-secondary" onClick={() => void takeSnapshot('recording', rec.id, videoRef.current?.currentTime ?? 0)}>
                <Icon name="image" size={16} /> Ekran görüntüsü
              </button>
            )}
            <button type="button" className="btn btn-quiet stage-delete" onClick={remove} disabled={rec.status === 'recording' || rec.status === 'processing'}>
              <Icon name="trash" size={16} /> Sil
            </button>
          </div>
          <div className="rec-panels">
            <OutputPanel rec={rec} onChange={onChange} />
            <YoutubePanel rec={rec} onChange={onChange} />
          </div>
        </div>
        <aside className="watch-side" aria-label="Diğer kayıtlar">
          <h2 className="section-title">Diğer kayıtlar</h2>
          <ul className="watch-list">
            {others.slice(0, 30).map((r) => (
              <li key={r.id}>
                <button type="button" className="clip-row" onClick={() => navigate(sectionPath('galeri', `k${r.id}`))}>
                  <span className="clip-row-thumb clip-row-thumb-h">
                    <Icon name="record" />
                    {r.duration_sec > 0 && <span className="clip-row-dur">{duration(r.duration_sec)}</span>}
                  </span>
                  <span className="clip-row-body">
                    <span className="clip-row-title">{r.title || `${r.channel_slug} yayını`}</span>
                    <span className="clip-row-meta">
                      <span className={`status status-${r.status === 'ready' ? 'ready' : r.status === 'failed' ? 'failed' : 'busy'}`}>{REC_STATUS[r.status]}</span>
                      <span>{dateTime(r.started_at)}</span>
                    </span>
                  </span>
                </button>
              </li>
            ))}
            {!others.length && <li className="muted pad">Başka kayıt yok.</li>}
          </ul>
        </aside>
      </div>
    </div>
  );
}

function OutputPanel({ rec, onChange }: { rec: Recording; onChange: () => void }) {
  const [compress, setCompress] = useState<{ profile: string; percent: number | null; ready: boolean } | null>(null);
  useSocketEvent<{ clipId: string; profil: string; percent: number }>('clipcompress:progress', (e) => {
    if (e.clipId === `rec-${rec.id}`) setCompress({ profile: e.profil, percent: e.percent, ready: false });
  });
  useSocketEvent<{ clipId: string; profil: string }>('clipcompress:done', (e) => {
    if (e.clipId === `rec-${rec.id}`) setCompress({ profile: e.profil, percent: 100, ready: true });
  });
  useSocketEvent<{ clipId: string; error: string }>('clipcompress:failed', (e) => {
    if (e.clipId === `rec-${rec.id}`) {
      setCompress(null);
      toast(e.error || 'Sıkıştırma başarısız', 'error');
    }
  });
  const finalBusy = rec.final_status === 'processing';
  const cancelCompress = () => {
    if (!compress) return;
    api.post(`/api/recordings/${rec.id}/compress/cancel`, { profile: compress.profile }).then(() => setCompress(null), toastError);
  };
  return (
    <section className="panel">
      <h2 className="panel-title">Paylaşıma hazır video</h2>
      <p className="panel-sub">Kaydın açılış/kapanış videosu ve logo eklenmiş, boyutu küçültülmüş hali. Ayarları Ayarlar › Video ve marka'da.</p>
      <dl className="facts">
        <div>
          <dt>Ham kayıt</dt>
          <dd>
            {bytes(rec.file_size)} · {rec.quality ?? '—'}
          </dd>
        </div>
        <div>
          <dt>Paylaşıma hazır</dt>
          <dd>{rec.final_status ? `${FINAL[rec.final_status] ?? rec.final_status}${rec.final_size ? ` · ${bytes(rec.final_size)}` : ''}` : 'Henüz hazırlanmadı'}</dd>
        </div>
      </dl>
      {finalBusy && <Progress value={rec.final_percent} label="Hazırlanıyor" />}
      {rec.final_error && <p className="field-error">{rec.final_error}</p>}
      <div className="row-gap pad-top">
        {finalBusy ? (
          <button type="button" className="btn btn-quiet" onClick={() => api.post(`/api/recordings/${rec.id}/final/cancel`).then(onChange, toastError)}>
            İptal
          </button>
        ) : (
          <button type="button" className="btn btn-secondary" disabled={!rec.available} onClick={() => api.post(`/api/recordings/${rec.id}/final`).then(onChange, toastError)}>
            <Icon name="refresh" size={14} /> {rec.final_status ? 'Yeniden hazırla' : 'Paylaşıma hazırla'}
          </button>
        )}
      </div>
      {rec.available && (
        <div className="pad-top">
          {compress && !compress.ready ? (
            <div className="stack-s">
              <div className="row-gap">
                <span className="muted">{compress.profile} sürüm hazırlanıyor{compress.percent !== null ? ` · %${compress.percent}` : ''}</span>
                <button type="button" className="btn btn-quiet btn-small" onClick={cancelCompress}>
                  <Icon name="x" size={12} /> İptal
                </button>
              </div>
              <Progress value={compress.percent} />
            </div>
          ) : compress?.ready ? (
            <a className="btn btn-secondary btn-small" href={`/api/recordings/${rec.id}/compress/download?profile=${compress.profile}`}>
              <Icon name="download" size={14} /> {compress.profile} sürümü indir
            </a>
          ) : (
            <div className="btn-group" role="group" aria-label="Küçültülmüş sürüm">
              {COMPRESS_PROFILES.map((p) => (
                <button key={p} type="button" className="btn btn-quiet btn-small" onClick={() => api.post(`/api/recordings/${rec.id}/compress`, { profile: p }).then(() => setCompress({ profile: p, percent: 0, ready: false }), toastError)}>
                  {p} küçült
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const YT_STATUS: Record<string, string> = { uploading: 'Yükleniyor', draft: 'Taslak hazır', publishing: 'Gönderiliyor', published: "YouTube'da yayında", failed: 'Başarısız' };

function YoutubePanel({ rec, onChange }: { rec: Recording; onChange: () => void }) {
  const [zernio, setZernio] = useState<ZernioSummary | null>(null);
  const [accountId, setAccountId] = useState('');
  const [title, setTitle] = useState(rec.publish_title || rec.title || '');
  const [description, setDescription] = useState(rec.publish_content ?? '');
  const [visibility, setVisibility] = useState<'public' | 'unlisted' | 'private'>(rec.publish_visibility ?? 'unlisted');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .get<ZernioSummary>('/api/zernio')
      .then((z) => {
        setZernio(z);
        setAccountId(z.accounts.find((a) => a.platform === 'youtube')?.id ?? '');
      })
      .catch(() => {});
  }, []);
  const youtube = zernio?.accounts.filter((a) => a.platform === 'youtube') ?? [];
  const call = (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    fn()
      .then(() => {
        toast(done, 'ok');
        onChange();
      }, toastError)
      .finally(() => setBusy(false));
  };
  return (
    <section className="panel">
      <h2 className="panel-title">YouTube'a gönder</h2>
      {!zernio ? (
        <Spinner />
      ) : !zernio.connected ? (
        <button type="button" className="link" onClick={() => navigate(sectionPath('paylasim'))}>
          Zernio hesabını bağla
        </button>
      ) : !youtube.length ? (
        <p className="muted">Zernio profilinde bağlı YouTube hesabı yok.</p>
      ) : rec.publish_status && rec.publish_status !== 'failed' ? (
        <div className="stack-s">
          <p>
            <span className="status status-ready">{YT_STATUS[rec.publish_status] ?? rec.publish_status}</span>
          </p>
          {rec.publish_url && (
            <a className="link" href={rec.publish_url} target="_blank" rel="noreferrer">
              Videoyu aç
            </a>
          )}
          <div className="row-gap">
            {rec.publish_status === 'draft' && (
              <>
                <button type="button" className="btn btn-accent btn-small" disabled={busy} onClick={() => call(() => api.post(`/api/recordings/${rec.id}/youtube/send`), 'Gönderildi')}>
                  Yayınla
                </button>
                <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={() => call(() => api.del(`/api/recordings/${rec.id}/youtube/draft`), 'Taslak silindi')}>
                  Taslağı sil
                </button>
              </>
            )}
            <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={() => call(() => api.get(`/api/recordings/${rec.id}/youtube/status`), 'Durum güncellendi')}>
              Durumu yenile
            </button>
          </div>
        </div>
      ) : (
        <div className="stack-s">
          {rec.publish_error && <p className="field-error">{rec.publish_error}</p>}
          <Field label="Hesap" htmlFor="yt-acc">
            <select id="yt-acc" className="input" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {youtube.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.displayName}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Başlık" htmlFor="yt-title">
            <input id="yt-title" className="input" maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Açıklama" htmlFor="yt-desc">
            <textarea id="yt-desc" className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <Segmented
            label="Görünürlük"
            value={visibility}
            onChange={setVisibility}
            options={[
              { value: 'unlisted', label: 'Liste dışı' },
              { value: 'private', label: 'Özel' },
              { value: 'public', label: 'Herkese açık' },
            ]}
          />
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy || !rec.final_available || !title.trim()}
            title={rec.final_available ? undefined : 'Önce kaydı paylaşıma hazırla'}
            onClick={() => call(() => api.post(`/api/recordings/${rec.id}/youtube/draft`, { accountId, title, content: description, visibility }), 'Taslak yükleniyor')}
          >
            <Icon name="upload" size={14} /> Taslak olarak yükle
          </button>
        </div>
      )}
    </section>
  );
}

