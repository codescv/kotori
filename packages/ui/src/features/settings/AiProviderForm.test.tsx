import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AiConnectionTestResult, AiSettings } from '@kotori/core';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost, type MockPlatformHost } from '../../host/mock-host';
import { useSettingsStore } from '../../stores/settings';
import { useSnackbarStore } from '../../stores/snackbar';
import { DEFAULT_SETTINGS } from '../../app/default-settings';
import { AiProviderForm, draftFromSettings, isValidServiceAccountJson, providerFromDraft, validateAiDraft } from './AiProviderForm';

const VALID_SA = JSON.stringify({ type: 'service_account', client_email: 'kotori@proj.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' });

async function setup(opts: Parameters<typeof createMockPlatformHost>[0] = {}): Promise<MockPlatformHost> {
  const host = createMockPlatformHost({ latencyMs: 0, ...opts });
  await useSettingsStore.getState().load(host);
  render(
    <HostProvider host={host}>
      <AiProviderForm />
    </HostProvider>,
  );
  return host;
}

const type = (label: string, value: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

beforeEach(() => {
  useSettingsStore.getState().reset();
  useSnackbarStore.getState().reset();
});
afterEach(() => cleanup());

describe('AiProviderForm — Gemini API key', () => {
  it('shows a validation error for an empty key and does not call testAi', async () => {
    const host = await setup();
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('必填')).toBeInTheDocument();
    expect(host.calls.get('settings.testAi')).toBeUndefined();
  });

  it('tests the connection with the unsaved draft and shows success', async () => {
    const host = await setup();
    const spy = vi.spyOn(host.settings, 'testAi');
    type('API Key', 'AIza-test-key');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByTestId('ai-test-result')).toHaveTextContent('连接成功');
    const draft = spy.mock.calls[0]?.[0] as AiSettings;
    expect(draft.provider).toEqual({ provider: 'gemini-api', apiKey: 'AIza-test-key', apiVersion: 'v1beta' });
    // Not persisted until Save.
    expect((await host.settings.get()).ai.provider).toEqual(DEFAULT_SETTINGS.ai.provider);
  });

  it('shows a failure message from the host', async () => {
    await setup();
    type('API Key', 'invalid');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByTestId('ai-test-result')).toHaveTextContent('连接失败');
  });

  it('ignores stale in-flight test result (and rejection) when API key is edited before completion', async () => {
    const host = await setup();
    const pending: Array<{ resolve: (r: AiConnectionTestResult) => void; reject: (err: Error) => void }> = [];
    vi.spyOn(host.settings, 'testAi').mockImplementation(
      () =>
        new Promise<AiConnectionTestResult>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );

    type('API Key', 'invalid');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    const testBtn = screen.getByRole('button', { name: /测试中|测试连接/ });
    expect(testBtn).toBeDisabled();
    expect(pending).toHaveLength(1);

    // Edit API key while the invalid-key test is still in flight -> immediately resets testing & keeps result empty.
    type('API Key', 'AIza-new-valid-key');
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
    expect(screen.queryByTestId('ai-test-result')).toBeNull();

    // Stale 401 failure arrives late -> must be discarded without overwriting the UI.
    await act(async () => {
      pending[0]!.resolve({ ok: false, model: 'gemini-3.5-flash-lite', latencyMs: 360, message: '401 API key not valid' });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('ai-test-result')).toBeNull();
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();

    // Same guard applies when a stale in-flight test rejects instead of resolving.
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(2);
    type('API Key', 'AIza-another-key');
    await act(async () => {
      pending[1]!.reject(new Error('network timeout'));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('ai-test-result')).toBeNull();
  });

  it('ignores stale test result on provider switch, reset, and out-of-order overlapping tests', async () => {
    const host = await setup();
    const pending: Array<{ resolve: (r: AiConnectionTestResult) => void }> = [];
    vi.spyOn(host.settings, 'testAi').mockImplementation(
      () =>
        new Promise<AiConnectionTestResult>((resolve) => {
          pending.push({ resolve });
        }),
    );

    // 1. Slow invalid test #1 -> edit key -> fast valid test #2 finishes first -> stale #1 finishes later.
    type('API Key', 'invalid');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(1);

    type('API Key', 'AIza-valid-key');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(2);
    expect(screen.getByRole('button', { name: /测试中/ })).toBeDisabled();

    // Out-of-order: #2 resolves first -> shows success.
    await act(async () => {
      pending[1]!.resolve({ ok: true, model: 'gemini-3.5-flash-lite', latencyMs: 120, message: 'OK' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('ai-test-result')).toHaveTextContent('连接成功');

    // Stale #1 resolves later -> must NOT overwrite #2's success.
    await act(async () => {
      pending[0]!.resolve({ ok: false, model: 'gemini-3.5-flash-lite', latencyMs: 500, message: '401 API key not valid' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('ai-test-result')).toHaveTextContent('连接成功');

    // 2. Fast stale test #3 finishing while newer test #4 is still in flight must NOT clear #4's testing spinner.
    type('API Key', 'invalid-2');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(3);
    type('API Key', 'AIza-valid-2');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(4);
    expect(screen.getByRole('button', { name: /测试中/ })).toBeDisabled();

    await act(async () => {
      pending[2]!.resolve({ ok: false, model: 'gemini-3.5-flash-lite', latencyMs: 100, message: '401 stale' });
      await Promise.resolve();
    });
    // Still testing #4, and #3's failure was discarded.
    expect(screen.getByRole('button', { name: /测试中/ })).toBeDisabled();
    expect(screen.queryByTestId('ai-test-result')).toBeNull();

    // 3. Switching provider while #4 is in flight discards #4's result too.
    fireEvent.click(screen.getByRole('radio', { name: 'Vertex AI' }));
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
    await act(async () => {
      pending[3]!.resolve({ ok: true, model: 'gemini-3.5-flash-lite', latencyMs: 200, message: 'OK' });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('ai-test-result')).toBeNull();

    // 4. Clicking Reset while a test is in flight also discards its stale result.
    fireEvent.click(screen.getByRole('radio', { name: 'Gemini API Key' }));
    type('API Key', 'invalid-reset');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: '还原' }));
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
    await act(async () => {
      pending[4]!.resolve({ ok: false, model: 'gemini-3.5-flash-lite', latencyMs: 200, message: '401 after reset' });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('ai-test-result')).toBeNull();
  });

  it('keeps test state on no-op radio clicks and Save, invalidates on external AI config change, and safely ignores post-unmount settlement', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    await useSettingsStore.getState().load(host);
    const pending: Array<{ resolve: (r: AiConnectionTestResult) => void }> = [];
    vi.spyOn(host.settings, 'testAi').mockImplementation(
      () =>
        new Promise<AiConnectionTestResult>((resolve) => {
          pending.push({ resolve });
        }),
    );

    const { unmount } = render(
      <HostProvider host={host}>
        <AiProviderForm />
      </HostProvider>,
    );

    type('API Key', 'AIza-tested-key');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(1);

    // Clicking the already-selected provider / target language is a no-op and must not cancel the in-flight test.
    fireEvent.click(screen.getByRole('radio', { name: 'Gemini API Key' }));
    fireEvent.click(screen.getByRole('radio', { name: '简体中文' }));
    expect(screen.getByRole('button', { name: /测试中/ })).toBeDisabled();

    await act(async () => {
      pending[0]!.resolve({ ok: true, model: 'gemini-3.5-flash-lite', latencyMs: 110, message: 'OK' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('ai-test-result')).toHaveTextContent('连接成功');

    // Saving the just-tested config keeps the green "连接成功" banner visible.
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(async () => expect((await host.settings.get()).ai.provider).toMatchObject({ apiKey: 'AIza-tested-key' }));
    expect(screen.getByTestId('ai-test-result')).toHaveTextContent('连接成功');

    // External host settings update with a different key while clean invalidates the previous test result.
    await act(async () => {
      await useSettingsStore.getState().update(host, {
        ai: { provider: { provider: 'gemini-api', apiKey: 'AIza-external-change', apiVersion: 'v1beta' } },
      });
    });
    expect(screen.queryByTestId('ai-test-result')).toBeNull();

    // Unmounting while a test is in flight settles cleanly without throwing.
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(pending).toHaveLength(2);
    unmount();
    await act(async () => {
      pending[1]!.resolve({ ok: false, model: 'gemini-3.5-flash-lite', latencyMs: 200, message: 'late after unmount' });
      await Promise.resolve();
    });
  });

  it('locks Save and Test Connection synchronously on same-frame double clicks and unlocks on error for retry', async () => {
    const host = await setup();
    let resolveTest!: (r: AiConnectionTestResult) => void;
    const testSpy = vi.spyOn(host.settings, 'testAi').mockImplementation(
      () =>
        new Promise<AiConnectionTestResult>((res) => {
          resolveTest = res;
        }),
    );

    let resolveSave!: () => void;
    let rejectSave!: (err: Error) => void;
    let resolveMidEditSave!: () => void;
    let saveCall = 0;
    const realUpdate = host.settings.update.bind(host.settings);
    const updateSpy = vi.spyOn(host.settings, 'update').mockImplementation((patch) => {
      saveCall += 1;
      if (saveCall === 1) {
        return new Promise((res) => {
          resolveSave = () => {
            void realUpdate(patch).then(res);
          };
        });
      }
      if (saveCall === 2) {
        return new Promise((_res, rej) => {
          rejectSave = rej;
        });
      }
      if (saveCall === 3) {
        return new Promise((res) => {
          resolveMidEditSave = () => {
            void realUpdate(patch).then(res);
          };
        });
      }
      return realUpdate(patch);
    });

    type('API Key', 'AIza-lock-test');

    // Same-frame double click on Test Connection issues only one testAi call.
    const testBtn = screen.getByRole('button', { name: '测试连接' });
    act(() => {
      fireEvent.click(testBtn);
      fireEvent.click(testBtn);
    });
    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /测试中/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /测试中/ })).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      resolveTest({ ok: true, model: 'gemini-3.5-flash-lite', latencyMs: 80, message: 'OK' });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('ai-test-result')).toHaveTextContent('连接成功'));

    // Same-frame double click on Save issues only one settings.update call.
    const saveBtn = screen.getByTestId('ai-save-btn');
    const resetBtn = screen.getByRole('button', { name: '还原' });
    expect(saveBtn).toBeEnabled();
    act(() => {
      fireEvent.click(saveBtn);
      fireEvent.click(saveBtn);
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(saveBtn).toBeDisabled();
    expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    expect(resetBtn).toBeDisabled();

    await act(async () => {
      resolveSave();
      await Promise.resolve();
    });
    await waitFor(() => expect(saveBtn).not.toHaveAttribute('aria-busy'));
    expect(saveBtn).toBeDisabled(); // clean after save
    expect((await host.settings.get()).ai.provider).toMatchObject({ apiKey: 'AIza-lock-test' });
    expect(screen.getByLabelText('API Key')).toHaveValue('AIza-lock-test');
    expect(useSnackbarStore.getState().queue).toHaveLength(1);
    expect(useSnackbarStore.getState().queue[0]?.tone).toBe('info');

    // Failure unlocks Save so the user can retry without re-editing.
    type('API Key', 'AIza-retry-test');
    expect(saveBtn).toBeEnabled();
    act(() => {
      fireEvent.click(saveBtn);
      fireEvent.click(saveBtn);
    });
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(saveBtn).toBeDisabled();

    await act(async () => {
      rejectSave(new Error('disk full'));
      await Promise.resolve();
    });
    await waitFor(() => expect(saveBtn).toBeEnabled());
    expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');

    // Editing while a save is in flight preserves the newer draft and keeps Save enabled once the older save completes.
    fireEvent.click(saveBtn);
    expect(updateSpy).toHaveBeenCalledTimes(3);
    expect(saveBtn).toBeDisabled();
    type('API Key', 'AIza-edited-mid-save');
    await act(async () => {
      resolveMidEditSave();
      await Promise.resolve();
    });
    await waitFor(() => expect(saveBtn).toBeEnabled());
    expect(screen.getByLabelText('API Key')).toHaveValue('AIza-edited-mid-save');

    // Final save commits the mid-save edit cleanly.
    fireEvent.click(saveBtn);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(saveBtn).toBeDisabled());
    expect((await host.settings.get()).ai.provider).toMatchObject({ apiKey: 'AIza-edited-mid-save' });
  });
});

describe('AiProviderForm — Vertex AI', () => {
  it('switching provider shows project / location / auth kinds (ADC available on desktop)', async () => {
    await setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Vertex AI' }));
    expect(screen.getByTestId('vertex-fields')).toBeInTheDocument();
    expect(screen.queryByTestId('gemini-fields')).not.toBeInTheDocument();
    expect(screen.getByLabelText('GCP 项目 ID')).toBeInTheDocument();
    expect(screen.getByLabelText('区域（如 us-central1 或 global）')).toHaveValue('global');
    for (const name of ['Access Token', '服务账号 JSON', 'Express API Key', 'ADC（gcloud 默认凭据）']) {
      expect(screen.getByRole('radio', { name })).toBeInTheDocument();
    }
  });

  it('hides the ADC option when capabilities.vertexAdc is false', async () => {
    await setup({ capabilities: { vertexAdc: false } });
    fireEvent.click(screen.getByRole('radio', { name: 'Vertex AI' }));
    expect(screen.getByRole('radio', { name: 'Access Token' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'ADC（gcloud 默认凭据）' })).not.toBeInTheDocument();
  });

  it('validates service-account JSON (parse + client_email + private_key)', async () => {
    const host = await setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Vertex AI' }));
    type('GCP 项目 ID', 'kotori-proj');
    fireEvent.click(screen.getByRole('radio', { name: '服务账号 JSON' }));
    type('服务账号 JSON 内容', '{ "client_email": "x@y" ');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText(/不是有效的服务账号 JSON/)).toBeInTheDocument();
    expect(host.calls.get('settings.testAi')).toBeUndefined();

    type('服务账号 JSON 内容', VALID_SA);
    expect(screen.queryByText(/不是有效的服务账号 JSON/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByTestId('ai-test-result')).toHaveTextContent('连接成功');
  });

  it('express key does not require a project', async () => {
    await setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Vertex AI' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Express API Key' }));
    expect(screen.getByLabelText('GCP 项目 ID')).toBeDisabled();
    type('Vertex Express API Key', 'AQ.express');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByTestId('ai-test-result')).toHaveTextContent('连接成功');
  });

  it('save replaces the provider object wholesale', async () => {
    const host = await setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Vertex AI' }));
    type('GCP 项目 ID', 'kotori-proj');
    type('区域（如 us-central1 或 global）', 'global');
    type('Access Token（gcloud auth print-access-token）', 'fake-access-token');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(async () => expect((await host.settings.get()).ai.provider.provider).toBe('vertex-ai'));
    const saved = (await host.settings.get()).ai;
    expect(saved.provider).toEqual({ provider: 'vertex-ai', project: 'kotori-proj', location: 'global', auth: { kind: 'access-token', accessToken: 'fake-access-token' } });
    expect(saved.provider).not.toHaveProperty('apiKey');
    expect(saved.explainModel).toBe('gemini-3.5-flash-lite');
    expect(useSettingsStore.getState().settings.ai.provider.provider).toBe('vertex-ai');
  });

  it('supports selecting models, locks visionModel until customized in advanced, and edits active baseUrl / clearCache', async () => {
    const host = await setup();
    // Removed noisy fields are absent from the UI.
    expect(screen.queryByLabelText('Temperature')).toBeNull();
    expect(screen.queryByLabelText('思考预算（token，0 = 关闭）')).toBeNull();
    expect(screen.queryByLabelText('API 超时时间（ms，≥ 1000）')).toBeNull();
    expect(screen.queryByRole('switch', { name: '缓存解析结果' })).toBeNull();
    expect(screen.queryByText('API 版本')).toBeNull();

    // Advanced disclosure is collapsed by default.
    const adv = screen.getByTestId('ai-advanced-disclosure') as HTMLDetailsElement;
    expect(adv.open).toBe(false);

    // Select gemini-3.8-flash on top-level 模型 → visionModel updates in lockstep while uncustomized.
    fireEvent.click(screen.getByRole('button', { name: '模型 选项' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'gemini-3.8-flash' }));
    expect(screen.getByLabelText('模型')).toHaveValue('gemini-3.8-flash');
    expect(screen.getByLabelText('视觉模型')).toHaveValue('gemini-3.8-flash');

    // Open ▸ 高级 and customize 视觉模型 + Base URL + 清空解析缓存.
    fireEvent.click(adv.querySelector('summary')!);
    type('视觉模型', 'gemini-custom-vision');
    expect(screen.getByLabelText('视觉模型')).toHaveValue('gemini-custom-vision');

    // Changing 模型 afterwards preserves customized 视觉模型.
    type('模型', 'gemini-3.5-flash-lite');
    expect(screen.getByLabelText('视觉模型')).toHaveValue('gemini-custom-vision');

    // Clearing 视觉模型 and editing 模型 re-syncs visionModel in lockstep.
    type('视觉模型', '');
    type('模型', 'gemini-3.8-flash');
    expect(screen.getByLabelText('视觉模型')).toHaveValue('gemini-3.8-flash');

    // Re-customize visionModel and set Gemini baseUrl in ▸ 高级, plus test clearCache.
    const clearSpy = vi.spyOn(host.ai, 'clearCache');
    type('视觉模型', 'gemini-custom-vision');
    type('Base URL（可选，代理用）', 'https://proxy.example.com');
    fireEvent.click(screen.getByRole('button', { name: '清空解析缓存' }));
    await waitFor(() => expect(clearSpy).toHaveBeenCalledTimes(1));

    type('API Key', 'AIza-key');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(async () => expect((await host.settings.get()).ai.visionModel).toBe('gemini-custom-vision'));
    const saved = (await host.settings.get()).ai;
    expect(saved.explainModel).toBe('gemini-3.8-flash');
    expect(saved.visionModel).toBe('gemini-custom-vision');
    expect(saved.provider).toEqual({
      provider: 'gemini-api',
      apiKey: 'AIza-key',
      baseUrl: 'https://proxy.example.com',
      apiVersion: 'v1beta',
    });
  });
});

describe('AiProviderForm — pure helpers', () => {
  it('isValidServiceAccountJson', () => {
    expect(isValidServiceAccountJson(VALID_SA)).toBe(true);
    expect(isValidServiceAccountJson('{}')).toBe(false);
    expect(isValidServiceAccountJson('not json')).toBe(false);
    expect(isValidServiceAccountJson(JSON.stringify({ client_email: 'a' }))).toBe(false);
  });

  it('draftFromSettings sanitizes hidden fields so Save is never blocked by stale invalid values', () => {
    const sanitized = draftFromSettings({
      ...DEFAULT_SETTINGS.ai,
      visionModel: '   ',
      thinkingBudget: -5,
      timeoutMs: 250,
      cacheEnabled: false,
    });
    expect(sanitized.visionModel).toBe(DEFAULT_SETTINGS.ai.explainModel);
    expect(sanitized.thinkingBudget).toBe('');
    expect(sanitized.timeoutMs).toBe(30000);
    expect(sanitized.cacheEnabled).toBe(true);
    expect(
      validateAiDraft(
        { ...sanitized, gemini: { ...sanitized.gemini, apiKey: 'AIza-valid' } },
        { vertexAdc: true },
      ),
    ).toEqual({});
  });

  it('validateAiDraft flags ADC when unavailable, bad thinking budgets, and invalid timeoutMs', () => {
    const base = draftFromSettings(DEFAULT_SETTINGS.ai);
    const d = { ...base, provider: 'vertex-ai' as const, vertex: { ...base.vertex, project: 'p', authKind: 'adc' as const }, thinkingBudget: '-3', timeoutMs: 500 };
    expect(validateAiDraft(d, { vertexAdc: false })).toEqual({
      authKind: 'settings.ai.adcUnavailable',
      thinkingBudget: 'settings.invalidNumber',
      timeoutMs: 'settings.invalidNumber',
    });
    expect(validateAiDraft({ ...d, thinkingBudget: '1024', timeoutMs: 30000 }, { vertexAdc: true })).toEqual({});
  });

  it('providerFromDraft keeps only the selected variant', () => {
    const base = draftFromSettings(DEFAULT_SETTINGS.ai);
    const d = { ...base, provider: 'vertex-ai' as const, gemini: { ...base.gemini, apiKey: 'leak?' }, vertex: { ...base.vertex, authKind: 'express-api-key' as const, expressKey: 'k', project: 'ignored' } };
    expect(providerFromDraft(d)).toEqual({ provider: 'vertex-ai', location: 'global', auth: { kind: 'express-api-key', apiKey: 'k' } });
  });
});
