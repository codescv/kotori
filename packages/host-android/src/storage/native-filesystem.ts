/**
 * Local Capacitor plugin handle for Kotori's confined native `Filesystem` plugin
 * (`KotoriFilesystemPlugin` on Android, `FilesystemPlugin` on iOS).
 *
 * Preserves the exact wire contract of `@capacitor/filesystem` 8 (`registerPlugin('Filesystem')`,
 * `Directory`, `Encoding`, method names, option/result shapes, and `progress` events) so iOS and
 * OTA v1 bundles stay 100% compatible without shipping upstream `@capacitor/filesystem`.
 */
import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export enum Directory {
  Documents = 'DOCUMENTS',
  Data = 'DATA',
  Library = 'LIBRARY',
  LibraryNoCloud = 'LIBRARY_NO_CLOUD',
  Cache = 'CACHE',
  External = 'EXTERNAL',
  ExternalStorage = 'EXTERNAL_STORAGE',
  ExternalCache = 'EXTERNAL_CACHE',
}

export enum Encoding {
  UTF8 = 'utf8',
  ASCII = 'ascii',
  UTF16 = 'utf16',
}

export type PermissionState = 'prompt' | 'prompt-with-rationale' | 'granted' | 'denied';

export interface PermissionStatus {
  publicStorage: PermissionState;
}

export interface FileInfo {
  name: string;
  type: 'file' | 'directory';
  size: number;
  ctime?: number;
  mtime: number;
  uri: string;
}

export interface ReadFileOptions {
  path: string;
  directory?: Directory;
  encoding?: Encoding;
}

export interface ReadFileResult {
  data: string | Blob;
}

export interface WriteFileOptions {
  path: string;
  data: string | Blob;
  directory?: Directory;
  encoding?: Encoding;
  recursive?: boolean;
}

export interface WriteFileResult {
  uri: string;
}

export interface AppendFileOptions {
  path: string;
  data: string;
  directory?: Directory;
  encoding?: Encoding;
}

export interface DeleteFileOptions {
  path: string;
  directory?: Directory;
}

export interface MkdirOptions {
  path: string;
  directory?: Directory;
  recursive?: boolean;
}

export interface RmdirOptions {
  path: string;
  directory?: Directory;
  recursive?: boolean;
}

export interface ReaddirOptions {
  path: string;
  directory?: Directory;
}

export interface ReaddirResult {
  files: FileInfo[];
}

export interface GetUriOptions {
  path: string;
  directory: Directory;
}

export interface GetUriResult {
  uri: string;
}

export interface StatOptions {
  path: string;
  directory?: Directory;
}

export type StatResult = FileInfo;

export interface RenameOptions {
  from: string;
  to: string;
  directory?: Directory;
  toDirectory?: Directory;
}

export interface CopyOptions {
  from: string;
  to: string;
  directory?: Directory;
  toDirectory?: Directory;
}

export interface CopyResult {
  uri: string;
}

export interface DownloadFileOptions {
  url: string;
  path: string;
  directory?: Directory | undefined;
  headers?: Record<string, string> | undefined;
  method?: string | undefined;
  progress?: boolean | undefined;
  recursive?: boolean | undefined;
  transferId?: string | undefined;
}

export interface DownloadFileResult {
  path?: string | undefined;
  blob?: Blob | undefined;
  uri?: string | undefined;
}

export interface ProgressStatus {
  url: string;
  bytes: number;
  contentLength: number;
  transferId?: string | undefined;
}

export interface CancelDownloadOptions {
  transferId: string;
}

export interface CancelDownloadResult {
  cancelled: boolean;
}

export interface FilesystemPlugin {
  readFile(options: ReadFileOptions): Promise<ReadFileResult>;
  writeFile(options: WriteFileOptions): Promise<WriteFileResult>;
  appendFile(options: AppendFileOptions): Promise<void>;
  deleteFile(options: DeleteFileOptions): Promise<void>;
  mkdir(options: MkdirOptions): Promise<void>;
  rmdir(options: RmdirOptions): Promise<void>;
  readdir(options: ReaddirOptions): Promise<ReaddirResult>;
  getUri(options: GetUriOptions): Promise<GetUriResult>;
  stat(options: StatOptions): Promise<StatResult>;
  rename(options: RenameOptions): Promise<void>;
  copy(options: CopyOptions): Promise<CopyResult>;
  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult>;
  cancelDownload?(options: CancelDownloadOptions): Promise<CancelDownloadResult>;
  checkPermissions(): Promise<PermissionStatus>;
  requestPermissions(): Promise<PermissionStatus>;
  addListener(
    eventName: 'progress',
    listenerFunc: (progress: ProgressStatus) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

export const Filesystem = registerPlugin<FilesystemPlugin>('Filesystem');
