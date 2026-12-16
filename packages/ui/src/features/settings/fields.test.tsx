import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommitTextField, NumberField } from './fields';

describe('Settings fields – IME composition guards', () => {
  afterEach(cleanup);

  it('CommitTextField ignores Enter during IME composition and commits once composition ends', () => {
    const onCommit = vi.fn();
    render(<CommitTextField label="下载目录" value="/initial" onCommit={onCommit} />);
    const input = screen.getByLabelText('下载目录');

    fireEvent.change(input, { target: { value: '/番剧' } });

    // 1. Native `isComposing: true` on Enter does not commit.
    const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
    input.dispatchEvent(composingEnter);
    expect(onCommit).not.toHaveBeenCalled();

    // 2. WebKit/Safari `keyCode: 229` on Enter does not commit.
    const webkitEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(webkitEnter, 'keyCode', { value: 229 });
    input.dispatchEvent(webkitEnter);
    expect(onCommit).not.toHaveBeenCalled();

    // 3. compositionstart..compositionend bracket ignores plain Enter.
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();

    // 4. Plain Enter after compositionend commits cleanly.
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('/番剧');
  });

  it('NumberField ignores Enter during IME composition and commits once composition ends', () => {
    const onCommit = vi.fn();
    render(<NumberField label="超时" value={30} min={5} max={120} onCommit={onCommit} />);
    const input = screen.getByLabelText('超时');

    fireEvent.change(input, { target: { value: '45' } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(45);
  });
});
