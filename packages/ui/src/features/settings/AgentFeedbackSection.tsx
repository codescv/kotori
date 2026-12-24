/**
 * Footer control + M3 dialog for configuring the local-only Agent Feedback Email
 * (`localStorage` key `kotori_agent_feedback_email`) and launching a pre-prefixed
 * `kotori: [vX.Y.Z] <summary>` email to the Vibe Coding dispatcher.
 *
 * The dialog collects 标题 (title), 问题描述 (issue description) and an optional
 * image (增加图片); on Android the image is attached natively via `ACTION_SEND`.
 */
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Button } from '../../components/m3/Button';
import { Dialog } from '../../components/m3/Dialog';
import { IconButton } from '../../components/m3/IconButton';
import { Switch } from '../../components/m3/Switch';
import { TextField } from '../../components/m3/TextField';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';
import { showSnackbar } from '../../stores/snackbar';
import {
  AGENT_FEEDBACK_EMAIL_PLACEHOLDER,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  buildAgentFeedbackEmail,
  buildAgentFeedbackSubject,
  deriveFeedbackSummary,
  isValidFeedbackEmail,
  launchAgentFeedbackMailto,
  readAgentFeedbackAttachment,
  readAgentFeedbackEmail,
  writeAgentFeedbackEmail,
  type AgentFeedbackAttachment,
} from './agentFeedback';
import { exportRecentWebLogs } from './webDiagLog';

export function AgentFeedbackSection() {
  const t = useT();
  const host = useHost();
  const [open, setOpen] = useState(false);
  const [savedEmail, setSavedEmail] = useState<string>(() => readAgentFeedbackEmail());
  const [email, setEmail] = useState<string>(() => readAgentFeedbackEmail());
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [summaryError, setSummaryError] = useState<string | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [attachment, setAttachment] = useState<AgentFeedbackAttachment | undefined>(undefined);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [readingImage, setReadingImage] = useState(false);
  // Decided once per open: with a valid saved email the dialog opens on 标题, so
  // the user starts writing feedback instead of landing in the configured email box.
  const [focusSummaryOnOpen, setFocusSummaryOnOpen] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  // Synchronous in-flight locks: React state alone only disables the button after re-render.
  const sendingRef = useRef(false);
  const readingImageRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pickImage = (): void => {
    if (sendingRef.current || readingImageRef.current) return;
    imageInputRef.current?.click();
  };

  const handleImageChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    // Reset so picking the same file again still fires `change`.
    input.value = '';
    if (!file || sendingRef.current || readingImageRef.current) return;
    if (file.type && !file.type.startsWith('image/')) {
      showSnackbar(t('settings.feedback.imageInvalid'), { tone: 'error' });
      return;
    }
    if (file.size > AGENT_FEEDBACK_MAX_IMAGE_BYTES) {
      showSnackbar(t('settings.feedback.imageTooLarge'), { tone: 'error' });
      return;
    }
    readingImageRef.current = true;
    setReadingImage(true);
    try {
      const picked = await readAgentFeedbackAttachment(file);
      if (!mountedRef.current) return;
      setAttachment(picked);
      setSummaryError(undefined);
    } catch (e) {
      if (!mountedRef.current) return;
      showSnackbar(e instanceof Error ? e.message : String(e), { tone: 'error' });
    } finally {
      readingImageRef.current = false;
      if (mountedRef.current) setReadingImage(false);
    }
  };

  const openDialog = (): void => {
    if (sendingRef.current) return;
    const current = readAgentFeedbackEmail();
    sendingRef.current = false;
    setSending(false);
    setSavedEmail(current);
    setEmail(current);
    setEmailError(undefined);
    setSummaryError(undefined);
    setFocusSummaryOnOpen(isValidFeedbackEmail(current));
    setOpen(true);
  };

  const closeDialog = (): void => {
    if (sendingRef.current) return;
    setOpen(false);
    setEmailError(undefined);
    setSummaryError(undefined);
  };

  const handleSaveEmail = (): void => {
    if (sendingRef.current) return;
    const trimmed = email.trim();
    if (trimmed === '') {
      writeAgentFeedbackEmail('');
      setSavedEmail('');
      setEmail('');
      setEmailError(undefined);
      showSnackbar(t('settings.feedback.emailCleared'), { tone: 'info' });
      return;
    }
    if (!isValidFeedbackEmail(trimmed)) {
      setEmailError(t('settings.feedback.emailInvalid'));
      return;
    }
    const persisted = writeAgentFeedbackEmail(trimmed);
    setSavedEmail(persisted);
    setEmail(persisted);
    setEmailError(undefined);
    showSnackbar(t('settings.feedback.emailSaved'), { tone: 'info' });
  };

  const handleSend = async (): Promise<void> => {
    if (sendingRef.current || readingImageRef.current) return;
    const trimmedEmail = email.trim();
    if (!isValidFeedbackEmail(trimmedEmail)) {
      setEmailError(t('settings.feedback.emailInvalid'));
      return;
    }
    if (summary.trim().length === 0 && details.trim().length === 0 && !attachment) {
      setSummaryError(t('settings.feedback.summaryRequired'));
      return;
    }
    sendingRef.current = true;
    setSending(true);
    try {
      const persisted = writeAgentFeedbackEmail(trimmedEmail);
      setSavedEmail(persisted);
      setEmail(persisted);
      setEmailError(undefined);
      setSummaryError(undefined);

      const baseFeedback = buildAgentFeedbackEmail(
        {
          email: persisted,
          summary,
          details,
          version: host.info.version,
          platform: host.info.platform,
          os: host.info.os,
        },
        attachment,
      );
      const webLogText = includeLogs ? exportRecentWebLogs() : undefined;
      const feedback = {
        ...baseFeedback,
        includeLogs,
        ...(webLogText ? { webLogText } : {}),
      };

      const result = await launchAgentFeedbackMailto(host, feedback.mailtoUrl, feedback);
      if (!mountedRef.current) return;
      if (result?.mode === 'share' && result?.copiedRecipient) {
        showSnackbar(t('settings.feedback.iosShareCopied'), { tone: 'info' });
      } else {
        showSnackbar(t('settings.feedback.launched'), { tone: 'info' });
      }
      setSummary('');
      setDetails('');
      setAttachment(undefined);
      setIncludeLogs(true);
      setOpen(false);
    } catch (e) {
      if (mountedRef.current) {
        showSnackbar(e instanceof Error ? e.message : String(e), { tone: 'error' });
      }
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  const previewSummary = deriveFeedbackSummary(summary, details);
  const previewSubject = buildAgentFeedbackSubject(previewSummary, host.info.version, host.info.platform);

  return (
    <div className="k-agent-feedback" data-testid="settings-agent-feedback">
      <div className="k-agent-feedback__row">
        <div className="k-agent-feedback__status">
          <span className="k-label-large">{t('settings.feedback.title')}</span>
          <span className="k-body-small k-muted" data-testid="agent-feedback-status">
            {savedEmail
              ? t('settings.feedback.statusConfigured', { email: savedEmail })
              : t('settings.feedback.statusUnconfigured')}
          </span>
        </div>
        <div className="k-agent-feedback__actions">
          <Button
            variant="tonal"
            icon="send"
            disabled={sending}
            onClick={openDialog}
            data-testid="open-agent-feedback-btn"
          >
            {t('settings.feedback.trigger')}
          </Button>
        </div>
      </div>

      <Dialog
        open={open}
        onClose={closeDialog}
        title={t('settings.feedback.dialogTitle')}
        icon="send"
        className="k-agent-feedback-dialog"
        data-testid="agent-feedback-dialog"
        actions={
          <>
            <Button variant="text" disabled={sending} onClick={closeDialog} data-testid="cancel-agent-feedback-btn">
              {t('common.cancel')}
            </Button>
            <Button
              variant="tonal"
              disabled={sending}
              onClick={handleSaveEmail}
              data-testid="save-agent-feedback-email-btn"
            >
              {t('settings.feedback.saveEmail')}
            </Button>
            <Button
              variant="filled"
              icon="send"
              disabled={sending || readingImage}
              aria-busy={sending || undefined}
              onClick={() => void handleSend()}
              data-testid="send-agent-feedback-btn"
            >
              {t('settings.feedback.sendEmail')}
            </Button>
          </>
        }
      >
        <TextField
          label={t('settings.feedback.emailLabel')}
          placeholder={AGENT_FEEDBACK_EMAIL_PLACEHOLDER}
          type="email"
          autoComplete="email"
          value={email}
          onValueChange={(next) => {
            setEmail(next);
            if (emailError) setEmailError(undefined);
          }}
          error={emailError}
          supportingText={t('settings.feedback.emailHelp')}
          data-testid="agent-feedback-email-input"
        />
        <TextField
          label={t('settings.feedback.summaryLabel')}
          placeholder={t('settings.feedback.summaryPlaceholder')}
          value={summary}
          onValueChange={(next) => {
            setSummary(next);
            if (summaryError) setSummaryError(undefined);
          }}
          error={summaryError}
          data-autofocus={focusSummaryOnOpen ? 'true' : undefined}
          data-testid="agent-feedback-summary-input"
        />
        <TextField
          label={t('settings.feedback.detailsLabel')}
          placeholder={t('settings.feedback.detailsPlaceholder')}
          multiline
          rows={4}
          value={details}
          onValueChange={(next) => {
            setDetails(next);
            if (summaryError) setSummaryError(undefined);
          }}
          supportingText={t('settings.feedback.subjectPreview', { subject: previewSubject })}
          data-testid="agent-feedback-details-input"
        />
        <div className="k-agent-feedback__image" data-testid="agent-feedback-image">
          <span className="k-label-large">{t('settings.feedback.imageLabel')}</span>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(event) => void handleImageChange(event)}
            data-testid="agent-feedback-image-input"
          />
          <div className="k-agent-feedback__image-row">
            <Button
              variant="outlined"
              icon={attachment ? 'refresh' : 'add'}
              disabled={sending || readingImage}
              onClick={pickImage}
              data-testid="agent-feedback-add-image-btn"
            >
              {attachment ? t('settings.feedback.changeImage') : t('settings.feedback.addImage')}
            </Button>
            {attachment && (
              <span className="k-agent-feedback__image-chip">
                <span className="k-body-small k-agent-feedback__image-name" data-testid="agent-feedback-image-name" title={attachment.name}>
                  {attachment.name}
                </span>
                <IconButton
                  icon="close"
                  size="small"
                  disabled={sending}
                  label={t('settings.feedback.removeImage')}
                  onClick={() => setAttachment(undefined)}
                  data-testid="agent-feedback-remove-image-btn"
                />
              </span>
            )}
          </div>
          <span className="k-body-small k-muted">{t('settings.feedback.imageHelp')}</span>
        </div>
        <Switch
          checked={includeLogs}
          onChange={setIncludeLogs}
          disabled={sending}
          label={t('settings.feedback.includeLogsLabel')}
          supportingText={t('settings.feedback.includeLogsHelp')}
          data-testid="agent-feedback-include-logs"
        />
      </Dialog>
    </div>
  );
}
