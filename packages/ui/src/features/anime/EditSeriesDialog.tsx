/** Dialog for editing series title, cover URL, and AniList association (with search & unlink). */
import { useEffect, useRef, useState } from 'react';
import type { AnimeSeries, AnimeSeriesUpdatePatch } from '@kotori/core';
import { Button } from '../../components/m3/Button';
import { cx } from '../../components/m3/cx';
import { Dialog } from '../../components/m3/Dialog';
import { Icon } from '../../components/m3/Icon';
import { useImeCompositionGuard } from '../../components/m3/ime';
import { LinearProgress } from '../../components/m3/Progress';
import { TextField } from '../../components/m3/TextField';
import { useHost } from '../../host/HostContext';
import { useLocale, useT } from '../../i18n';
import { isRawMediaFileName } from '../../lib/cues';
import { showSnackbar } from '../../stores/snackbar';
import { FALLBACK_ANIME_CATALOG, searchAniListMediaList, type AniListMediaInfo } from '../downloads/anilist';
import { useAnimeStore } from './useAnimeStore';

export interface EditSeriesDialogProps {
  readonly open: boolean;
  readonly series: AnimeSeries;
  readonly onClose: () => void;
}

export function EditSeriesDialog({ open, series, onClose }: EditSeriesDialogProps) {
  const host = useHost();
  const t = useT();
  const locale = useLocale();
  const [editTitle, setEditTitle] = useState(series.title);
  const [editCoverUrl, setEditCoverUrl] = useState(series.coverUrl ?? '');
  const [draftAnilistId, setDraftAnilistId] = useState<number | null | undefined>(series.anilistId);
  const [searchQuery, setSearchQuery] = useState(series.title);
  const [candidates, setCandidates] = useState<readonly AniListMediaInfo[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const searchIme = useImeCompositionGuard();
  const mountedRef = useRef(true);
  const searchSeqRef = useRef(0);
  // Synchronous ownership-checked lock: prevents same-frame double clicks and isolates stale saves across series/open changes.
  const savingOpRef = useRef<object | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrentSearch = (seq: number): boolean => mountedRef.current && seq === searchSeqRef.current;

  useEffect(() => {
    savingOpRef.current = null;
    setSaving(false);
  }, [open, series.id]);

  useEffect(() => {
    if (!open) {
      searchSeqRef.current += 1;
      setSearching(false);
      return;
    }
    setEditTitle(series.title);
    setEditCoverUrl(series.coverUrl ?? '');
    setDraftAnilistId(series.anilistId);
    setSearchQuery(series.title);
    setError(undefined);

    const seq = ++searchSeqRef.current;
    setSearching(true);
    void searchAniListMediaList(series.title, 5)
      .then((list) => {
        if (!isCurrentSearch(seq)) return;
        const real = list.filter((c) => c.id < 900000);
        setCandidates(real.length > 0 ? real : FALLBACK_ANIME_CATALOG.slice(0, 4));
      })
      .catch((e: unknown) => {
        if (isCurrentSearch(seq)) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (isCurrentSearch(seq)) setSearching(false);
      });
    return () => {
      searchSeqRef.current += 1;
    };
  }, [open, series.id, series.title, series.coverUrl, series.anilistId]);

  const runSearch = async (): Promise<void> => {
    const q = searchQuery.trim();
    const seq = ++searchSeqRef.current;
    if (!q) {
      setSearching(false);
      setCandidates(FALLBACK_ANIME_CATALOG.slice(0, 6));
      return;
    }
    setSearching(true);
    try {
      const list = await searchAniListMediaList(q, 6);
      if (!isCurrentSearch(seq)) return;
      setCandidates(list.filter((c) => c.id < 900000));
    } catch (e) {
      if (isCurrentSearch(seq)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isCurrentSearch(seq)) setSearching(false);
    }
  };

  const handleUnlink = (): void => {
    setDraftAnilistId(null);
    setEditCoverUrl('');
  };

  const close = (): void => {
    if (savingOpRef.current) return;
    onClose();
  };

  const handleSave = async (): Promise<void> => {
    if (savingOpRef.current) return;
    const nextTitle = editTitle.trim();
    if (!nextTitle) return;
    const op = {};
    savingOpRef.current = op;
    setSaving(true);
    setError(undefined);
    try {
      const trimmedCover = editCoverUrl.trim();
      const coverPatch: Pick<AnimeSeriesUpdatePatch, 'coverUrl'> =
        trimmedCover === ''
          ? draftAnilistId === null || Boolean(series.coverUrl)
            ? { coverUrl: null }
            : {}
          : trimmedCover !== series.coverUrl
            ? { coverUrl: trimmedCover }
            : {};

      const patch: AnimeSeriesUpdatePatch = {
        title: nextTitle,
        ...(draftAnilistId !== undefined ? { anilistId: draftAnilistId } : {}),
        ...coverPatch,
      };
      await host.anime.updateSeries(series.id, patch);
      await useAnimeStore.getState().invalidate(host);
      if (!mountedRef.current || savingOpRef.current !== op) return;
      showSnackbar(t('anime.edit.updated'));
      onClose();
    } catch (e) {
      if (mountedRef.current && savingOpRef.current === op) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (savingOpRef.current === op) {
        savingOpRef.current = null;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={t('anime.edit.title')}
      icon="edit"
      wide
      data-testid="edit-series-dialog"
      actions={
        <>
          <Button variant="text" disabled={saving} onClick={close} data-testid="edit-series-cancel-btn">
            {t('common.cancel')}
          </Button>
          <Button
            disabled={!editTitle.trim() || saving}
            aria-busy={saving || undefined}
            onClick={() => void handleSave()}
            data-testid="edit-series-save-btn"
          >
            {t('common.save')}
          </Button>
        </>
      }
    >
      <TextField
        label={t('anime.edit.nameLabel')}
        value={editTitle}
        onValueChange={setEditTitle}
        data-testid="edit-series-title-input"
      />
      <TextField
        label={t('anime.edit.coverLabel')}
        value={editCoverUrl}
        onValueChange={setEditCoverUrl}
        data-testid="edit-series-cover-input"
      />

      <div className="k-edit-series__link-bar">
        <span className="k-body-small k-muted">
          {typeof draftAnilistId === 'number'
            ? t('anime.edit.linkedAnilist', { id: draftAnilistId })
            : t('anime.edit.unlinkedAnilist')}
        </span>
        <Button variant="outlined" onClick={handleUnlink} data-testid="edit-series-unlink-btn">
          {t('anime.edit.unlinkBtn')}
        </Button>
      </div>

      <div className="k-edit-series__search-row">
        <TextField
          label={t('anime.edit.searchLabel')}
          value={searchQuery}
          onValueChange={setSearchQuery}
          onCompositionStart={searchIme.onCompositionStart}
          onCompositionEnd={searchIme.onCompositionEnd}
          onBlur={searchIme.resetComposition}
          onKeyDown={(e) => {
            if (searchIme.isComposing(e)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              void runSearch();
            }
          }}
          className="k-edit-series__search-field"
          data-testid="edit-series-search-input"
        />
        <Button variant="tonal" icon="search" onClick={() => void runSearch()} data-testid="edit-series-search-btn">
          {t('common.search')}
        </Button>
      </div>

      {(searching || saving) && <LinearProgress />}

      <div className="k-anilist-candidates" role="listbox" aria-label={t('anime.edit.candidatesAria')}>
        {candidates.length === 0 && !searching && (
          <p className="k-body-small k-muted">{t('anime.edit.noMatch')}</p>
        )}
        {candidates.map((c) => {
          const primaryTitle = c.nativeTitle ?? (locale === 'zh-CN' ? c.chineseTitle : c.englishTitle) ?? c.romajiTitle ?? `#${c.id}`;
          const sub = [locale === 'zh-CN' ? c.chineseTitle : undefined, c.romajiTitle, c.englishTitle, c.seasonYear ? String(c.seasonYear) : undefined]
            .filter((x, i, a): x is string => Boolean(x) && x !== primaryTitle && a.indexOf(x) === i)
            .join(' · ');
          const selected = draftAnilistId === c.id;
          return (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={selected}
              className={cx('k-anilist-candidate', selected && 'is-selected')}
              data-testid={`edit-series-candidate-${c.id}`}
              onClick={() => {
                setDraftAnilistId(c.id);
                if (c.coverUrl) {
                  setEditCoverUrl(c.coverUrl);
                }
                if (!editTitle.trim() || isRawMediaFileName(editTitle)) {
                  setEditTitle(primaryTitle);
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
              {selected && editTitle.trim() !== primaryTitle && (
                <span
                  className="k-tag k-tag--tone"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditTitle(primaryTitle);
                  }}
                >
                  {t('anime.edit.fillName')}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {error && <p className="k-error-text">{error}</p>}
    </Dialog>
  );
}
