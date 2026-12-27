import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DownloadTask } from '@kotori/core';
import { useRouteStore } from '../../app/routes';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost, type MockPlatformHost } from '../../host/mock-host';
import { useSettingsStore } from '../../stores/settings';
import { useSnackbarStore } from '../../stores/snackbar';
import { DownloadsPage } from './DownloadsPage';
import { useDownloadsStore } from './useDownloadsStore';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const task = (over: Partial<DownloadTask> = {}): DownloadTask => ({
  id: 'task-live',
  kind: 'torrent',
  source: { kind: 'torrent', infoHash: 'a'.repeat(40) },
  title: '[Kotori-Raws] Live Test - 01 (1080p).mkv',
  status: 'downloading',
  progress: 0.25,
  downloadedBytes: 250 * 1024 * 1024,
  totalBytes: 1000 * 1024 * 1024,
  speedBps: 5 * 1024 * 1024,
  etaMs: 150_000,
  peers: 12,
  targetDir: '/downloads',
  createdAt: Date.UTC(2026, 9, 26),
  updatedAt: Date.UTC(2026, 9, 26),
  ...over,
});

async function setup(): Promise<MockPlatformHost> {
  const host = createMockPlatformHost({ latencyMs: 0 });
  render(
    <HostProvider host={host}>
      <DownloadsPage />
    </HostProvider>,
  );
  // Seeded tasks from the mock host appear after list().
  await screen.findByTestId('task-task-seed-1');
  return host;
}

beforeEach(() => {
  useDownloadsStore.getState().reset();
  useRouteStore.getState().reset();
  useSettingsStore.getState().reset();
  useSnackbarStore.getState().reset();
});
afterEach(() => cleanup());

describe('DownloadList (live HostEvents)', () => {
  it('renders seeded tasks with their status', async () => {
    await setup();
    expect(within(screen.getByTestId('task-task-seed-1')).getByTestId('task-status')).toHaveTextContent('已完成');
    expect(within(screen.getByTestId('task-task-seed-2')).getByTestId('task-status')).toHaveTextContent('已暂停');
    expect(screen.getByText('HTTP 404 Not Found')).toBeInTheDocument();
  });

  it('download-updated events add and update rows (progress, status, speed)', async () => {
    const host = await setup();
    act(() => host.emit({ type: 'download-updated', task: task() }));
    const row = await screen.findByTestId('task-task-live');
    expect(within(row).getByTestId('task-status')).toHaveTextContent('下载中');
    expect(within(row).getByTestId('task-percent')).toHaveTextContent('25%');
    expect(row).toHaveTextContent('5.0 MiB/s');
    expect(row).toHaveTextContent('剩余 2m 30s');
    expect(within(row).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');

    act(() => host.emit({ type: 'download-updated', task: task({ progress: 0.8, downloadedBytes: 800 * 1024 * 1024, updatedAt: Date.UTC(2026, 9, 26, 0, 1) }) }));
    expect(within(screen.getByTestId('task-task-live')).getByTestId('task-percent')).toHaveTextContent('80%');

    act(() => host.emit({ type: 'download-updated', task: task({ status: 'completed', progress: 1, speedBps: 0, updatedAt: Date.UTC(2026, 9, 26, 0, 2) }) }));
    const done = screen.getByTestId('task-task-live');
    expect(within(done).getByTestId('task-status')).toHaveTextContent('已完成');
    expect(within(done).queryByRole('progressbar')).not.toBeInTheDocument();
    // Task-tab badge counts active tasks only.
    expect(screen.getByRole('tab', { name: /任务/ })).not.toHaveTextContent(/\d/);
  });

  it('download-removed events drop the row', async () => {
    const host = await setup();
    act(() => host.emit({ type: 'download-updated', task: task() }));
    await screen.findByTestId('task-task-live');
    act(() => host.emit({ type: 'download-removed', taskId: 'task-live' }));
    expect(screen.queryByTestId('task-task-live')).not.toBeInTheDocument();
  });

  it('pause / resume / remove actions call the host and update the row', async () => {
    const host = await setup();
    const paused = within(screen.getByTestId('task-task-seed-2'));
    fireEvent.click(paused.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(within(screen.getByTestId('task-task-seed-2')).getByTestId('task-status')).toHaveTextContent('下载中'));
    fireEvent.click(within(screen.getByTestId('task-task-seed-2')).getByRole('button', { name: '暂停' }));
    await waitFor(() => expect(within(screen.getByTestId('task-task-seed-2')).getByTestId('task-status')).toHaveTextContent('已暂停'));

    fireEvent.click(within(screen.getByTestId('task-task-seed-3')).getByRole('button', { name: '移除' }));
    await waitFor(() => expect(screen.queryByTestId('task-task-seed-3')).not.toBeInTheDocument());
    expect((await host.downloads.list()).some((t) => t.id === 'task-seed-3')).toBe(false);
    await host.dispose();
  });

  it('synchronously locks same-frame double-clicks on cancel for an active task and unlocks after settle', async () => {
    const host = await setup();
    const live = task();
    act(() => host.emit({ type: 'download-updated', task: live }));
    const row = await screen.findByTestId('task-task-live');

    const gate = deferred<DownloadTask>();
    const cancelSpy = vi.spyOn(host.downloads, 'cancel').mockImplementation(() => gate.promise);

    const cancelBtn = within(row).getByTestId('task-cancel-btn');
    const pauseBtn = within(row).getByTestId('task-pause-btn');

    // Rapid same-frame double-click before React commits `disabled`.
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    fireEvent.click(pauseBtn);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith('task-live');
    expect(cancelBtn).toBeDisabled();
    expect(cancelBtn).toHaveAttribute('aria-busy', 'true');
    expect(pauseBtn).toBeDisabled();
    expect(pauseBtn).not.toHaveAttribute('aria-busy');

    await act(async () => {
      gate.resolve({ ...live, status: 'cancelled', speedBps: 0, updatedAt: live.updatedAt + 1000 });
      await gate.promise;
    });

    const updated = screen.getByTestId('task-task-live');
    expect(within(updated).getByTestId('task-status')).toHaveTextContent('已取消');
    expect(within(updated).queryByTestId('task-cancel-btn')).not.toBeInTheDocument();
    expect(within(updated).getByTestId('task-remove-btn')).toBeEnabled();
    expect(useSnackbarStore.getState().queue).toHaveLength(0);
    await host.dispose();
  });

  it('synchronously locks same-frame double-clicks on remove for a completed task and avoids error toast', async () => {
    const host = await setup();
    const row = screen.getByTestId('task-task-seed-1');
    const gate = deferred<void>();
    const origRemove = host.downloads.remove.bind(host.downloads);
    const removeSpy = vi.spyOn(host.downloads, 'remove').mockImplementation(async (id) => {
      await gate.promise;
      return origRemove(id);
    });

    const removeBtn = within(row).getByTestId('task-remove-btn');
    fireEvent.click(removeBtn);
    fireEvent.click(removeBtn);

    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith('task-seed-1');
    expect(removeBtn).toBeDisabled();
    expect(removeBtn).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      gate.resolve();
      await gate.promise;
    });

    await waitFor(() => expect(screen.queryByTestId('task-task-seed-1')).not.toBeInTheDocument());
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(useSnackbarStore.getState().queue).toHaveLength(0);
    await host.dispose();
  });

  it('blocks cross-action same-frame clicks (cancel + remove on a paused task)', async () => {
    const host = await setup();
    const row = screen.getByTestId('task-task-seed-2');
    const gate = deferred<DownloadTask>();
    const cancelSpy = vi.spyOn(host.downloads, 'cancel').mockImplementation(() => gate.promise);
    const removeSpy = vi.spyOn(host.downloads, 'remove');

    const cancelBtn = within(row).getByTestId('task-cancel-btn');
    const removeBtn = within(row).getByTestId('task-remove-btn');

    fireEvent.click(cancelBtn);
    fireEvent.click(removeBtn);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(cancelBtn).toBeDisabled();
    expect(removeBtn).toBeDisabled();

    await act(async () => {
      const seed2 = (await host.downloads.list()).find((t) => t.id === 'task-seed-2')!;
      gate.resolve({ ...seed2, status: 'cancelled', speedBps: 0, updatedAt: seed2.updatedAt + 1000 });
      await gate.promise;
    });

    await waitFor(() => expect(within(screen.getByTestId('task-task-seed-2')).getByTestId('task-status')).toHaveTextContent('已取消'));
    await host.dispose();
  });

  it('unlocks cancel and remove for retry when the host rejects', async () => {
    const host = await setup();
    const live = task();
    act(() => host.emit({ type: 'download-updated', task: live }));
    const liveRow = await screen.findByTestId('task-task-live');

    // 1. Cancel fails once -> error snackbar shown, button unlocks for retry and succeeds on second click.
    const cancelSpy = vi
      .spyOn(host.downloads, 'cancel')
      .mockRejectedValueOnce(new Error('cancel failed'))
      .mockResolvedValueOnce({ ...live, status: 'cancelled', speedBps: 0, updatedAt: live.updatedAt + 1000 });

    const cancelBtn = within(liveRow).getByTestId('task-cancel-btn');
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(useSnackbarStore.getState().queue).toHaveLength(1));
    expect(useSnackbarStore.getState().queue[0]?.tone).toBe('error');
    expect(cancelBtn).toBeEnabled();
    expect(cancelBtn).not.toHaveAttribute('aria-busy');

    fireEvent.click(cancelBtn);
    await waitFor(() => expect(within(screen.getByTestId('task-task-live')).getByTestId('task-status')).toHaveTextContent('已取消'));
    expect(cancelSpy).toHaveBeenCalledTimes(2);

    // 2. Remove fails once -> unlocks (does not stick in removedRef) and succeeds on retry.
    useSnackbarStore.getState().reset();
    const completedRow = screen.getByTestId('task-task-seed-1');
    const origRemove = host.downloads.remove.bind(host.downloads);
    const removeSpy = vi
      .spyOn(host.downloads, 'remove')
      .mockRejectedValueOnce(new Error('remove failed'))
      .mockImplementationOnce((id) => origRemove(id));

    const removeBtn = within(completedRow).getByTestId('task-remove-btn');
    fireEvent.click(removeBtn);
    await waitFor(() => expect(useSnackbarStore.getState().queue).toHaveLength(1));
    expect(useSnackbarStore.getState().queue[0]?.tone).toBe('error');
    expect(removeBtn).toBeEnabled();
    expect(removeBtn).not.toHaveAttribute('aria-busy');

    fireEvent.click(removeBtn);
    await waitFor(() => expect(screen.queryByTestId('task-task-seed-1')).not.toBeInTheDocument());
    expect(removeSpy).toHaveBeenCalledTimes(2);
    await host.dispose();
  });
});
