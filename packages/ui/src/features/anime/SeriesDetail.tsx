/** Series detail: Fushi-style hero with cover, synopsis & metadata, actions (edit · rescan · auto Jimaku · remove) and the episode list. */
import { useEffect, useRef, useState } from 'react';
import type { AnimeEpisode } from '@kotori/core';
import { useRouteStore } from '../../app/routes';
import { Button } from '../../components/m3/Button';
import { Dialog } from '../../components/m3/Dialog';
import { Icon } from '../../components/m3/Icon';
import { IconButton } from '../../components/m3/IconButton';
import { List, ListItem } from '../../components/m3/List';
import { CircularProgress, LinearProgress } from '../../components/m3/Progress';
import { Switch } from '../../components/m3/Switch';
import { useHost } from '../../host/HostContext';
import { useLocale, useT, type MessageKey } from '../../i18n';
import { formatAnimeEpisodeTitle, formatAnimeSeriesTitle, formatClock } from '../../lib/cues';
import { showSnackbar } from '../../stores/snackbar';
import { fetchAniListByIds, fetchAniListBySearch, getAniListDescription, type AniListMediaInfo } from '../downloads/anilist';
import { CacheExplainButton } from '../ai-cache/CacheExplainButton';
import { useAiCacheStore, type AiCacheTarget } from '../ai-cache/useAiCacheStore';
import { EditSeriesDialog } from './EditSeriesDialog';
import { useAnimeStore } from './useAnimeStore';
import './player/player.css';

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  FINISHED: 'anime.status.FINISHED',
  RELEASING: 'anime.status.RELEASING',
  NOT_YET_RELEASED: 'anime.status.NOT_YET_RELEASED',
};

export function SeriesDetail({ seriesId }: { readonly seriesId: string }) {
  const host = useHost();
  const t = useT();
  const locale = useLocale();
  const openAnime = useRouteStore((s) => s.openAnime);
  const series = useAnimeStore((s) => s.series?.find((x) => x.id === seriesId));
  const episodes = useAnimeStore((s) => s.episodes[seriesId]);
  const loadEpisodes = useAnimeStore((s) => s.loadEpisodes);
  const autoJimakuFetching = useAnimeStore((s) => s.autoJimakuPending.has(seriesId));
  const [aniMeta, setAniMeta] = useState<AniListMediaInfo | undefined>();
  const [suggestedMeta, setSuggestedMeta] = useState<AniListMediaInfo | undefined>();
  const [dismissedSuggestion, setDismissedSuggestion] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AnimeEpisode | undefined>();
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [deletingEpisode, setDeletingEpisode] = useState(false);
  const removingRef = useRef(false);
  // Synchronous ownership-checked lock: prevents same-frame double clicks on confirm from deleting twice.
  const deletingEpisodeOpRef = useRef<object | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    removingRef.current = false;
    deletingEpisodeOpRef.current = null;
    setEditOpen(false);
    setDismissedSuggestion(false);
    setDeleteTarget(undefined);
    setDeleteFiles(false);
    setDeletingEpisode(false);
  }, [seriesId]);

  useEffect(() => {
    if (removingRef.current) return;
    void loadEpisodes(host, seriesId);
  }, [host, seriesId, loadEpisodes]);

  useEffect(() => {
    if (!series) {
      setAniMeta(undefined);
      setSuggestedMeta(undefined);
      return;
    }
    let cancelled = false;
    void (async () => {
      if (series.anilistId !== undefined) {
        setSuggestedMeta(undefined);
        const byId = await fetchAniListByIds([series.anilistId]);
        const hit = byId.get(series.anilistId);
        if (!cancelled) {
          setAniMeta(hit);
        }
        return;
      }
      setAniMeta(undefined);
      const hit = await fetchAniListBySearch(series.title);
      if (!cancelled) {
        setSuggestedMeta(hit && hit.id < 900000 ? hit : undefined);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [series]);

  const coverUrl = series?.coverUrl ?? aniMeta?.coverUrl;
  const displaySeriesTitle = formatAnimeSeriesTitle(series, aniMeta);
  const subTitles = series
    ? [locale === 'zh-CN' ? aniMeta?.chineseTitle : undefined, aniMeta?.nativeTitle, aniMeta?.romajiTitle, aniMeta?.englishTitle]
        .filter((x, i, a): x is string => Boolean(x) && x !== displaySeriesTitle && a.indexOf(x) === i)
        .join(' · ')
    : '';
  const suggestedTitle = suggestedMeta
    ? (suggestedMeta.nativeTitle ?? (locale === 'zh-CN' ? suggestedMeta.chineseTitle : suggestedMeta.englishTitle) ?? suggestedMeta.romajiTitle ?? '')
    : '';
  const aniDescription = aniMeta ? getAniListDescription(aniMeta, locale) : undefined;

  const confirmSuggestedAniList = async (): Promise<void> => {
    if (!series || !suggestedMeta) return;
    try {
      await host.anime.updateSeries(series.id, {
        anilistId: suggestedMeta.id,
        ...(suggestedMeta.coverUrl ? { coverUrl: suggestedMeta.coverUrl } : {}),
      });
      await useAnimeStore.getState().invalidate(host);
      showSnackbar(t('anime.series.linkedAnilist'));
    } catch (e) {
      showSnackbar(errMsg(e), { tone: 'error' });
    }
  };

  const episodeCacheTarget = (ep: NonNullable<typeof episodes>[number]): AiCacheTarget => ({
    kind: 'anime',
    episodeId: ep.id,
    title: ep.parsedName.episode !== undefined ? `${displaySeriesTitle || ep.parsedName.title} #${ep.parsedName.episode}` : formatAnimeEpisodeTitle(ep, displaySeriesTitle, t),
  });

  /** 「缓存全季解读」: queue every episode (run one after another; cached lines are skipped at 0 tokens). */
  const cacheWholeSeason = (): void => {
    if (!episodes || episodes.length === 0) return;
    const store = useAiCacheStore.getState();
    for (const ep of episodes) store.start(host, episodeCacheTarget(ep));
    showSnackbar(t('aiCache.seasonQueued', { count: episodes.length }));
  };

  const handleAutoJimaku = async (): Promise<void> => {
    try {
      const tasks = await useAnimeStore.getState().autoFetchJimaku(host, seriesId);
      if (tasks === undefined) return;
      showSnackbar(t('anime.series.autoJimakuStarted', { count: tasks.length }));
    } catch (e: unknown) {
      showSnackbar(errMsg(e), { tone: 'error' });
    }
  };

  const handleRemoveSeries = async (): Promise<void> => {
    if (removingRef.current) return;
    removingRef.current = true;
    useAnimeStore.getState().forgetSeries(seriesId);
    openAnime({ kind: 'library' });
    useRouteStore.getState().pruneAnimeSeries(seriesId);
    try {
      await host.anime.removeSeries(seriesId);
    } catch (e: unknown) {
      removingRef.current = false;
      void useAnimeStore.getState().invalidate(host);
      showSnackbar(errMsg(e), { tone: 'error' });
    }
  };

  const closeDeleteEpisodeDialog = (): void => {
    if (deletingEpisodeOpRef.current) return;
    setDeleteTarget(undefined);
    setDeleteFiles(false);
  };

  const handleConfirmDeleteEpisode = async (): Promise<void> => {
    if (!deleteTarget || deletingEpisodeOpRef.current) return;
    const op = {};
    deletingEpisodeOpRef.current = op;
    const target = deleteTarget;
    const removeFiles = deleteFiles;
    setDeletingEpisode(true);
    try {
      const epTitle = formatAnimeEpisodeTitle(target, displaySeriesTitle, t);
      const cacheKey = `anime:${target.id}`;
      useAiCacheStore.getState().cancel(cacheKey);
      useAiCacheStore.getState().dismiss(cacheKey);
      await host.anime.removeEpisode(target.id, removeFiles);
      useAnimeStore.getState().forgetEpisode(seriesId, target.id);
      useRouteStore.getState().pruneAnimeEpisode(target.id);
      if (mountedRef.current && deletingEpisodeOpRef.current === op) {
        setDeleteTarget(undefined);
        setDeleteFiles(false);
      }
      void useAnimeStore.getState().invalidate(host);
      showSnackbar(
        removeFiles
          ? t('anime.episode.deletedWithFiles', { title: epTitle })
          : t('anime.episode.deleted', { title: epTitle }),
      );
    } catch (e: unknown) {
      void useAnimeStore.getState().invalidate(host);
      showSnackbar(errMsg(e), { tone: 'error' });
    } finally {
      if (deletingEpisodeOpRef.current === op) {
        deletingEpisodeOpRef.current = null;
        if (mountedRef.current) setDeletingEpisode(false);
      }
    }
  };

  const deleteTargetTitle = deleteTarget ? formatAnimeEpisodeTitle(deleteTarget, displaySeriesTitle, t) : '';
  const deleteTargetExternalSubs = deleteTarget
    ? deleteTarget.subtitleTracks.filter((tr) => tr.origin === 'external' && Boolean(tr.filePath))
    : [];
  const deleteTargetSubFileCount = deleteTargetExternalSubs.length;
  const deleteTargetExternalSubNames = deleteTargetExternalSubs
    .map((tr) => tr.filePath?.split(/[\\/]/).pop() ?? tr.label)
    .filter((name, i, arr) => Boolean(name) && arr.indexOf(name) === i);

  return (
    <div className="k-page">
      <header className="k-page__header">
        <IconButton icon="back" label={t('common.back')} onClick={() => useRouteStore.getState().goBack()} />
      </header>
      {series && series.anilistId === undefined && suggestedMeta && !dismissedSuggestion && (
        <div className="k-anilist-banner" data-testid="anilist-confirm-banner">
          <span className="k-anilist-banner__text" lang="ja">
            {t('anime.series.candidateDetected', { title: suggestedTitle })}
          </span>
          <div className="k-anilist-banner__actions">
            <Button variant="tonal" onClick={() => void confirmSuggestedAniList()} data-testid="anilist-confirm-accept-btn">
              {t('anime.series.confirmLink')}
            </Button>
            <Button variant="outlined" onClick={() => setEditOpen(true)}>
              {t('anime.series.editInfo')}
            </Button>
            <Button variant="text" onClick={() => setDismissedSuggestion(true)} data-testid="anilist-confirm-dismiss-btn">
              {t('anime.series.ignore')}
            </Button>
          </div>
        </div>
      )}
      {series && (
        <section className="k-series-hero">
          {coverUrl ? (
            <img className="k-series-hero__cover" src={coverUrl} alt="" />
          ) : (
            <div className="k-series-hero__cover k-series-card__cover--placeholder">
              <Icon name="movie" size={40} />
            </div>
          )}
          <div className="k-series-hero__text">
            <h1 className="k-headline-small" lang="ja">
              {displaySeriesTitle}
            </h1>
            {subTitles && <div className="k-body-medium k-muted">{subTitles}</div>}
            <div className="k-series-card__badges">
              {aniMeta?.score !== undefined && <span className="k-tag k-tag--tone">★ {aniMeta.score}%</span>}
              {aniMeta?.format && <span className="k-tag">{aniMeta.format}</span>}
              {aniMeta?.seasonYear && <span className="k-tag k-tag--muted">{aniMeta.seasonYear}</span>}
              <span className="k-tag">{t('anime.library.episodes', { count: series.episodeCount })}</span>
              {aniMeta?.studios?.[0] && <span className="k-tag k-tag--muted">{aniMeta.studios.join(' / ')}</span>}
              {aniMeta?.status && (
                <span className="k-tag k-tag--muted">
                  {STATUS_KEYS[aniMeta.status] ? t(STATUS_KEYS[aniMeta.status]!) : aniMeta.status}
                </span>
              )}
            </div>
            {aniMeta?.genres && aniMeta.genres.length > 0 && (
              <div className="k-series-card__badges">
                {aniMeta.genres.map((g) => (
                  <span key={g} className="k-tag k-tag--muted">
                    {g}
                  </span>
                ))}
              </div>
            )}
            {aniDescription && (
              <div>
                <p className={`k-series-hero__desc ${descExpanded ? '' : 'k-series-hero__desc--clamped'}`}>
                  {aniDescription}
                </p>
                {aniDescription.length > 100 && (
                  <button
                    type="button"
                    className="k-series-hero__expand"
                    onClick={() => setDescExpanded((v) => !v)}
                  >
                    {descExpanded ? t('anime.descCollapse') : t('anime.descExpand')}
                  </button>
                )}
              </div>
            )}
            <span className="k-body-small k-muted">{series.sourcePath}</span>
          </div>
          <div className="k-row k-series-hero__actions" data-testid="series-hero-actions">
            <Button variant="tonal" icon="edit" onClick={() => setEditOpen(true)} data-testid="edit-series-btn">
              {t('anime.series.editInfo')}
            </Button>
            <Button
              variant="tonal"
              icon="refresh"
              onClick={() =>
                void host.anime
                  .rescanSeries(seriesId)
                  .then(() => useAnimeStore.getState().invalidate(host))
                  .catch((e: unknown) => showSnackbar(errMsg(e), { tone: 'error' }))
              }
            >
              {t('anime.series.rescan')}
            </Button>
            <Button
              variant="tonal"
              icon="cloud"
              disabled={autoJimakuFetching}
              aria-busy={autoJimakuFetching || undefined}
              data-testid="series-auto-jimaku-btn"
              onClick={() => void handleAutoJimaku()}
            >
              {autoJimakuFetching ? t('anime.series.autoJimakuFetching') : t('anime.series.autoJimaku')}
            </Button>
            <Button variant="tonal" icon="cacheAi" onClick={cacheWholeSeason} disabled={!episodes || episodes.length === 0} title={t('aiCache.tooltip')} data-testid="series-cache-explain-all">
              {t('aiCache.actionSeason')}
            </Button>
            <Button variant="text" icon="delete" onClick={() => void handleRemoveSeries()} data-testid="remove-series-btn">
              {t('anime.series.remove')}
            </Button>
          </div>
        </section>
      )}
      {series && <EditSeriesDialog open={editOpen} series={series} onClose={() => setEditOpen(false)} />}
      <Dialog
        open={deleteTarget !== undefined}
        onClose={closeDeleteEpisodeDialog}
        title={t('anime.episode.deleteTitle')}
        icon="delete"
        data-testid="delete-episode-dialog"
        actions={
          <>
            <Button
              variant="text"
              disabled={deletingEpisode}
              onClick={closeDeleteEpisodeDialog}
              data-testid="delete-episode-cancel-btn"
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="filled"
              icon="delete"
              disabled={deletingEpisode}
              aria-busy={deletingEpisode || undefined}
              onClick={() => void handleConfirmDeleteEpisode()}
              data-testid="delete-episode-confirm-btn"
            >
              {deletingEpisode
                ? t('anime.episode.deleting')
                : deleteFiles
                  ? t('anime.episode.deleteFilesConfirm')
                  : t('common.delete')}
            </Button>
          </>
        }
      >
        {deleteTarget && (
          <div className="k-stack">
            <div>
              <div className="k-title-medium" lang="ja" data-testid="delete-episode-headline">
                {deleteTargetTitle}
              </div>
              <div className="k-body-small k-muted" data-testid="delete-episode-filename">
                {deleteTarget.fileName}
              </div>
            </div>
            <Switch
              checked={deleteFiles}
              onChange={setDeleteFiles}
              disabled={deletingEpisode}
              label={t('anime.episode.deleteFilesLabel')}
              {...(deleteFiles ? {} : { supportingText: t('anime.episode.deleteKeepFilesHint') })}
            />
            {deleteFiles && (
              <div className="k-stack" style={{ gap: 4 }}>
                <p className="k-body-small k-error-text" role="alert" data-testid="delete-episode-warning">
                  {deleteTargetSubFileCount > 0
                    ? t('anime.episode.deleteFilesWarningWithSubs', { count: deleteTargetSubFileCount })
                    : t('anime.episode.deleteFilesWarningNoSubs')}
                </p>
                {deleteTargetExternalSubNames.length > 0 && (
                  <div className="k-body-small k-muted" data-testid="delete-episode-sub-files">
                    {deleteTargetExternalSubNames.slice(0, 3).join(', ')}
                    {deleteTargetExternalSubNames.length > 3 ? ` (+${deleteTargetExternalSubNames.length - 3})` : ''}
                  </div>
                )}
              </div>
            )}
            {deletingEpisode && <LinearProgress />}
          </div>
        )}
      </Dialog>
      {!episodes && (
        <div className="k-empty">
          <CircularProgress />
        </div>
      )}
      {episodes && episodes.length === 0 && (
        <div className="k-empty" data-testid="series-episodes-empty">
          {t('anime.series.noEpisodes')}
        </div>
      )}
      <List>
        {episodes?.map((ep) => {
          const textTracks = ep.subtitleTracks.filter((s) => s.origin !== 'embedded' || s.filePath).length;
          const pct = ep.progress && ep.progress.durationMs > 0 ? ep.progress.positionMs / ep.progress.durationMs : undefined;
          const epTitle = formatAnimeEpisodeTitle(ep, displaySeriesTitle, t);
          return (
            <ListItem
              key={ep.id}
              onClick={() => openAnime({ kind: 'player', seriesId, episodeId: ep.id })}
              leading={<span className="k-title-medium k-episode-num">{ep.parsedName.episode ?? '–'}</span>}
              headline={
                <span lang="ja">
                  {displaySeriesTitle && !epTitle.includes(displaySeriesTitle) && (
                    <>
                      <span>{displaySeriesTitle}</span>
                      {' · '}
                    </>
                  )}
                  <span>{epTitle}</span>
                </span>
              }
              supporting={
                <>
                  {ep.fileName}
                  <br />
                  {textTracks > 0 ? t('anime.series.subs', { count: textTracks }) : t('anime.series.noSubs')}
                  {ep.durationMs ? ` · ${formatClock(ep.durationMs)}` : ''}
                  {pct !== undefined && <LinearProgress className="k-episode-progress" value={pct} label={t('anime.series.watched', { percent: Math.round(pct * 100) })} />}
                </>
              }
              trailing={<Icon name="play" />}
              action={
                <span className="k-episode-actions">
                  <CacheExplainButton target={episodeCacheTarget(ep)} variant="icon" size="small" data-testid={`episode-cache-explain-${ep.id}`} />
                  <IconButton
                    icon="delete"
                    size="small"
                    label={t('anime.episode.delete')}
                    data-testid={`delete-episode-btn-${ep.id}`}
                    onClick={() => {
                      if (deletingEpisodeOpRef.current) return;
                      setDeleteTarget(ep);
                      setDeleteFiles(false);
                    }}
                  />
                </span>
              }
            />
          );
        })}
      </List>
    </div>
  );
}
