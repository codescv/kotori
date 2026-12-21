/**
 * Download source deduplication keys and active-status helpers shared across
 * Node, Android/iOS Capacitor, and Mock hosts so concurrent or duplicate
 * `downloads.start()` / `autoFetchJimaku()` requests never spawn duplicate
 * in-flight tasks.
 */
import type { DownloadSource, DownloadStatus } from '../types';

const IN_FLIGHT_DOWNLOAD_STATUSES: ReadonlySet<DownloadStatus> = new Set([
  'queued',
  'resolving',
  'downloading',
  'importing',
]);

/** True when a download task is currently queued or actively running/importing. */
export function isInFlightDownloadStatus(status: DownloadStatus): boolean {
  return IN_FLIGHT_DOWNLOAD_STATUSES.has(status);
}

/** Stable deduplication key identifying the logical resource of a download request. */
export function downloadSourceDedupKey(source: DownloadSource, targetDir = ''): string {
  switch (source.kind) {
    case 'torrent': {
      const hash = source.infoHash.trim().toLowerCase();
      if (hash) return `torrent:hash:${hash}`;
      const ref = (source.magnet ?? source.torrentUrl ?? '').trim();
      return `torrent:ref:${ref}`;
    }
    case 'jimaku':
      return `jimaku:${source.entry.id}:${source.file.url}:${source.episodeId ?? ''}:${source.seriesId ?? ''}`;
    case 'mokuro-moe':
      return `mokuro-moe:${source.volume.mokuroUrl}|${source.volume.imagesUrl}`;
    case 'http':
      return `http:${source.url}|${targetDir}|${source.fileName ?? ''}`;
  }
}
