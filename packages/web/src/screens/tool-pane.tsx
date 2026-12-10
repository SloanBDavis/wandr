/**
 * A chat's Changes or a document it wrote, in a tile of its own beside the chat (a wide
 * screen), instead of a dialog over it: read while the chat goes on. The same views as
 * the sheets (changes-sheet.tsx, documents.tsx). Loaded when first shown.
 */
import type { JSX } from 'preact';
import type { Signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import type { ChatItem } from '@wandr/protocol';
import { client } from '../lib/client';
import { closePane, type Route } from '../lib/nav';
import { chatOf, sessionById, sessionsLoaded } from '../lib/state';
import { GlassButton } from '../ui/glass';
import { Spinner } from '../ui/icons';
import { Changes } from './chat/changes-sheet';
import { READABLE_DOCUMENT, fileName } from './chat/documents';
import { Markdown } from './chat/md';

/** The newest version of the document at `path` in a chat, as a signal to follow. */
function documentItem(sessionId: string, path: string): Signal<ChatItem> | undefined {
  const chat = chatOf(sessionId);
  // A new item may be it: read again when the transcript grows.
  void chat.ids.value;
  let found: { ts: number; item: Signal<ChatItem> } | undefined;
  for (const s of chat.items.values()) {
    const t = s.peek();
    if (t.kind !== 'tool' || t.detail?.type !== 'document' || t.detail.path !== path) continue;
    if (found === undefined || t.ts >= found.ts) found = { ts: t.ts, item: s };
  }
  return found?.item;
}

function DocumentPane({
  sessionId,
  path,
  close,
}: {
  sessionId: string;
  path: string;
  close: () => void;
}): JSX.Element {
  // Its chat's transcript, where the document is (restored on launch, it may not be loaded yet).
  useEffect(() => client.subscribe(sessionId), [sessionId]);
  const t = documentItem(sessionId, path)?.value;
  const d = t?.kind === 'tool' && t.detail?.type === 'document' ? t.detail : undefined;
  const name = fileName(path);
  // Not a document the agent wrote: a Markdown file of the chat's folder, as it is on the computer.
  const [file, setFile] = useState<{ text: string } | { error: string } | undefined>(undefined);
  const fromFile = d?.text === undefined && READABLE_DOCUMENT.test(path);
  useEffect(() => {
    if (!fromFile) return undefined;
    let alive = true;
    client.rpc({ t: 'file.read', sessionId, path }).then(
      (f) => {
        if (alive) setFile({ text: f.text });
        return f;
      },
      (err: unknown) => {
        if (alive) setFile({ error: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => {
      alive = false;
    };
  }, [sessionId, path, fromFile]);
  const text = d?.text ?? (fromFile && file !== undefined && 'text' in file ? file.text : undefined);
  return (
    <>
      <div class="sheet-head">
        <h2>{d?.title ?? name}</h2>
        <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="document-pane-close" />
      </div>
      <div class="sheet-scroll doc-body" data-testid="document-view">
        {text === undefined ? (
          <div class="tool-pane-note">
            {fromFile ? (
              file !== undefined && 'error' in file ? (
                file.error
              ) : (
                <Spinner size={18} />
              )
            ) : chatOf(sessionId).loaded.value ? (
              'This document is not in the chat any more.'
            ) : (
              <Spinner size={18} />
            )}
          </div>
        ) : (
          <>
            <Markdown text={text} />
            {d?.textTruncated === true && (
              <p class="tool-note">The rest of this document is on your computer.</p>
            )}
          </>
        )}
      </div>
    </>
  );
}

export default function ToolPane({
  k,
  r,
}: {
  k: number;
  r: Extract<Route, { name: 'changes' | 'doc' }>;
}): JSX.Element {
  const gone = sessionsLoaded.value && !sessionById(r.id);
  // Its chat is no longer on the computer: the tile goes with it.
  useEffect(() => {
    if (gone) closePane(k);
  }, [gone, k]);
  const close = (): void => closePane(k);
  return (
    <div
      class="screen tool-pane"
      data-testid={r.name === 'changes' ? 'changes-pane' : 'document-pane'}
      data-session-id={r.id}
    >
      {r.name === 'changes' ? (
        <Changes sessionId={r.id} initial="worktree" close={close} />
      ) : (
        <DocumentPane sessionId={r.id} path={r.path} close={close} />
      )}
    </div>
  );
}
