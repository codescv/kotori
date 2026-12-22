/** Import an anime folder (desktop path browser or Android directory picker). */
import { useEffect, useRef, useState } from 'react';
import { useRouteStore } from '../../app/routes';
import { PathBrowser } from '../../components/PathBrowser';
import { Button } from '../../components/m3/Button';
import { cx } from '../../components/m3/cx';
import { Dialog } from '../../components/m3/Dialog';
import { Icon } from '../../components/m3/Icon';
import { LinearProgress } from '../../components/m3/Progress';
import { TextField } from '../../components/m3/TextField';
import { useHost } from '../../host/HostContext';
import { useLocale, useT } from '../../i18n';
import { searchAniListMediaList, type AniListMediaInfo } from '../downloads/anilist';
import { useAnimeStore } from './useAnimeStore';

export function ImportSeriesDialog({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
  const host = useHost();
  const t = useT();
  const locale = useLocale();
  const openAnime = useRouteStore((s) => s.openAnime);
  const [path, setPath] = useState('');
  const [title, setTitle] = useState('');
  const [candidates, setCandidates] = useState<readonly AniListMediaInfo[]>([]);
  const [selectedMedia, setSelectedMedia] = useState<AniListMediaInfo | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  // Synchronous in-flight lock (see ImportVolumeDialog): blocks same-frame double submits.
  const busyRef = useRef(false);

  const queryTerm = title.trim() || path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';

  useEffect(() => {
    if (!open) {
      setSelectedMedia(undefined);
      setCandidates([]);
      return;
    }
    const q = queryTerm.trim();
    if (!q) {
      setCandidates([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchAniListMediaList(q, 4).then((list) => {
        if (!cancelled) {
          setCandidates(list.filter((c) => c.id < 900000));
        }
      });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, queryTerm]);

  const displayedCandidates =
    selectedMedia && !candidates.some((c) => c.id === selectedMedia.id) ? [selectedMedia, ...candidates] : candidates;

  const submit = async (): Promise<void> => {
    if (!path || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const series = await host.anime.importSeries({
        path,
        ...(title.trim() ? { titleOverride: title.trim() } : {}),
        ...(selectedMedia
          ? {
              anilistId: selectedMedia.id,
              ...(selectedMedia.coverUrl ? { coverUrl: selectedMedia.coverUrl } : {}),
            }
          : {}),
      });
      await useAnimeStore.getState().invalidate(host);
      onClose();
      setPath('');
      setTitle('');
      setSelectedMedia(undefined);
      setCandidates([]);
      openAnime({ kind: 'series', seriesId: series.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const close = (): void => {
    if (busyRef.current) return;
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={t('anime.import.title')}
      icon="folder"
      wide
      data-testid="anime-import-dialog"
      actions={
        <>
          <Button variant="text" onClick={close} disabled={busy} data-testid="anime-import-cancel-btn">
            {t('common.cancel')}
          </Button>
          <Button disabled={!path || busy} aria-busy={busy || undefined} data-testid="anime-import-confirm-btn" onClick={() => void submit()}>
            {t('common.import')}
          </Button>
        </>
      }
    >
      <PathBrowser value={path} onChange={setPath} select="dir" />
      <TextField label={t('anime.import.titleOverride')} value={title} onValueChange={setTitle} />
      {Boolean(queryTerm.trim()) && (
        <div className="k-anilist-picker" data-testid="import-anilist-candidates">
          <div className="k-label-medium k-muted">{t('anime.import.anilistMatchHeader')}</div>
          <div className="k-anilist-candidates" role="radiogroup" aria-label={t('anime.import.anilistMatchAria')}>
            <button
              type="button"
              role="radio"
              aria-checked={selectedMedia === undefined}
              className={cx('k-anilist-candidate', selectedMedia === undefined && 'is-selected')}
              data-testid="import-anilist-none"
              onClick={() => setSelectedMedia(undefined)}
            >
              <div className="k-anilist-candidate__thumb k-anilist-candidate__thumb--none">
                <Icon name="folder" size={20} />
              </div>
              <div className="k-anilist-candidate__body">
                <span className="k-title-small">{t('anime.import.noAnilistTitle')}</span>
                <span className="k-body-small k-muted">{t('anime.import.noAnilistHint')}</span>
              </div>
            </button>
            {displayedCandidates.map((c) => {
              const primaryTitle = c.nativeTitle ?? (locale === 'zh-CN' ? c.chineseTitle : c.englishTitle) ?? c.romajiTitle ?? `#${c.id}`;
              const sub = [locale === 'zh-CN' ? c.chineseTitle : undefined, c.romajiTitle, c.englishTitle, c.seasonYear ? String(c.seasonYear) : undefined]
                .filter((x, i, a): x is string => Boolean(x) && x !== primaryTitle && a.indexOf(x) === i)
                .join(' · ');
              const selected = selectedMedia?.id === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={cx('k-anilist-candidate', selected && 'is-selected')}
                  data-testid={`import-anilist-candidate-${c.id}`}
                  onClick={() => {
                    setSelectedMedia(c);
                    if (!title.trim()) {
                      setTitle(primaryTitle);
                    }
                  }}
                >
                  {c.coverUrl ? (
                    <img className="k-anilist-candidate__thumb" src={c.coverUrl} alt="" loading="lazy" />
                  ) : (
                    <div className="k-anilist-candidate__thumb k-anilist-candidate__thumb--none">
                      <Icon name="movie" size={20} />
                    </div>
                  )}
                  <div className="k-anilist-candidate__body">
                    <span className="k-title-small" lang="ja">
                      {primaryTitle}
                    </span>
                    {sub && <span className="k-body-small k-muted">{sub}</span>}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {busy && <LinearProgress />}
      {error && <p className="k-error-text">{error}</p>}
    </Dialog>
  );
}
