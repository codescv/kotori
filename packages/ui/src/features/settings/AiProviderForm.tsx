/**
 * AI provider settings: Gemini API Key | Vertex AI (segmented), with a Vertex
 * sub-form (project, location, auth kind: access token / service-account JSON
 * / express API key on every host, ADC only when `capabilities.vertexAdc`),
 * model + generation options, a "test connection" round-trip
 * (`settings.testAi(draft)`) and Save (provider object replaced wholesale).
 *
 * The draft keeps both variants side by side so switching back and forth does
 * not lose what the user typed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AiConnectionTestResult, AiProviderSettings, AiSettings, HostCapabilities, TargetLanguage, VertexAuth } from '@kotori/core';
import { Button } from '../../components/m3/Button';
import { IconButton } from '../../components/m3/IconButton';
import { Menu } from '../../components/m3/Menu';
import { CircularProgress } from '../../components/m3/Progress';
import { SegmentedButton } from '../../components/m3/SegmentedButton';
import { TextField } from '../../components/m3/TextField';
import { useHost } from '../../host/HostContext';
import { useT, type MessageKey } from '../../i18n';
import { useSettingsStore } from '../../stores/settings';
import { showSnackbar } from '../../stores/snackbar';
import { SettingsDisclosure } from './fields';

export type ProviderKind = AiProviderSettings['provider'];
export type AuthKind = VertexAuth['kind'];

/** Editable form state for both provider variants. */
export interface AiDraft {
  readonly provider: ProviderKind;
  readonly gemini: { readonly apiKey: string; readonly baseUrl: string; readonly apiVersion: 'v1' | 'v1beta' };
  readonly vertex: {
    readonly project: string;
    readonly location: string;
    readonly authKind: AuthKind;
    readonly accessToken: string;
    readonly saJson: string;
    readonly expressKey: string;
    readonly baseUrl: string;
  };
  readonly explainModel: string;
  readonly visionModel: string;
  readonly temperature: number;
  /** Empty string = model default. */
  readonly thinkingBudget: string;
  readonly targetLanguage: TargetLanguage;
  readonly cacheEnabled: boolean;
  readonly timeoutMs: number;
}

export type AiDraftErrors = Partial<
  Record<'apiKey' | 'project' | 'location' | 'accessToken' | 'saJson' | 'expressKey' | 'explainModel' | 'visionModel' | 'thinkingBudget' | 'timeoutMs' | 'authKind', MessageKey>
>;

/** Settings → draft (missing variant fields get sensible defaults; hidden fields are sanitized). */
export function draftFromSettings(ai: AiSettings): AiDraft {
  const p = ai.provider;
  const thinkingBudget =
    ai.thinkingBudget !== undefined && Number.isInteger(ai.thinkingBudget) && ai.thinkingBudget >= 0
      ? String(ai.thinkingBudget)
      : '';
  return {
    provider: p.provider,
    gemini: {
      apiKey: p.provider === 'gemini-api' ? p.apiKey : '',
      baseUrl: p.provider === 'gemini-api' ? (p.baseUrl ?? '') : '',
      apiVersion: p.provider === 'gemini-api' ? (p.apiVersion ?? 'v1beta') : 'v1beta',
    },
    vertex: {
      project: p.provider === 'vertex-ai' ? (p.project ?? '') : '',
      location: p.provider === 'vertex-ai' ? p.location : 'global',
      authKind: p.provider === 'vertex-ai' ? p.auth.kind : 'access-token',
      accessToken: p.provider === 'vertex-ai' && p.auth.kind === 'access-token' ? p.auth.accessToken : '',
      saJson: p.provider === 'vertex-ai' && p.auth.kind === 'service-account-json' ? p.auth.json : '',
      expressKey: p.provider === 'vertex-ai' && p.auth.kind === 'express-api-key' ? p.auth.apiKey : '',
      baseUrl: p.provider === 'vertex-ai' ? (p.baseUrl ?? '') : '',
    },
    explainModel: ai.explainModel,
    visionModel: ai.visionModel.trim() ? ai.visionModel : ai.explainModel,
    temperature: Number.isFinite(ai.temperature) ? Math.min(2, Math.max(0, ai.temperature)) : 0.2,
    thinkingBudget,
    targetLanguage: ai.targetLanguage,
    cacheEnabled: true,
    timeoutMs: Number.isInteger(ai.timeoutMs) && ai.timeoutMs >= 1000 ? ai.timeoutMs : 30000,
  };
}

/** Check a service-account key: valid JSON object with `client_email` and `private_key`. */
export function isValidServiceAccountJson(json: string): boolean {
  try {
    const v: unknown = JSON.parse(json);
    if (typeof v !== 'object' || v === null) return false;
    const o = v as Record<string, unknown>;
    return typeof o['client_email'] === 'string' && o['client_email'] !== '' && typeof o['private_key'] === 'string' && o['private_key'] !== '';
  } catch {
    return false;
  }
}

/** Field-level validation for the draft. Empty object = valid. */
export function validateAiDraft(d: AiDraft, caps: Pick<HostCapabilities, 'vertexAdc'>): AiDraftErrors {
  const e: Record<string, MessageKey> = {};
  if (d.provider === 'gemini-api') {
    if (!d.gemini.apiKey.trim()) e['apiKey'] = 'settings.ai.required';
  } else {
    const v = d.vertex;
    if (!v.location.trim()) e['location'] = 'settings.ai.required';
    if (v.authKind !== 'express-api-key' && !v.project.trim()) e['project'] = 'settings.ai.required';
    if (v.authKind === 'access-token' && !v.accessToken.trim()) e['accessToken'] = 'settings.ai.required';
    if (v.authKind === 'service-account-json') {
      if (!v.saJson.trim()) e['saJson'] = 'settings.ai.required';
      else if (!isValidServiceAccountJson(v.saJson)) e['saJson'] = 'settings.ai.invalidJson';
    }
    if (v.authKind === 'express-api-key' && !v.expressKey.trim()) e['expressKey'] = 'settings.ai.required';
    if (v.authKind === 'adc' && !caps.vertexAdc) e['authKind'] = 'settings.ai.adcUnavailable';
  }
  if (!d.explainModel.trim()) e['explainModel'] = 'settings.ai.required';
  if (!d.visionModel.trim()) e['visionModel'] = 'settings.ai.required';
  if (d.thinkingBudget.trim() !== '') {
    const n = Number(d.thinkingBudget);
    if (!Number.isInteger(n) || n < 0) e['thinkingBudget'] = 'settings.invalidNumber';
  }
  if (!Number.isInteger(d.timeoutMs) || d.timeoutMs < 1000) {
    e['timeoutMs'] = 'settings.invalidNumber';
  }
  return e;
}

/** Draft → `AiProviderSettings` (only the selected variant, no stale fields). */
export function providerFromDraft(d: AiDraft): AiProviderSettings {
  if (d.provider === 'gemini-api') {
    const g = d.gemini;
    return {
      provider: 'gemini-api',
      apiKey: g.apiKey.trim(),
      ...(g.baseUrl.trim() ? { baseUrl: g.baseUrl.trim() } : {}),
      apiVersion: g.apiVersion,
    };
  }
  const v = d.vertex;
  const auth: VertexAuth =
    v.authKind === 'access-token'
      ? { kind: 'access-token', accessToken: v.accessToken.trim() }
      : v.authKind === 'service-account-json'
        ? { kind: 'service-account-json', json: v.saJson.trim() }
        : v.authKind === 'express-api-key'
          ? { kind: 'express-api-key', apiKey: v.expressKey.trim() }
          : { kind: 'adc' };
  return {
    provider: 'vertex-ai',
    ...(v.authKind !== 'express-api-key' && v.project.trim() ? { project: v.project.trim() } : {}),
    location: v.location.trim(),
    auth,
    ...(v.baseUrl.trim() ? { baseUrl: v.baseUrl.trim() } : {}),
  };
}

/** Draft → full `AiSettings`. */
export function aiSettingsFromDraft(d: AiDraft): AiSettings {
  const budget = d.thinkingBudget.trim() === '' ? undefined : Number(d.thinkingBudget);
  return {
    provider: providerFromDraft(d),
    explainModel: d.explainModel.trim(),
    visionModel: d.visionModel.trim(),
    temperature: d.temperature,
    ...(budget !== undefined ? { thinkingBudget: budget } : {}),
    targetLanguage: d.targetLanguage,
    cacheEnabled: d.cacheEnabled,
    timeoutMs: d.timeoutMs,
  };
}

const LANGS: readonly { value: TargetLanguage; label: string }[] = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
];

export const MODEL_PRESETS: readonly string[] = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
];

function ModelComboField(props: {
  readonly label: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly error?: string | undefined;
}) {
  const t = useT();
  const { label, value, onValueChange, error } = props;
  return (
    <TextField
      label={label}
      list="k-ai-model-presets"
      value={value}
      onValueChange={onValueChange}
      error={error}
      trailing={
        <Menu
          align="end"
          items={MODEL_PRESETS.map((m) => ({
            key: m,
            label: m,
            selected: value.trim() === m,
            onSelect: () => onValueChange(m),
          }))}
          trigger={({ open, toggle }) => (
            <IconButton icon={open ? 'expandLess' : 'expandMore'} label={t('settings.ai.modelOptions', { label })} size="small" onClick={toggle} />
          )}
        />
      }
    />
  );
}

export function AiProviderForm() {
  const host = useHost();
  const t = useT();
  const caps = host.info.capabilities;
  const ai = useSettingsStore((s) => s.settings.ai);
  const loaded = useSettingsStore((s) => s.loaded);
  const update = useSettingsStore((s) => s.update);

  const [draft, setDraft] = useState<AiDraft>(() => draftFromSettings(ai));
  const [dirty, setDirty] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<AiConnectionTestResult | undefined>();
  const testSeqRef = useRef(0);
  const testedCandidateJsonRef = useRef<string | null>(null);
  // Synchronous in-flight locks: prevent same-frame double clicks from issuing concurrent save / test calls.
  const savingRef = useRef(false);
  const testingRef = useRef(false);
  const editSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const invalidateTest = useCallback((): void => {
    testSeqRef.current += 1;
    testedCandidateJsonRef.current = null;
    testingRef.current = false;
    setTesting(false);
    setResult(undefined);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
    };
  }, []);

  // Re-sync from the host while the user has not started editing.
  useEffect(() => {
    if (!dirty) {
      const nextDraft = draftFromSettings(ai);
      setDraft(nextDraft);
      if (
        testedCandidateJsonRef.current !== null &&
        JSON.stringify(aiSettingsFromDraft(nextDraft)) !== testedCandidateJsonRef.current
      ) {
        invalidateTest();
      }
    }
  }, [ai, loaded, dirty, invalidateTest]);

  const errors = useMemo(() => validateAiDraft(draft, caps), [draft, caps]);
  const valid = Object.keys(errors).length === 0;
  const err = (k: keyof AiDraftErrors): string | undefined => {
    const key = errors[k];
    return attempted && key ? t(key) : undefined;
  };

  const edit = (patch: Partial<AiDraft>): void => {
    editSeqRef.current += 1;
    setDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
    invalidateTest();
  };
  const editGemini = (patch: Partial<AiDraft['gemini']>): void => {
    editSeqRef.current += 1;
    setDraft((d) => ({ ...d, gemini: { ...d.gemini, ...patch } }));
    setDirty(true);
    invalidateTest();
  };
  const editVertex = (patch: Partial<AiDraft['vertex']>): void => {
    editSeqRef.current += 1;
    setDraft((d) => ({ ...d, vertex: { ...d.vertex, ...patch } }));
    setDirty(true);
    invalidateTest();
  };
  const editExplainModel = (explainModel: string): void => {
    editSeqRef.current += 1;
    setDraft((d) => {
      const syncVision = d.visionModel === d.explainModel || d.visionModel.trim() === '';
      return {
        ...d,
        explainModel,
        ...(syncVision ? { visionModel: explainModel } : {}),
      };
    });
    setDirty(true);
    invalidateTest();
  };

  const test = async (): Promise<void> => {
    if (testingRef.current) return;
    setAttempted(true);
    if (!valid) return;
    testingRef.current = true;
    const seq = ++testSeqRef.current;
    setTesting(true);
    setResult(undefined);
    try {
      const candidate = aiSettingsFromDraft(draft);
      testedCandidateJsonRef.current = JSON.stringify(candidate);
      const res = await host.settings.testAi(candidate);
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setResult(res);
    } catch (e) {
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setResult({ ok: false, model: draft.explainModel.trim(), latencyMs: 0, message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (seq === testSeqRef.current) {
        testingRef.current = false;
        if (mountedRef.current) setTesting(false);
      }
    }
  };

  const save = async (): Promise<void> => {
    if (savingRef.current || !dirty) return;
    setAttempted(true);
    if (!valid) return;
    savingRef.current = true;
    const saveSeq = editSeqRef.current;
    setSaving(true);
    try {
      const next = aiSettingsFromDraft(draft);
      await update(host, { ai: next });
      if (!mountedRef.current) return;
      if (editSeqRef.current === saveSeq) {
        setDirty(false);
        setAttempted(false);
      }
      showSnackbar(t('settings.saved'));
    } catch (e) {
      if (!mountedRef.current) return;
      showSnackbar(t('common.error', { message: e instanceof Error ? e.message : String(e) }), { tone: 'error' });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const clearCache = async (): Promise<void> => {
    try {
      const { removed } = await host.ai.clearCache();
      showSnackbar(t('settings.ai.cacheCleared', { count: removed }));
    } catch (e) {
      showSnackbar(t('common.error', { message: e instanceof Error ? e.message : String(e) }), { tone: 'error' });
    }
  };

  const authKinds: readonly AuthKind[] = caps.vertexAdc ? ['access-token', 'service-account-json', 'express-api-key', 'adc'] : ['access-token', 'service-account-json', 'express-api-key'];
  const secretType = reveal ? 'text' : 'password';
  const revealBtn = <IconButton icon={reveal ? 'visibilityOff' : 'visibility'} label={reveal ? t('settings.ai.hide') : t('settings.ai.reveal')} size="small" onClick={() => setReveal((r) => !r)} />;

  return (
    <form
      className="k-ai-form"
      aria-label={t('settings.section.ai')}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <SegmentedButton<ProviderKind>
        label={t('settings.ai.provider')}
        value={draft.provider}
        onChange={(provider) => {
          if (provider !== draft.provider) edit({ provider });
        }}
        segments={[
          { value: 'gemini-api', label: t('settings.ai.gemini'), icon: 'key' },
          { value: 'vertex-ai', label: t('settings.ai.vertex'), icon: 'cloud' },
        ]}
      />

      {draft.provider === 'gemini-api' ? (
        <div className="k-ai-form__group" data-testid="gemini-fields">
          <TextField
            label={t('settings.ai.apiKey')}
            value={draft.gemini.apiKey}
            type={secretType}
            autoComplete="off"
            onValueChange={(apiKey) => editGemini({ apiKey })}
            supportingText={t('settings.ai.apiKeyHelp')}
            error={err('apiKey')}
            trailing={revealBtn}
          />
        </div>
      ) : (
        <div className="k-ai-form__group" data-testid="vertex-fields">
          <div className="k-ai-form__row">
            <TextField
              label={t('settings.ai.project')}
              value={draft.vertex.project}
              disabled={draft.vertex.authKind === 'express-api-key'}
              onValueChange={(project) => editVertex({ project })}
              error={err('project')}
              supportingText={draft.vertex.authKind === 'express-api-key' ? t('settings.ai.expressHelp') : undefined}
            />
            <TextField label={t('settings.ai.location')} value={draft.vertex.location} onValueChange={(location) => editVertex({ location })} error={err('location')} />
          </div>
          <div className="k-ai-form__auth">
            <span className="k-label-large">{t('settings.ai.authKind')}</span>
            <SegmentedButton<AuthKind>
              dense
              className="k-ai-form__auth-kinds"
              label={t('settings.ai.authKind')}
              value={draft.vertex.authKind}
              onChange={(authKind) => {
                if (authKind !== draft.vertex.authKind) editVertex({ authKind });
              }}
              segments={authKinds.map((k) => ({ value: k, label: t(`settings.ai.auth.${k}`) }))}
            />
            {err('authKind') && <p className="k-error-text">{err('authKind')}</p>}
          </div>
          {draft.vertex.authKind === 'access-token' && (
            <TextField label={t('settings.ai.accessToken')} value={draft.vertex.accessToken} type={secretType} autoComplete="off" onValueChange={(accessToken) => editVertex({ accessToken })} error={err('accessToken')} trailing={revealBtn} />
          )}
          {draft.vertex.authKind === 'service-account-json' && (
            <TextField
              multiline
              rows={6}
              label={t('settings.ai.saJson')}
              value={draft.vertex.saJson}
              spellCheck={false}
              onValueChange={(saJson) => editVertex({ saJson })}
              supportingText={t('settings.ai.saJsonHelp')}
              error={err('saJson')}
            />
          )}
          {draft.vertex.authKind === 'express-api-key' && (
            <TextField label={t('settings.ai.expressKey')} value={draft.vertex.expressKey} type={secretType} autoComplete="off" onValueChange={(expressKey) => editVertex({ expressKey })} error={err('expressKey')} trailing={revealBtn} />
          )}
          {draft.vertex.authKind === 'adc' && <p className="k-muted k-body-medium">{t('settings.ai.adcHelp')}</p>}
        </div>
      )}

      <div className="k-ai-form__group">
        <ModelComboField label={t('settings.ai.model')} value={draft.explainModel} onValueChange={editExplainModel} error={err('explainModel')} />
        <datalist id="k-ai-model-presets">
          {MODEL_PRESETS.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <div className="k-ai-form__inline">
          <span className="k-label-large">{t('settings.ai.targetLanguage')}</span>
          <SegmentedButton<TargetLanguage>
            dense
            label={t('settings.ai.targetLanguage')}
            value={draft.targetLanguage}
            onChange={(targetLanguage) => {
              if (targetLanguage !== draft.targetLanguage) edit({ targetLanguage });
            }}
            segments={LANGS}
          />
        </div>
      </div>

      <SettingsDisclosure testId="ai-advanced-disclosure">
        <TextField
          label={t('settings.ai.baseUrl')}
          value={draft.provider === 'gemini-api' ? draft.gemini.baseUrl : draft.vertex.baseUrl}
          type="url"
          placeholder={draft.provider === 'gemini-api' ? 'https://generativelanguage.googleapis.com' : 'https://aiplatform.googleapis.com'}
          onValueChange={(baseUrl) => (draft.provider === 'gemini-api' ? editGemini({ baseUrl }) : editVertex({ baseUrl }))}
        />
        <ModelComboField label={t('settings.ai.visionModel')} value={draft.visionModel} onValueChange={(visionModel) => edit({ visionModel })} error={err('visionModel')} />
        <Button variant="text" icon="delete" data-testid="ai-clear-cache-btn" onClick={() => void clearCache()}>
          {t('settings.ai.clearCache')}
        </Button>
      </SettingsDisclosure>

      {result && (
        <p className={result.ok ? 'k-ai-form__result is-ok' : 'k-ai-form__result is-fail'} role="status" data-testid="ai-test-result">
          {result.ok ? t('settings.ai.testOk', { model: result.model, ms: Math.round(result.latencyMs) }) : t('settings.ai.testFail', { message: result.message })}
        </p>
      )}

      <div className="k-ai-form__actions">
        {dirty && <span className="k-muted k-body-small">{t('settings.ai.dirty')}</span>}
        <span className="k-spacer" />
        {dirty && (
          <Button
            variant="text"
            disabled={saving}
            onClick={() => {
              if (savingRef.current) return;
              editSeqRef.current += 1;
              setDraft(draftFromSettings(ai));
              setDirty(false);
              setAttempted(false);
              invalidateTest();
            }}
          >
            {t('settings.ai.reset')}
          </Button>
        )}
        <Button variant="outlined" {...(testing ? {} : { icon: 'sparkle' as const })} disabled={testing} aria-busy={testing || undefined} onClick={() => void test()}>
          {testing ? (
            <span className="k-row">
              <CircularProgress size={18} /> {t('settings.ai.testing')}
            </span>
          ) : (
            t('settings.ai.test')
          )}
        </Button>
        <Button type="submit" icon="check" disabled={saving || !dirty} aria-busy={saving || undefined} data-testid="ai-save-btn">
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}
