/**
 * Import a manga volume: `.mokuro` (+ page images), `.cbz`/`.zip`, or an image
 * directory. Uses the shared PathBrowser (server path browser on desktop,
 * native pickers on Android).
 */
import { useEffect, useRef, useState } from 'react';
import type { MangaVolume } from '@kotori/core';
import { PathBrowser } from '../../components/PathBrowser';
import { Button } from '../../components/m3/Button';
import { Dialog } from '../../components/m3/Dialog';
import { TextField } from '../../components/m3/TextField';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';

export interface ImportVolumeDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onImported: (volume: MangaVolume) => void;
}

export function ImportVolumeDialog({ open, onClose, onImported }: ImportVolumeDialogProps) {
  const host = useHost();
  const t = useT();
  const [path, setPath] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  // Synchronous in-flight lock: `busy` only disables the button after a re-render, so
  // same-frame double clicks would otherwise start two concurrent imports.
  const busyRef = useRef(false);
  useEffect(() => {
    if (open) {
      setPath('');
      setTitle('');
      setError(undefined);
    }
  }, [open]);

  const submit = async (): Promise<void> => {
    if (!path || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const v = await host.manga.importVolume(title.trim() ? { path, titleOverride: title.trim() } : { path });
      onImported(v);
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
      title={t('manga.import.title')}
      wide
      data-testid="manga-import-dialog"
      actions={
        <>
          <Button variant="text" onClick={close} disabled={busy} data-testid="manga-import-cancel-btn">
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={!path || busy} aria-busy={busy || undefined} data-testid="manga-import-confirm-btn">
            {busy ? t('common.loading') : t('common.import')}
          </Button>
        </>
      }
    >
      <p className="k-muted">{t('manga.import.hint')}</p>
      <PathBrowser value={path} onChange={setPath} select="any" accept={['mokuro', 'cbz', 'zip']} />
      <TextField label={t('anime.import.titleOverride')} value={title} onValueChange={setTitle} />
      {error && <p className="k-error-text">{error}</p>}
    </Dialog>
  );
}
