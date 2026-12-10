/** ANSI terminal output -> escaped HTML spans (SGR styles, carriage-return redraws). Other control sequences are dropped. */

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

const CUBE = [0, 95, 135, 175, 215, 255];

function color256(n: number): string {
  if (n < 16) return `var(--ansi-${n})`;
  if (n < 232) {
    const i = n - 16;
    return `rgb(${CUBE[Math.floor(i / 36)]},${CUBE[Math.floor(i / 6) % 6]},${CUBE[i % 6]})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

function applySgr(style: Style, params: number[]): Style {
  let s: Style = { ...style };
  for (let i = 0; i < params.length; i++) {
    const p = params[i] ?? 0;
    if (p === 0) {
      s = {};
    } else if (p === 1) s.bold = true;
    else if (p === 2) s.dim = true;
    else if (p === 3) s.italic = true;
    else if (p === 4) s.underline = true;
    else if (p === 7) s.inverse = true;
    else if (p === 22) s.bold = s.dim = false;
    else if (p === 23) s.italic = false;
    else if (p === 24) s.underline = false;
    else if (p === 27) s.inverse = false;
    else if (p >= 30 && p <= 37) s.fg = `var(--ansi-${p - 30})`;
    else if (p >= 90 && p <= 97) s.fg = `var(--ansi-${p - 90 + 8})`;
    else if (p >= 40 && p <= 47) s.bg = `var(--ansi-${p - 40})`;
    else if (p >= 100 && p <= 107) s.bg = `var(--ansi-${p - 100 + 8})`;
    else if (p === 39) delete s.fg;
    else if (p === 49) delete s.bg;
    else if (p === 38 || p === 48) {
      const mode = params[i + 1];
      let c: string | undefined;
      if (mode === 5) {
        c = color256(params[i + 2] ?? 0);
        i += 2;
      } else if (mode === 2) {
        c = `rgb(${params[i + 2] ?? 0},${params[i + 3] ?? 0},${params[i + 4] ?? 0})`;
        i += 4;
      }
      if (c) {
        if (p === 38) s.fg = c;
        else s.bg = c;
      }
    }
  }
  return s;
}

function open(s: Style): string {
  let fg = s.fg;
  let bg = s.bg;
  if (s.inverse) [fg, bg] = [bg ?? 'var(--term-bg)', fg ?? 'var(--term-fg)'];
  const css: string[] = [];
  if (fg) css.push(`color:${fg}`);
  if (bg) css.push(`background:${bg}`);
  if (s.bold) css.push('font-weight:600');
  if (s.dim) css.push('opacity:.6');
  if (s.italic) css.push('font-style:italic');
  if (s.underline) css.push('text-decoration:underline');
  return css.length ? `<span style="${css.join(';')}">` : '';
}

// CSI ... final byte, OSC ... BEL/ST, single-char escapes, and a carriage return.
// oxlint-disable-next-line no-control-regex -- matching ANSI escapes requires the ESC control character
const SEQ = /\x1b\[([0-9;?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r/g;

/** The style carried from one line to the next, and its opening tag. */
interface Pen {
  style: Style;
  tag: string;
}

type Wrap = (text: string, tag: string) => string;

const asHtml: Wrap = (text, tag) =>
  !text ? '' : tag ? `${tag}${escapeHtml(text)}</span>` : escapeHtml(text);
const asText: Wrap = (text) => text;

function sgr(pen: Pen, params: string | undefined): void {
  pen.style = applySgr(
    pen.style,
    (params ?? '').split(';').map((x) => (x === '' ? 0 : Number(x))),
  );
  pen.tag = open(pen.style);
}

/** A line without a carriage return: its text in order, styles applied. */
function plainLine(line: string, pen: Pen, wrap: Wrap): string {
  let out = '';
  let last = 0;
  for (const m of line.matchAll(SEQ)) {
    out += wrap(line.slice(last, m.index), pen.tag);
    last = m.index + m[0].length;
    if (m[2] === 'm') sgr(pen, m[1]);
  }
  return out + wrap(line.slice(last), pen.tag);
}

/**
 * A line a progress bar redraws: `\r` goes back to its start and what follows writes over
 * what was there, as a terminal shows it (with erase-in-line and cursor moves along it).
 */
function redrawnLine(line: string, pen: Pen, wrap: Wrap): string {
  const cells: Array<{ ch: string; tag: string } | undefined> = [];
  let col = 0;
  const put = (text: string): void => {
    for (const ch of text) cells[col++] = { ch, tag: pen.tag };
  };
  let last = 0;
  for (const m of line.matchAll(SEQ)) {
    put(line.slice(last, m.index));
    last = m.index + m[0].length;
    const n = Number(m[1]) || 1;
    if (m[0] === '\r') col = 0;
    else if (m[2] === 'm') sgr(pen, m[1]);
    else if (m[2] === 'K') {
      // To the end of the line, to its start, or all of it.
      if (m[1] === '1') for (let i = 0; i <= col && i < cells.length; i++) cells[i] = undefined;
      else if (m[1] === '2') cells.length = 0;
      else cells.length = Math.min(cells.length, col);
    } else if (m[2] === 'G') col = n - 1;
    else if (m[2] === 'C') col += n;
    else if (m[2] === 'D') col = Math.max(0, col - n);
  }
  put(line.slice(last));
  let out = '';
  let run = '';
  let runTag = '';
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i] ?? { ch: ' ', tag: '' };
    if (c.tag !== runTag) {
      out += wrap(run, runTag);
      run = '';
      runTag = c.tag;
    }
    run += c.ch;
  }
  return out + wrap(run, runTag);
}

function render(input: string, wrap: Wrap): string[] {
  const pen: Pen = { style: {}, tag: '' };
  const lines = input.includes('\r') ? input.replace(/\r+\n/g, '\n').split('\n') : input.split('\n');
  return lines.map((line) => (line.includes('\r') ? redrawnLine : plainLine)(line, pen, wrap));
}

/**
 * Terminal output as HTML, one string per line (each closes its own spans, so lines can be
 * cut from either end). Colors and styles become spans; a carriage return redraws its line.
 */
export function ansiLines(input: string): string[] {
  return render(input, asHtml);
}

/** Terminal output as the plain text it shows: escapes dropped, redrawn lines as they end up. */
export function ansiText(input: string): string {
  return render(input, asText).join('\n');
}

export const hasAnsi = (s: string): boolean => s.includes('\x1b[');
