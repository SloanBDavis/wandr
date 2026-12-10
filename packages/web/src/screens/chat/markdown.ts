import type { HLJSApi } from 'highlight.js';
import type MermaidApi from 'mermaid';
import { Lexer, Marked, type Token, type Tokens } from 'marked';
import { escapeHtml } from '../../lib/ansi';
import { pageFrame, pageLang, type PageLang } from './page';

/**
 * Markdown -> HTML for assistant text (GFM). Loaded lazily with the first
 * chat. Raw HTML in the source is shown as text, except a few harmless tags
 * (`<details>`, `<kbd>`, …: see balance below); links are limited to
 * http(s)/mailto, which open outside the app, and Markdown files on the
 * computer, which open the document the agent wrote there. An ```html block
 * is shown as a page, in a sandboxed frame (page.ts).
 */

const marked = new Marked({ gfm: true, breaks: false });

/**
 * A link to a document on the computer -> its path; else undefined. `file:///…/plan.md`,
 * or a path with no scheme: absolute, `~/…`, or relative to the chat's folder
 * (`docs/plan.md`). A `#L1` part is dropped. Markdown, and text (which the Mac app opens).
 */
function documentPath(href: string): string | undefined {
  try {
    let path: string;
    if (/^file:\/\//i.test(href)) path = decodeURIComponent(new URL(href).pathname);
    else if (href === '' || href.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;
    else path = decodeURIComponent(href.replace(/[?#].*$/, ''));
    return /\.(?:md|markdown|txt)$/i.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------ raw HTML

/** Tags shown as tags: harmless, and kept to these attributes. Everything else stays text. */
const ATTRS: Record<string, readonly string[]> = {
  details: ['open'],
  summary: [],
  kbd: [],
  samp: [],
  var: [],
  code: [],
  sub: [],
  sup: [],
  br: [],
  mark: [],
  ins: [],
  del: [],
  s: [],
  u: [],
  b: [],
  i: [],
  em: [],
  strong: [],
  small: [],
  abbr: ['title'],
};
const VOID = new Set(['br']);
/** May open in one chunk of HTML and close in a later one, around Markdown (`<details>`). */
const BLOCK = new Set(['details']);

/** What each raw tag is shown as (escaped when absent). */
const shown = new WeakMap<Token, string>();
/** A chunk of HTML between blocks, as its tags and text. */
const chunks = new WeakMap<Token, Token[]>();
/** Chunks shown as a paragraph (they open or close no block around Markdown). */
const paragraphs = new WeakSet<Token>();

const parsing = document.createElement('template');

/**
 * One tag as written (`<abbr title="x" onclick="…">`, `</kbd>`): the browser parses it
 * (inert: a template's content runs nothing and loads nothing) and an allowed element is
 * written again from what was parsed, its name and its allowed attributes only.
 */
function readTag(text: string): { name: string; close: boolean; html: string } | 'comment' | undefined {
  const src = text.trim();
  if (src.startsWith('<!--')) return 'comment';
  const close = src.startsWith('</');
  // A closing tag parses to nothing: read it as the opening tag of the same name.
  parsing.innerHTML = close ? `<${src.slice(2)}` : src;
  const nodes = [...parsing.content.childNodes];
  parsing.innerHTML = '';
  const el = nodes[0];
  if (nodes.length !== 1 || !(el instanceof Element) || el.childNodes.length > 0) return undefined;
  const allowed = Object.hasOwn(ATTRS, el.localName) ? ATTRS[el.localName] : undefined;
  if (allowed === undefined) return undefined;
  const attrs = allowed
    .filter((a) => el.hasAttribute(a))
    .map((a) => ` ${a}="${escapeHtml(el.getAttribute(a) ?? '')}"`)
    .join('');
  return { name: el.localName, close, html: close ? '' : `<${el.localName}${attrs}>` };
}

type Scope = 'block' | 'inline';

const isOf = <T extends Token>(t: Token, type: T['type']): t is T => t.type === type;

/** The token lists inside a token, and whether they hold blocks or a line's inline parts. */
function listsIn(t: Token): Array<[Token[], Scope]> {
  if (isOf<Tokens.List>(t, 'list')) return t.items.map((i) => [i.tokens, 'block']);
  if (isOf<Tokens.Table>(t, 'table')) return [...t.header, ...t.rows.flat()].map((c) => [c.tokens, 'inline']);
  if (isOf<Tokens.Blockquote>(t, 'blockquote')) return [[t.tokens, 'block']];
  return 'tokens' in t && t.tokens !== undefined ? [[t.tokens, 'inline']] : [];
}

const closing = (names: string[]): string =>
  names
    .toReversed()
    .map((n) => `</${n}>`)
    .join('');

/**
 * Decides how each raw tag in `list` (and the lists inside it) is shown, so that what
 * is shown is balanced: marked hands over `<kbd>`, its text and `</kbd>` as separate
 * tokens, and a tag left open would run on over the rest of the message. A tag opened in
 * a list is closed by the end of that list (a paragraph, a cell, a list item); a closing
 * tag with nothing to close is dropped. `<details>` may span the blocks between two
 * chunks of HTML (`outer`: the open tags of the list of blocks around a chunk).
 */
function balance(list: Token[], scope: Scope, outer?: string[]): boolean {
  const open: string[] = [];
  /** A tag here opened or closed one of `outer`'s. */
  let spans = false;
  for (const t of list) {
    if (isOf<Tokens.HTML | Tokens.Tag>(t, 'html')) {
      if (scope === 'block') {
        // Between blocks: the chunk's tags and text one by one, Markdown in it included.
        const chunk = Lexer.lexInline(t.text, marked.defaults);
        chunks.set(t, chunk);
        // Text and tags alone, like `<kbd>⌘</kbd> saves`: a paragraph of its own.
        if (!balance(chunk, 'inline', open)) paragraphs.add(t);
        continue;
      }
      const tag = readTag(t.text);
      if (tag === 'comment') shown.set(t, '');
      if (typeof tag !== 'object') continue;
      const stack = outer !== undefined && BLOCK.has(tag.name) ? outer : open;
      if (stack !== open) spans = true;
      if (!tag.close) {
        shown.set(t, tag.html);
        if (!VOID.has(tag.name)) stack.push(tag.name);
        continue;
      }
      const at = stack.lastIndexOf(tag.name);
      // Closing a <details>: what the chunk opened inside it closes first.
      const inside = at >= 0 && stack !== open ? closing(open.splice(0)) : '';
      shown.set(t, at < 0 ? '' : inside + closing(stack.splice(at)));
      continue;
    }
    for (const [inner, kind] of listsIn(t)) balance(inner, kind);
  }
  if (open.length === 0) return spans;
  const end: Tokens.HTML = { type: 'html', raw: '', text: '', pre: false, block: scope === 'block' };
  shown.set(end, closing(open));
  list.push(end);
  return spans;
}

// ------------------------------------------------------------ pages

/** A short fingerprint of a block's source, to tell whether it changed. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(36)}-${text.length}`;
}

/** Whether a fenced block's closing fence has arrived (while the message is still being written). */
function fenceClosed(raw: string): boolean {
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  if (fence === undefined) return true;
  const lines = raw.trimEnd().split('\n');
  const last = lines.at(-1)?.trim() ?? '';
  return lines.length > 1 && last.length >= fence.length && last === fence.charAt(0).repeat(last.length);
}

/**
 * An ```html (or ```svg) block: its source until the page is shown (renderPagesIn), and
 * on demand. `data-key` changes with the source and once the fence closes, so md.tsx
 * rebuilds a block being written and leaves a finished one alone, frame and all.
 */
function pageBlock(text: string, label: string, lang: PageLang, ready: boolean): string {
  const key = `${hash(text)}${ready ? '-r' : ''}`;
  const code = lang === 'svg' ? 'xml' : 'html';
  return `<div class="code-block page-block" data-page="${lang}" data-ready="${ready ? '1' : ''}" data-key="${key}"><div class="code-head"><span class="code-lang">${escapeHtml(label.toLowerCase())}</span><span class="code-actions"><button type="button" class="code-copy" data-page-source aria-pressed="false" hidden>Source</button><button type="button" class="code-copy" data-page-open aria-label="Open the page full screen" hidden>Open</button><button type="button" class="code-copy" data-copy aria-label="Copy the page's source">Copy</button></span></div><div class="page-view"></div><pre><code data-lang="${code}">${escapeHtml(text)}</code></pre></div>`;
}

/** A page block's language and source, as written. */
export function pageOf(block: HTMLElement): { lang: PageLang; source: string } | undefined {
  const lang = pageLang(block.dataset['page'] ?? '');
  if (lang === undefined) return undefined;
  return { lang, source: block.querySelector('pre code')?.textContent ?? '' };
}

/**
 * Shows the pages inside `root` that are not shown yet: all of them once the message is
 * written, and while it is, those whose fence has closed (a page is not reloaded at
 * every word).
 */
export function renderPagesIn(root: HTMLElement, streaming: boolean): void {
  for (const block of root.querySelectorAll<HTMLElement>('[data-page]')) {
    if (block.dataset['shown'] === '1' || (streaming && block.dataset['ready'] !== '1')) continue;
    const page = pageOf(block);
    const view = block.querySelector<HTMLElement>('.page-view');
    if (!page || !view) continue;
    view.replaceChildren(pageFrame(page.source, page.lang));
    block.dataset['shown'] = '1';
    for (const b of block.querySelectorAll('[data-page-source], [data-page-open]'))
      b.removeAttribute('hidden');
  }
}

marked.use({
  renderer: {
    html(token: Tokens.HTML | Tokens.Tag): string {
      // A chunk of HTML between blocks: its tags one by one, as balance decided.
      const chunk = chunks.get(token);
      if (chunk !== undefined) {
        const html = this.parser.parseInline(chunk).trim();
        return paragraphs.has(token) && html !== '' ? `<p>${html}</p>\n` : html;
      }
      return shown.get(token) ?? escapeHtml(token.text);
    },
    text(token: Tokens.Text | Tokens.Escape | Tokens.Tag): string | false {
      // After a `<pre>`, `<code>`, `<kbd>` or `<script>` tag marked hands the text on as
      // raw HTML ("escaped"), for that HTML to be shown as HTML. It is still the agent's
      // text: `<kbd>x<img/src=x/onerror=…>` would otherwise put a working image in the app.
      if ('escaped' in token && token.escaped === true && !('tokens' in token && token.tokens))
        return escapeHtml(token.text);
      return false;
    },
    code({ text, lang, raw }: Tokens.Code): string {
      const language = (lang ?? '').trim().split(/\s+/)[0] ?? '';
      const page = pageLang(language);
      if (page !== undefined) return pageBlock(text, language, page, fenceClosed(raw));
      // A Mermaid diagram: its source until it is drawn (renderDiagramsIn), and on demand.
      if (language.toLowerCase() === 'mermaid')
        return `<div class="code-block diagram-block" data-diagram><div class="code-head"><span class="code-lang">diagram</span><span class="code-actions"><button type="button" class="code-copy" data-diagram-source aria-pressed="false" hidden>Source</button><button type="button" class="code-copy" data-copy aria-label="Copy the diagram's source">Copy</button></span></div><div class="diagram-view"></div><pre><code>${escapeHtml(text)}</code></pre></div>`;
      const label = language || 'text';
      return `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(label)}</span><button type="button" class="code-copy" data-copy aria-label="Copy code">Copy</button></div><pre><code data-lang="${escapeHtml(language)}">${escapeHtml(text)}</code></pre></div>`;
    },
    link({ href, title, tokens }: Tokens.Link): string {
      const inner = this.parser.parseInline(tokens);
      // A Markdown file on the computer (a plan the agent wrote): opens the document, when
      // the app can read it (md.tsx, documents.tsx). Other local files stay text.
      const doc = documentPath(href);
      if (doc !== undefined) return `<a href="#" class="doc-link" data-doc="${escapeHtml(doc)}">${inner}</a>`;
      if (!/^(https?:|mailto:)/i.test(href)) return inner;
      const t = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${t} target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
    image({ href, text }: Tokens.Image): string {
      if (!/^https?:/i.test(href)) return escapeHtml(text);
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text || href)}</a>`;
    },
  },
});

export function renderMarkdown(src: string): string {
  const tokens = marked.lexer(src);
  balance(tokens, 'block');
  const html = marked.parser(tokens);
  return html.replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>');
}

// ------------------------------------------------------------ highlighting

type Hljs = HLJSApi;
let hljs: Promise<Hljs> | null = null;

function loadHljs(): Promise<Hljs> {
  hljs ??= (async () => {
    const [core, ts, js, bash, json, py, css, xml, diff, yaml, go, rust, scss, md, sql, swift] =
      await Promise.all([
        import('highlight.js/lib/core'),
        import('highlight.js/lib/languages/typescript'),
        import('highlight.js/lib/languages/javascript'),
        import('highlight.js/lib/languages/bash'),
        import('highlight.js/lib/languages/json'),
        import('highlight.js/lib/languages/python'),
        import('highlight.js/lib/languages/css'),
        import('highlight.js/lib/languages/xml'),
        import('highlight.js/lib/languages/diff'),
        import('highlight.js/lib/languages/yaml'),
        import('highlight.js/lib/languages/go'),
        import('highlight.js/lib/languages/rust'),
        import('highlight.js/lib/languages/scss'),
        import('highlight.js/lib/languages/markdown'),
        import('highlight.js/lib/languages/sql'),
        import('highlight.js/lib/languages/swift'),
      ]);
    const h = core.default;
    const reg = (names: string[], lang: { default: Parameters<Hljs['registerLanguage']>[1] }): void => {
      const [first, ...aliases] = names;
      if (!first) return;
      h.registerLanguage(first, lang.default);
      if (aliases.length) h.registerAliases(aliases, { languageName: first });
    };
    reg(['typescript', 'ts', 'tsx', 'mts'], ts);
    reg(['javascript', 'js', 'jsx', 'mjs', 'cjs'], js);
    reg(['bash', 'sh', 'shell', 'zsh', 'console'], bash);
    reg(['json', 'jsonc'], json);
    reg(['python', 'py'], py);
    reg(['css'], css);
    reg(['xml', 'html', 'svg', 'vue'], xml);
    reg(['diff', 'patch'], diff);
    reg(['yaml', 'yml'], yaml);
    reg(['go', 'golang'], go);
    reg(['rust', 'rs'], rust);
    reg(['scss', 'sass'], scss);
    reg(['markdown', 'md'], md);
    reg(['sql'], sql);
    reg(['swift'], swift);
    return h;
  })();
  return hljs;
}

/** Highlights code blocks inside `root` that have not been highlighted yet. */
export async function highlightIn(root: HTMLElement): Promise<void> {
  const blocks = root.querySelectorAll<HTMLElement>('code[data-lang]:not([data-hl])');
  if (!blocks.length) return;
  const h = await loadHljs();
  for (const el of blocks) {
    if (!el.isConnected) continue;
    const lang = el.dataset.lang ?? '';
    el.dataset.hl = '1';
    if (!lang || !h.getLanguage(lang)) continue;
    el.innerHTML = h.highlight(el.textContent, { language: lang, ignoreIllegals: true }).value;
  }
}

export function highlightCode(code: string, lang: string): Promise<string | null> {
  return loadHljs().then((h) =>
    h.getLanguage(lang) ? h.highlight(code, { language: lang, ignoreIllegals: true }).value : null,
  );
}

// ---------------------------------------------------------------- diagrams

type Mermaid = typeof MermaidApi;
let mermaid: Promise<Mermaid> | null = null;
let mermaidTheme: string | undefined;
let diagramSeq = 0;

/** Mermaid, loaded with the first diagram (it is large: never part of the app shell). */
function loadMermaid(): Promise<Mermaid> {
  mermaid ??= import('mermaid').then((m) => m.default);
  return mermaid;
}

/**
 * Draws the Mermaid diagrams inside `root` that are not drawn yet (or were drawn for the
 * other theme). Agent text is untrusted: Mermaid's strict mode sanitizes labels and
 * allows no scripts or click handlers. A diagram Mermaid cannot read stays as its source.
 */
export async function renderDiagramsIn(root: HTMLElement, theme: 'dark' | 'light'): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('[data-diagram]')].filter(
    (b) => b.dataset['drawn'] !== theme && b.dataset['drawn'] !== 'error',
  );
  if (!blocks.length) return;
  const m = await loadMermaid();
  if (mermaidTheme !== theme) {
    m.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: theme === 'dark' ? 'dark' : 'neutral',
      fontFamily: getComputedStyle(root).fontFamily,
    });
    mermaidTheme = theme;
  }
  for (const block of blocks) {
    const source = block.querySelector('pre code')?.textContent ?? '';
    const view = block.querySelector<HTMLElement>('.diagram-view');
    if (!view || !block.isConnected) continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Mermaid draws one diagram at a time
      if ((await m.parse(source, { suppressErrors: true })) === false) throw new Error('not a diagram');
      diagramSeq += 1;
      // oxlint-disable-next-line no-await-in-loop -- as above
      const { svg } = await m.render(`diagram-${diagramSeq}`, source);
      view.innerHTML = svg;
      block.dataset['drawn'] = theme;
      block.querySelector<HTMLElement>('[data-diagram-source]')?.removeAttribute('hidden');
    } catch {
      block.dataset['drawn'] = 'error';
      view.textContent = 'This diagram could not be drawn.';
    }
  }
}
