import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSnackbarStore } from '../../stores/snackbar';
import { renderWithHost, resetStores } from '../../test/utils';
import { AgentFeedbackSection } from './AgentFeedbackSection';
import { AGENT_FEEDBACK_EMAIL_STORAGE_KEY, writeAgentFeedbackEmail } from './agentFeedback';
import { clearWebDiagLogForTests, recordWebDiag } from './webDiagLog';

/** Types `text` one character at a time (each keystroke re-renders the section). */
function typeChars(el: HTMLElement, text: string): void {
  let value = (el as HTMLInputElement | HTMLTextAreaElement).value;
  for (const ch of text) {
    value += ch;
    fireEvent.change(el, { target: { value } });
    // Regression (v0.1.34): every keystroke used to yank focus back to the email box.
    expect(document.activeElement).toBe(el);
  }
}

function openDialog(): HTMLElement {
  fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
  return screen.getByTestId('agent-feedback-dialog');
}

describe('AgentFeedbackSection focus', () => {
  beforeEach(() => {
    resetStores();
    localStorage.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
  });
  afterEach(() => {
    cleanup();
    clearWebDiagLogForTests();
    localStorage.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
    delete (window as Window & { Capacitor?: unknown }).Capacitor;
  });

  it('without a saved email: opens on the email box, then keeps focus on 标题 / 问题描述 while typing', () => {
    renderWithHost(<AgentFeedbackSection />);
    const dialog = openDialog();
    const email = within(dialog).getByTestId('agent-feedback-email-input');
    const summary = within(dialog).getByTestId('agent-feedback-summary-input');
    const details = within(dialog).getByTestId('agent-feedback-details-input');
    expect(document.activeElement).toBe(email);
    expect(summary).not.toHaveAttribute('data-autofocus');

    typeChars(email, 'me@example.com');
    expect(email).toHaveValue('me@example.com');

    act(() => summary.focus());
    typeChars(summary, '输入框跳焦点');
    expect(summary).toHaveValue('输入框跳焦点');
    expect(document.activeElement).toBe(summary);

    act(() => details.focus());
    typeChars(details, '输入文字会自动跳到邮箱输入框');
    expect(details).toHaveValue('输入文字会自动跳到邮箱输入框');
    expect(document.activeElement).toBe(details);
    expect(email).toHaveValue('me@example.com');
  });

  it('with a saved valid email: opens on 标题 and keeps focus on each edited field', () => {
    writeAgentFeedbackEmail('agent@example.com');
    renderWithHost(<AgentFeedbackSection />);
    const dialog = openDialog();
    const email = within(dialog).getByTestId('agent-feedback-email-input');
    const summary = within(dialog).getByTestId('agent-feedback-summary-input');
    const details = within(dialog).getByTestId('agent-feedback-details-input');
    expect(email).toHaveValue('agent@example.com');
    expect(summary).toHaveAttribute('data-autofocus', 'true');
    expect(document.activeElement).toBe(summary);

    typeChars(summary, '左右滑动切换tab');
    act(() => details.focus());
    typeChars(details, 'abc\n第二行');
    expect(document.activeElement).toBe(details);
    expect(summary).toHaveValue('左右滑动切换tab');
    expect(details).toHaveValue('abc\n第二行');

    // Editing the saved email still works without focus jumping away from it.
    act(() => email.focus());
    typeChars(email, '.cn');
    expect(email).toHaveValue('agent@example.com.cn');
  });

  it('re-evaluates initial focus on each open (cleared email → email box)', () => {
    writeAgentFeedbackEmail('agent@example.com');
    renderWithHost(<AgentFeedbackSection />);
    let dialog = openDialog();
    expect(document.activeElement).toBe(within(dialog).getByTestId('agent-feedback-summary-input'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('agent-feedback-dialog')).toBeNull();

    writeAgentFeedbackEmail('');
    dialog = openDialog();
    expect(document.activeElement).toBe(within(dialog).getByTestId('agent-feedback-email-input'));
    expect(within(dialog).getByTestId('agent-feedback-summary-input')).not.toHaveAttribute('data-autofocus');
  });

  it('defaults diagnostic logs toggle ON, routes log-only native sends, keeps content gate, and shows iOS share toast', async () => {
    writeAgentFeedbackEmail('agent@example.com');
    recordWebDiag('TORRENT', 'peer error api_key=secretKey99');
    const sendFeedbackEmail = vi.fn(async (_opts: unknown) => ({ ok: true, mode: 'share', copiedRecipient: true }));
    (window as Window & { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { KotoriTorrent: { sendFeedbackEmail } },
    };

    const { host } = renderWithHost(<AgentFeedbackSection />);
    const openExternalSpy = vi.spyOn(host.files, 'openExternal');
    const dialog = openDialog();

    const logSwitch = within(dialog).getByTestId('agent-feedback-include-logs');
    expect(logSwitch).toHaveAttribute('aria-checked', 'true');

    // Toggle ON must NOT bypass the title/details/image content gate.
    fireEvent.click(within(dialog).getByTestId('send-agent-feedback-btn'));
    expect(within(dialog).getByRole('alert')).toBeInTheDocument();
    expect(sendFeedbackEmail).not.toHaveBeenCalled();

    // Native log-only send (no image) -> routes to KotoriTorrent.sendFeedbackEmail with includeLogs + webLogText
    fireEvent.change(within(dialog).getByTestId('agent-feedback-summary-input'), {
      target: { value: '视频解码卡顿' },
    });
    fireEvent.click(within(dialog).getByTestId('send-agent-feedback-btn'));

    await waitFor(() => expect(sendFeedbackEmail).toHaveBeenCalledTimes(1));
    expect(openExternalSpy).not.toHaveBeenCalled();
    const payload = sendFeedbackEmail.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.email).toBe('agent@example.com');
    expect(payload.includeLogs).toBe(true);
    expect(payload.base64).toBeUndefined();
    expect(String(payload.webLogText ?? '')).toContain('[TORRENT] peer error api_key=<redacted>');
    expect(String(payload.webLogText ?? '')).not.toContain('secretKey99');
    expect(useSnackbarStore.getState().queue[0]?.text).toContain('Gmail');

    // Reopen, toggle logs OFF, no image -> falls back to mailto: via openExternal
    const reopened = openDialog();
    const reopenedSwitch = within(reopened).getByTestId('agent-feedback-include-logs');
    expect(reopenedSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(reopenedSwitch);
    expect(reopenedSwitch).toHaveAttribute('aria-checked', 'false');

    fireEvent.change(within(reopened).getByTestId('agent-feedback-summary-input'), {
      target: { value: '无日志纯文本反馈' },
    });
    fireEvent.click(within(reopened).getByTestId('send-agent-feedback-btn'));
    await waitFor(() => expect(openExternalSpy).toHaveBeenCalledTimes(1));
    expect(sendFeedbackEmail).toHaveBeenCalledTimes(1);
  });

  it('locks synchronously on rapid double-click (mailto & error retry) so feedback is only launched once', async () => {
    writeAgentFeedbackEmail('agent@example.com');
    const { host } = renderWithHost(<AgentFeedbackSection />);

    let resolveOpen!: () => void;
    let rejectSecond!: (err: Error) => void;
    let openCount = 0;
    const openExternalSpy = vi.spyOn(host.files, 'openExternal').mockImplementation(() => {
      openCount += 1;
      if (openCount === 1) {
        return new Promise<void>((res) => {
          resolveOpen = res;
        });
      }
      if (openCount === 2) {
        return new Promise<void>((_res, rej) => {
          rejectSecond = rej;
        });
      }
      return Promise.resolve();
    });

    const dialog = openDialog();
    fireEvent.change(within(dialog).getByTestId('agent-feedback-summary-input'), {
      target: { value: '双击防重验证' },
    });

    const sendBtn = within(dialog).getByTestId('send-agent-feedback-btn');
    const cancelBtn = within(dialog).getByTestId('cancel-agent-feedback-btn');
    const saveEmailBtn = within(dialog).getByTestId('save-agent-feedback-email-btn');

    act(() => {
      fireEvent.click(sendBtn);
      fireEvent.click(sendBtn);
    });

    expect(openExternalSpy).toHaveBeenCalledTimes(1);
    expect(sendBtn).toBeDisabled();
    expect(sendBtn).toHaveAttribute('aria-busy', 'true');
    expect(cancelBtn).toBeDisabled();
    expect(saveEmailBtn).toBeDisabled();

    // Escape must not close the dialog while sending is in flight.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('agent-feedback-dialog')).toBeInTheDocument();

    await act(async () => {
      resolveOpen();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId('agent-feedback-dialog')).toBeNull());
    expect(openExternalSpy).toHaveBeenCalledTimes(1);
    expect(useSnackbarStore.getState().queue).toHaveLength(1);
    expect(useSnackbarStore.getState().queue[0]?.tone).toBe('info');

    // Reopen and verify failure unlocks the form cleanly for retry.
    const dialog2 = openDialog();
    const sendBtn2 = within(dialog2).getByTestId('send-agent-feedback-btn');
    expect(sendBtn2).toBeEnabled();
    fireEvent.change(within(dialog2).getByTestId('agent-feedback-summary-input'), {
      target: { value: '失败后重试' },
    });
    act(() => {
      fireEvent.click(sendBtn2);
      fireEvent.click(sendBtn2);
    });
    expect(openExternalSpy).toHaveBeenCalledTimes(2);
    expect(sendBtn2).toBeDisabled();

    await act(async () => {
      rejectSecond(new Error('Mail app unavailable'));
      await Promise.resolve();
    });
    await waitFor(() => expect(sendBtn2).toBeEnabled());
    expect(screen.getByTestId('agent-feedback-dialog')).toBeInTheDocument();
    expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');

    // Retry succeeds and closes dialog.
    fireEvent.click(sendBtn2);
    await waitFor(() => expect(openExternalSpy).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByTestId('agent-feedback-dialog')).toBeNull());
  });
});
