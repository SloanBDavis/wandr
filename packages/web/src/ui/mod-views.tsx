import type { Ui } from '@wandr/mod-api';
import type { JSX } from 'preact';
import { picOf } from '../lib/mods';
import { DiffView, Output } from '../screens/chat/tools';
import { Markdown } from '../screens/chat/md';
import { Thumbs } from './thumbs';

/**
 * The chat's own renderers, for mods (`wandr.ui.Code`, `Diff`, `Output`, `Markdown`,
 * `Images`): loaded with the first one a mod draws (ui/mod-ui.tsx), so a mod that
 * draws none costs nothing. Code is highlighted by the Markdown renderer, which loads
 * highlight.js on demand itself.
 */

type Props<K extends keyof Ui> = Parameters<Ui[K]>[0];

/** A fence longer than any run of backticks in the code. */
function fence(code: string): string {
  const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function Code({ code, language }: Props<'Code'>): JSX.Element {
  const f = fence(code);
  const lang = /^[\w#+.-]{1,32}$/.test(language ?? '') ? (language ?? '') : '';
  return (
    <div class="mod-code" data-testid="mod-code">
      <Markdown text={`${f}${lang}\n${code}\n${f}`} />
    </div>
  );
}

function Diff({ patch, max }: Props<'Diff'>): JSX.Element {
  return <DiffView patch={patch} {...(max === undefined ? {} : { max })} />;
}

function ModOutput({ text, ansi, truncated }: Props<'Output'>): JSX.Element {
  return (
    <Output
      text={text}
      {...(ansi === undefined ? {} : { ansi })}
      {...(truncated === undefined ? {} : { truncated })}
    />
  );
}

function ModMarkdown({ text }: Props<'Markdown'>): JSX.Element {
  return (
    <div class="mod-markdown">
      <Markdown text={text} />
    </div>
  );
}

function Images({ images }: Props<'Images'>): JSX.Element | null {
  const pics = images.flatMap((i) => picOf(i) ?? []);
  return <Thumbs pics={pics} variant="tool" />;
}

const views = { Code, Diff, Output: ModOutput, Markdown: ModMarkdown, Images };

export type ModViews = typeof views;

export default views;
