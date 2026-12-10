import type { JSX } from 'preact';
import type { Signal } from '@preact/signals';
import type { ChatItem, ToolDetail } from '@wandr/protocol';
import { client } from '../../lib/client';
import { openBesideChat, route } from '../../lib/nav';
import { ask, inMacApp } from '../../lib/shell';
import { findDocument, sessionById, sessions, type ChatState } from '../../lib/state';
import { haptic } from '../../lib/util';
import { wide } from '../../ui/drawer';
import { GlassButton } from '../../ui/glass';
import { Icon, Spinner } from '../../ui/icons';
import { openSheet, toast } from '../../ui/overlay';
import { Markdown } from './md';

type DocumentDetail = Extract<ToolDetail, { type: 'document' }>;

/** What a plan that waits for review is answered with. */
export const PROCEED = 'Proceed';

/**
 * The document, full screen, as Markdown. `sessionId`: the chat it was read in (a file of
 * its folder), else the focused one.
 */
export function openDocument(d: DocumentDetail, sessionId?: string): void {
  if (d.text === undefined) return;
  const text = d.text;
  // On a wide screen it can have a tile beside the chat it is from.
  const r = route.peek();
  const chat = !wide.peek() ? undefined : (sessionId ?? (r.name === 'session' ? r.id : undefined));
  openSheet(
    (close) => (
      <>
        <div class="sheet-head">
          {chat === undefined ? (
            <span class="glass-btn ghost" aria-hidden="true" />
          ) : (
            <GlassButton
              icon="split"
              label="Open beside the chat"
              iconSize={18}
              testid="document-to-tile"
              onClick={() => {
                close();
                openBesideChat({ name: 'doc', id: chat, path: d.path });
              }}
            />
          )}
          <h2>{d.title}</h2>
          <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="document-close" />
        </div>
        <div class="sheet-scroll doc-body" data-testid="document-view" data-session-id={sessionId}>
          <Markdown text={text} />
          {d.textTruncated && <p class="tool-note">The rest of this document is on your computer.</p>}
        </div>
      </>
    ),
    { testid: 'document-sheet', label: d.title, large: true },
  );
}

const AWAY = 'That file is on your computer';
const away = (): void => toast(AWAY, 'laptop');

/** What the computer reads for the app to show (`file.read`): Markdown. */
export const READABLE_DOCUMENT = /\.(?:md|markdown)$/i;

/** The file's name, from its path. */
export const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** `path` made absolute: a relative one is in the chat's folder. Undefined when that is not known. */
function absolute(path: string, sessionId: string | undefined): string | undefined {
  if (path.startsWith('/')) return path;
  const cwd = sessionId === undefined ? undefined : sessionById(sessionId)?.cwd;
  if (cwd === undefined || path.startsWith('~')) return undefined;
  const parts: string[] = [];
  for (const part of `${cwd}/${path}`.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** In the Mac app on the computer itself: the file in its own app (an older app does not know how). */
async function openOnThisMac(path: string): Promise<void> {
  try {
    if ((await ask({ type: 'openFile', path })) !== true) away();
  } catch {
    away();
  }
}

/** Where the app cannot show the file: in the Mac app on that computer, its own app opens it. */
function elsewhere(path: string | undefined, why?: string): void {
  if (path !== undefined && inMacApp() && window['__wandrLocal'] === true) void openOnThisMac(path);
  else toast(why ?? AWAY, 'laptop');
}

/** A Markdown file of the chat, as it is on the computer now. */
async function openFile(sessionId: string, path: string, abs: string | undefined): Promise<void> {
  try {
    const file = await client.rpc({ t: 'file.read', sessionId, path });
    openDocument(
      { type: 'document', path: file.path, title: fileName(file.path), text: file.text },
      sessionId,
    );
  } catch (err) {
    // Refused (outside the chat's folder, not there) or not reachable: its words.
    elsewhere(abs, err instanceof Error ? err.message : undefined);
  }
}

/**
 * A link in the chat to a file on the computer (`sessionId`: the chat's, for a path in its
 * folder): the document the agent wrote there, if this device has it; else a Markdown file
 * as the computer reads it now. In the Mac app on that computer, any other such file (a
 * text file, one the computer would not read) opens in its own app.
 */
export function openDocumentAt(path: string, inChat?: string): void {
  const r = route.peek();
  const sessionId = inChat ?? (r.name === 'session' ? r.id : undefined);
  const abs = absolute(path, sessionId);
  const d = abs === undefined ? undefined : findDocument(abs);
  if (d) openDocument(d);
  else if (sessionId !== undefined && READABLE_DOCUMENT.test(path)) void openFile(sessionId, path, abs);
  else elsewhere(abs);
}

/**
 * Whether a document is the agent's latest word and waits for the user: it asked for a
 * review, nothing was sent after it, and the agent is not at work.
 */
function waitsForReview(chat: ChatState, id: string, sessionId: string): boolean {
  const ids = chat.ids.value;
  const at = ids.indexOf(id);
  if (at < 0 || chat.pending.value.length > 0) return false;
  if (ids.slice(at + 1).some((x) => chat.kinds.get(x) === 'user')) return false;
  const status = sessions.value.find((s) => s.id === sessionId)?.status;
  return status === 'idle';
}

/**
 * A plan, a task list or a walkthrough the agent wrote (Antigravity's artifacts): its
 * title and summary, opened by a tap. A plan that waits for a review offers Proceed.
 */
export function DocumentCard({
  chat,
  item,
  sessionId,
}: {
  chat: ChatState;
  item: Signal<ChatItem>;
  sessionId: string;
}): JSX.Element | null {
  const t = item.value;
  if (t.kind !== 'tool' || t.detail?.type !== 'document') return null;
  const d = t.detail;
  const ready = d.text !== undefined;
  const review = d.requestFeedback === true && ready && waitsForReview(chat, t.id, sessionId);
  return (
    <div class="doc-card" data-testid="chat-item-document" data-status={t.status} data-item={t.id}>
      <button
        type="button"
        class="doc-open"
        disabled={!ready}
        onClick={() => openDocument(d, sessionId)}
        data-testid="document-open"
      >
        <span class="doc-icon">
          <Icon name="doc" size={18} stroke={2} />
        </span>
        <span class="doc-main">
          <span class="doc-title">{d.title}</span>
          {d.summary && <span class="doc-summary">{d.summary}</span>}
        </span>
        {ready ? <Icon name="forward" size={14} stroke={2.4} class="tool-chev" /> : <Spinner size={14} />}
      </button>
      {review && (
        <div class="doc-actions">
          <span class="doc-ask">Waiting for your review</span>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="document-proceed"
            onClick={() => {
              haptic('light');
              void client.sendChat(sessionId, PROCEED);
            }}
          >
            {PROCEED}
          </button>
        </div>
      )}
    </div>
  );
}
