import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { Signal } from '@preact/signals';
import type { ChatItem } from '@wandr/protocol';
import { client } from '../../lib/client';
import type { PendingSend } from '../../lib/state';
import { copyText, duration } from '../../lib/util';
import { picsOf, type Pic } from '../../lib/images';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/overlay';
import { Thumbs } from '../../ui/thumbs';
import { TurnChangesChip } from './changes';
import { useReveal } from './find';
import { Markdown } from './md';

const srcPics = (urls: string[]): Pic[] => urls.map((src, i) => ({ key: `${i}:${src.slice(-24)}`, src }));

/**
 * A message wandr wrote for the agent (UserItem.from), e.g. a pull request's failed
 * checks: not the user's bubble, a quiet line that opens to the full text.
 */
function WandrNote({ id, text }: { id: string; text: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  useReveal(
    (m) => m.id === id,
    () => setOpen(true),
  );
  return (
    <div class={`wandr-note ${open ? 'open' : ''}`} data-testid="chat-item-wandr" data-item={id}>
      <button type="button" class="wandr-note-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="wandr-note-text">Sent to the agent: {text}</span>
        <Icon name={open ? 'up' : 'down'} size={12} stroke={2.5} class="wandr-note-chev" />
      </button>
      {open && (
        <div class="wandr-note-body">
          <Markdown text={text} />
        </div>
      )}
    </div>
  );
}

export function UserBubble({
  item,
  sessionId,
}: {
  item: Signal<ChatItem>;
  sessionId: string;
}): JSX.Element | null {
  const u = item.value;
  if (u.kind !== 'user') return null;
  if (u.from === 'wandr') return <WandrNote id={u.id} text={u.text} />;
  // Newer daemons send refs; older ones inline the bytes (or drop them: say how many).
  const pics = u.images?.length
    ? picsOf(sessionId, u.images)
    : srcPics((u.attachments ?? []).filter((a) => a.data).map((a) => `data:${a.mediaType};base64,${a.data}`));
  // Files that are not photos: named (they are on the computer, not in the transcript).
  const files = (u.attachments ?? []).filter((a) => !a.data && !a.mediaType.startsWith('image/'));
  const missing = u.images?.length
    ? 0
    : (u.attachments ?? []).filter((a) => !a.data && a.mediaType.startsWith('image/')).length;
  return (
    <div class="msg-user" data-testid="chat-item-user" data-item={u.id}>
      <Thumbs pics={pics} variant="bubble" />
      {missing > 0 && (
        <div class="bubble-att-note">
          <Icon name="photo" size={14} /> {missing} photo{missing > 1 ? 's' : ''}
        </div>
      )}
      {files.length > 0 && (
        <div class="bubble-files" data-testid="bubble-files">
          {files.map((f) => (
            <span class="file-chip" key={`${f.mediaType}:${f.name ?? ''}`}>
              <Icon name="doc" size={14} stroke={2} />
              <span class="file-chip-name">{f.name ?? 'File'}</span>
            </span>
          ))}
        </div>
      )}
      {u.text && (
        <div class="bubble-line">
          <button
            type="button"
            class="hover-copy bubble-copy"
            aria-label="Copy this message"
            title="Copy this message"
            onClick={() => void copyText(u.text).then((ok) => ok && toast('Copied', 'check'))}
          >
            <Icon name="copy" size={13} stroke={2} />
          </button>
          <div class="bubble">{u.text}</div>
        </div>
      )}
    </div>
  );
}

export function PendingBubble({
  p,
  sessionId,
  onRetry,
}: {
  p: PendingSend;
  sessionId?: string;
  onRetry?: () => void;
}): JSX.Element {
  const progress = p.status === 'sending' && p.images.length > 0 ? (p.progress ?? 0) : null;
  return (
    <div class={`msg-user pending ${p.status}`} data-testid="chat-item-pending" data-status={p.status}>
      <Thumbs pics={srcPics(p.images)} variant="bubble" progress={progress} />
      {p.text && <div class="bubble">{p.text}</div>}
      {p.status === 'failed' && (
        <button
          type="button"
          class="bubble-retry"
          onClick={() => (onRetry ? onRetry() : sessionId && client.retrySend(sessionId, p.localId))}
        >
          <Icon name="warn" size={14} stroke={2.2} /> Not sent{p.error ? `: ${p.error}` : ''}. Tap to retry
        </button>
      )}
    </div>
  );
}

export function TextBlock({
  item,
  sessionId,
}: {
  item: Signal<ChatItem>;
  sessionId: string;
}): JSX.Element | null {
  const t = item.value;
  if (t.kind !== 'text') return null;
  return (
    <div class="msg-text" data-testid="chat-item-text" data-streaming={t.streaming} data-item={t.id}>
      <Markdown text={t.text} streaming={t.streaming} />
      {t.images?.length ? <Thumbs pics={picsOf(sessionId, t.images)} variant="inline" /> : null}
      {!t.streaming && t.text.trim() !== '' && (
        <button
          type="button"
          class="msg-copy"
          aria-label="Copy this message"
          data-testid="msg-copy"
          onClick={() => void copyText(t.text).then((ok) => ok && toast('Copied', 'check'))}
        >
          <Icon name="copy" size={14} stroke={2} />
        </button>
      )}
    </div>
  );
}

export function ThinkingBlock({
  item,
  testid = 'chat-item-thinking',
}: {
  item: Signal<ChatItem>;
  testid?: string;
}): JSX.Element | null {
  const t = item.value;
  const [open, setOpen] = useState(false);
  useReveal(
    (m) => m.id === t.id,
    () => setOpen(true),
  );
  if (t.kind !== 'thinking') return null;
  const last = t.text.trim().split('\n').pop() ?? '';
  return (
    <div
      class={`thinking ${open ? 'open' : ''} ${t.streaming ? 'live' : ''}`}
      data-testid={testid}
      data-item={t.id}
    >
      <button type="button" class="thinking-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="thinking-label">{t.streaming ? 'Thinking' : 'Thought process'}</span>
        <Icon name={open ? 'up' : 'down'} size={13} stroke={2.5} />
      </button>
      {open ? (
        <div class="thinking-body">{t.text}</div>
      ) : (
        t.streaming && last && <div class="thinking-peek">{last}</div>
      )}
    </div>
  );
}

export function NoticeRow({ item }: { item: Signal<ChatItem> }): JSX.Element | null {
  const n = item.value;
  if (n.kind !== 'notice') return null;
  return (
    <div class={`notice lvl-${n.level}`} data-testid="chat-item-notice" data-item={n.id}>
      <Icon name={n.level === 'info' ? 'info' : 'warn'} size={14} stroke={2.1} />
      <span>{n.text}</span>
    </div>
  );
}

export function TurnFooter({
  item,
  sessionId,
}: {
  item: Signal<ChatItem>;
  sessionId: string;
}): JSX.Element | null {
  const t = item.value;
  if (t.kind !== 'turn') return null;
  const parts: string[] = [];
  if (t.durationMs !== undefined) parts.push(duration(t.durationMs));
  if (t.costUsd !== undefined) parts.push(`$${t.costUsd.toFixed(2)}`);
  const tokens = (t.inputTokens ?? 0) + (t.outputTokens ?? 0);
  if (tokens) parts.push(`${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tokens`);
  // How full the model's context is after this turn (a fuller one is compacted sooner).
  const full =
    t.contextTokens && t.contextWindow
      ? Math.min(100, Math.round((t.contextTokens / t.contextWindow) * 100))
      : 0;
  if (full > 0) parts.push(`context ${full}%`);
  return (
    <div class={`turn turn-${t.outcome}`} data-testid="chat-item-turn" data-outcome={t.outcome}>
      <span class="turn-line" />
      <span class="turn-text">
        {t.outcome === 'interrupted'
          ? 'Stopped'
          : t.outcome === 'error'
            ? (t.error ?? 'Turn failed')
            : 'Done'}
        {parts.length > 0 && <span class="turn-meta"> · {parts.join(' · ')}</span>}
        {/* What the turn changed: part of the line, and it opens them. */}
        {t.changes && (
          <>
            <span class="turn-meta"> · </span>
            <TurnChangesChip sessionId={sessionId} changes={t.changes} />
          </>
        )}
      </span>
      <span class="turn-line" />
    </div>
  );
}
