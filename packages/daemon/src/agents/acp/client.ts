/**
 * The client half of ACP that an agent may call back into: `fs/read_text_file`,
 * `fs/write_text_file` and the `terminal/*` methods.
 *
 * File access is confined to the session's working directory: the path must
 * be absolute and, after resolving symlinks (of the file, or of its nearest
 * existing parent for a new file), lie inside the cwd's real path. Anything
 * else is refused with a JSON-RPC error that says why, and the agent can fall
 * back to its own tools (which go through its own permission prompts).
 * Reads and writes are capped at 10 MB.
 *
 * Terminals run as child processes of the daemon in their own process group.
 * By default on pipes, not a PTY: stdin is closed, so a command that would ask
 * for input or start a pager ends (or fails) instead of waiting for good, and the
 * agent reads plain text. A terminal asked for with `_meta.wandr.pty` (or every
 * terminal of an agent configured with `ptyTerminals`) runs on a PTY instead
 * (Bun.spawn's `terminal`), for tools that print colours and progress only to a
 * TTY; its pager is `cat`, as no one could page it. `command` with no `args` runs
 * through a shell when it is more than a plain word (spaces, `|`, `&&`, `$`,
 * `FOO=1 …`): the user's login shell when it is a POSIX one, so commands find
 * what the user's profile puts on PATH (a daemon started by launchd has a bare
 * PATH), else `/bin/sh`. A program with arguments is spawned directly, through
 * the login shell when the daemon's own PATH does not have it. Output is decoded
 * as UTF-8 across chunks and kept up to `outputByteLimit` (default 1 MB) bytes,
 * trimmed from the front on a character boundary. Release, kill and dispose()
 * stop a terminal's process group with SIGTERM, then SIGKILL after a grace period.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { arr, isRec, num, rec, str, type Rec } from '../shared/common.ts';
import type { ProcessRoot } from '../types.ts';

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_FILE = 10 * 1024 * 1024;
const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;
/** How long a terminal's processes get after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2000;
/** A PTY's size when the agent names none: wide enough that tools do not wrap their lines. */
const PTY_COLS = 120;
const PTY_ROWS = 40;
/** Shells that take `-l -c <script>` and run POSIX sh scripts (agents write their commands for sh). */
const POSIX_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh']);
/** More than one plain word: what only a shell can run. */
const SHELL_SYNTAX = /[\s|&;<>()$`\\"'*?[\]#~=%{}!]/;

/** The user's shell, found as the standalone terminal finds it (host-info.ts userShell). */
function userShell(): string {
  const shell = process.env['SHELL'];
  if (shell !== undefined && shell !== '') return shell;
  try {
    const fromPasswd = userInfo().shell;
    if (fromPasswd !== null && fromPasswd !== '') return fromPasswd;
  } catch {
    // no passwd entry
  }
  return '/bin/sh';
}

/** The shell a script runs in: the user's, as a login shell, when it is a POSIX one; else /bin/sh. */
function scriptShell(): string[] {
  const shell = userShell();
  return POSIX_SHELLS.has(path.basename(shell)) ? [shell, '-l', '-c'] : ['/bin/sh', '-c'];
}

/**
 * How a terminal's command starts: through a shell when `command` alone is a script (ACP
 * lets an agent send a whole command line with no `args`), else the program itself, through
 * the login shell when the daemon's PATH does not have it.
 */
function terminalArgv(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): string[] {
  if (process.platform === 'win32') return [command, ...args];
  if (args.length === 0 && SHELL_SYNTAX.test(command)) return [...scriptShell(), command];
  if (command.includes('/') || Bun.which(command, { PATH: env['PATH'] ?? '', cwd }) !== null)
    return [command, ...args];
  // `exec "$0" "$@"` hands the program and its arguments over as they are: no quoting to get wrong.
  return [...scriptShell(), 'exec "$0" "$@"', command, ...args];
}

/** The last `limit` bytes of `text` in UTF-8, from a character's start (never inside one, nor a surrogate pair). */
function keepTail(text: string, limit: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  // UTF-8 continuation bytes are 10xxxxxx: move on to the next character's first byte.
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

async function realOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/** Real path of `p`, or of its nearest existing ancestor joined with the rest. */
async function realTarget(p: string): Promise<string> {
  let cur = p;
  const rest: string[] = [];
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- walks up one parent at a time
      const real = await realpath(cur);
      return path.join(real, ...rest.toReversed());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

type Exit = { exitCode: number | null; signal: string | null };

interface Term {
  id: string;
  /** Its process, the leader of its group, once started. */
  pid: number | undefined;
  /** Its node process, on pipes (absent on a PTY). */
  proc?: ChildProcess;
  output: string;
  /** `output`'s length in UTF-8 bytes. */
  bytes: number;
  truncated: boolean;
  limit: number;
  exit?: Exit;
  exited: Promise<Exit>;
  /** SIGTERM went out and SIGKILL follows (see stop). */
  stopping?: boolean;
}

export interface ClientSideOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Called whenever a terminal's output or exit status changes. */
  onTerminal: (id: string, output: string, exitCode: number | null | undefined) => void;
  /** A released terminal's process ended: its id names nothing any more. */
  onReleased?: (id: string) => void;
  /** Every terminal on a PTY, not only those that ask for one (AcpAgentConfig.ptyTerminals). */
  pty?: boolean;
}

export class AcpClientSide {
  private readonly terms = new Map<string, Term>();
  private nextTerm = 1;
  private rootReal: Promise<string> | undefined;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: ClientSideOptions) {
    this.cwd = opts.cwd;
    this.env = opts.env;
  }

  private async confine(p: unknown, forWrite: boolean): Promise<string> {
    if (typeof p !== 'string' || !path.isAbsolute(p))
      throw new RpcError(-32602, 'path must be an absolute path');
    this.rootReal ??= realOrSelf(this.cwd);
    const root = await this.rootReal;
    const target = forWrite ? await realTarget(path.normalize(p)) : await realOrSelf(path.normalize(p));
    if (!inside(root, target))
      throw new RpcError(
        -32602,
        `wandr only lets agents ${forWrite ? 'write' : 'read'} files inside the session folder (${this.cwd}); ${p} is outside it`,
      );
    return target;
  }

  async readTextFile(params: Rec): Promise<{ content: string }> {
    const file = await this.confine(params.path, false);
    let st;
    try {
      st = await stat(file);
    } catch {
      throw new RpcError(-32002, `File not found: ${str(params.path) ?? ''}`);
    }
    if (!st.isFile()) throw new RpcError(-32602, `Not a file: ${str(params.path) ?? ''}`);
    if (st.size > MAX_FILE) throw new RpcError(-32602, 'File is larger than 10 MB');
    let content = await readFile(file, 'utf8');
    const line = num(params.line);
    const limit = num(params.limit);
    if (line !== undefined || limit !== undefined) {
      const lines = content.split('\n');
      const start = Math.max(0, (line ?? 1) - 1);
      content = lines.slice(start, limit !== undefined ? start + Math.max(0, limit) : undefined).join('\n');
    }
    return { content };
  }

  async writeTextFile(params: Rec): Promise<Rec> {
    const content = str(params.content);
    if (content === undefined) throw new RpcError(-32602, 'content must be a string');
    if (content.length > MAX_FILE) throw new RpcError(-32602, 'Content is larger than 10 MB');
    const file = await this.confine(params.path, true);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
    return {};
  }

  // ------------------------------------------------------------- terminals

  createTerminal(params: Rec): { terminalId: string } {
    const command = str(params.command);
    if (!command) throw new RpcError(-32602, 'command is required');
    const args = arr(params.args).filter((a): a is string => typeof a === 'string');
    const env: NodeJS.ProcessEnv = { ...this.env };
    for (const v of arr(params.env)) {
      if (isRec(v) && typeof v.name === 'string' && typeof v.value === 'string') env[v.name] = v.value;
    }
    const cwd = str(params.cwd) ?? this.cwd;
    if (!path.isAbsolute(cwd)) throw new RpcError(-32602, 'cwd must be an absolute path');
    const limit = Math.max(1024, num(params.outputByteLimit) ?? DEFAULT_OUTPUT_LIMIT);
    const argv = terminalArgv(command, args, env, cwd);
    const asked = rec(rec(params['_meta'])['wandr'])['pty'];
    const pty =
      process.platform !== 'win32' && (this.opts.pty === true || (asked !== undefined && asked !== false));
    const id = `term_${this.nextTerm++}`;
    const { promise: exited, resolve } = Promise.withResolvers<Exit>();
    const term: Term = { id, pid: undefined, output: '', bytes: 0, truncated: false, limit, exited };
    const append = (text: string): void => {
      if (text === '') return;
      term.output += text;
      term.bytes += Buffer.byteLength(text);
      if (term.bytes > term.limit) {
        term.output = keepTail(term.output, term.limit);
        term.bytes = Buffer.byteLength(term.output);
        term.truncated = true;
      }
      this.opts.onTerminal(id, term.output, undefined);
    };
    const finish = (exitCode: number | null, signal: string | null): void => {
      if (term.exit) return;
      term.exit = { exitCode, signal };
      this.opts.onTerminal(id, term.output, exitCode);
      resolve(term.exit);
    };
    this.terms.set(id, term);
    if (pty) this.startPty(term, argv, cwd, env, rec(asked), append, finish);
    else {
      const [bin = command, ...rest] = argv;
      const proc = spawn(bin, rest, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      term.proc = proc;
      term.pid = proc.pid;
      // One decoder per stream: a character split across two of its chunks comes out whole.
      const out = new StringDecoder('utf8');
      const err = new StringDecoder('utf8');
      proc.stdout.on('data', (chunk: Buffer) => append(out.write(chunk)));
      proc.stderr.on('data', (chunk: Buffer) => append(err.write(chunk)));
      proc.once('error', (e) => {
        append(`${e.message}\n`);
        finish(127, null);
      });
      proc.once('close', (code, signal) => {
        append(out.end() + err.end());
        finish(code, signal);
      });
    }
    return { terminalId: id };
  }

  /** A terminal on a PTY: `size` is what the agent asked for (`{cols, rows}`), within reason. */
  private startPty(
    term: Term,
    argv: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    size: Rec,
    append: (text: string) => void,
    finish: (exitCode: number | null, signal: string | null) => void,
  ): void {
    const cols = Math.min(500, Math.max(20, Math.round(num(size.cols) ?? PTY_COLS)));
    const rows = Math.min(200, Math.max(5, Math.round(num(size.rows) ?? PTY_ROWS)));
    const decoder = new TextDecoder();
    let proc: Bun.Subprocess;
    try {
      proc = Bun.spawn(argv, {
        cwd,
        env: { ...env, TERM: 'xterm-256color', PAGER: 'cat', GIT_PAGER: 'cat' },
        terminal: {
          cols,
          rows,
          name: 'xterm-256color',
          data: (_t, bytes) => append(decoder.decode(bytes, { stream: true })),
        },
      });
    } catch (e) {
      append(`${e instanceof Error ? e.message : String(e)}\n`);
      finish(127, null);
      return;
    }
    term.pid = proc.pid;
    void proc.exited.then((code) => {
      // Let its last output land before the exit is reported.
      setTimeout(() => {
        append(decoder.decode());
        proc.terminal?.close();
        const sig = proc.signalCode;
        finish(sig === null ? code : null, sig === null ? null : String(sig));
      }, 20);
      return undefined;
    });
  }

  private term(params: Rec): Term {
    const t = this.terms.get(str(params.terminalId) ?? '');
    if (!t) throw new RpcError(-32002, 'Unknown terminal');
    return t;
  }

  /** What a terminal printed so far, and how it ended; undefined for one this side does not have. */
  output(terminalId: string): { output: string; exitCode?: number | null } | undefined {
    const t = this.terms.get(terminalId);
    if (t === undefined) return undefined;
    return { output: t.output, ...(t.exit ? { exitCode: t.exit.exitCode } : {}) };
  }

  terminalOutput(params: Rec): Rec {
    const t = this.term(params);
    return { output: t.output, truncated: t.truncated, ...(t.exit ? { exitStatus: t.exit } : {}) };
  }

  async waitForExit(params: Rec): Promise<Rec> {
    const t = this.term(params);
    return { ...(await t.exited) };
  }

  killTerminal(params: Rec): Rec {
    this.stop(this.term(params));
    return {};
  }

  /** The terminal runs a process that has not exited (wandr's own: it can be killed). */
  running(terminalId: string): boolean {
    const t = this.terms.get(terminalId);
    return t !== undefined && t.exit === undefined;
  }

  /** Stops what still runs in it (SIGTERM, then SIGKILL) and forgets it; the session hears once it ended. */
  releaseTerminal(params: Rec): Rec {
    const t = this.term(params);
    this.stop(t);
    this.terms.delete(t.id);
    const released = this.opts.onReleased;
    if (released !== undefined) void t.exited.then(() => released(t.id));
    return {};
  }

  /**
   * SIGTERM to the terminal's process group, then SIGKILL to the group after the grace
   * period, or once its leader is gone (what it started may ignore SIGTERM).
   */
  private stop(t: Term): void {
    if (t.exit || t.pid === undefined || t.stopping === true) return;
    t.stopping = true;
    this.signal(t, 'SIGTERM');
    const timer = setTimeout(() => this.signal(t, 'SIGKILL'), KILL_GRACE_MS);
    void t.exited.then(() => {
      clearTimeout(timer);
      if (process.platform !== 'win32' && t.pid !== undefined) {
        try {
          process.kill(-t.pid, 'SIGKILL');
        } catch {
          // the group is empty
        }
      }
      return undefined;
    });
  }

  private signal(t: Term, sig: NodeJS.Signals): void {
    if (t.exit || t.pid === undefined) return;
    try {
      if (process.platform === 'win32') t.proc?.kill(sig);
      else process.kill(-t.pid, sig);
    } catch {
      try {
        if (t.proc === undefined) process.kill(t.pid, sig);
        else t.proc.kill(sig);
      } catch {
        // gone
      }
    }
  }

  /** The terminals still running, by pid. */
  pids(): ProcessRoot[] {
    return [...this.terms.values()].flatMap((t) =>
      t.exit === undefined && t.pid !== undefined ? [{ pid: t.pid }] : [],
    );
  }

  /** Stops every terminal (their whole process groups), waiting a moment for them. */
  async dispose(): Promise<void> {
    const all = [...this.terms.values()];
    this.terms.clear();
    for (const t of all) this.stop(t);
    await Promise.all(
      all.map((t) => Promise.race([t.exited, new Promise((r) => setTimeout(r, KILL_GRACE_MS + 500))])),
    );
  }

  /** Handle one client-side request. Throws RpcError for bad requests. */
  async handle(method: string, params: Rec): Promise<unknown> {
    switch (method) {
      case 'fs/read_text_file':
        return this.readTextFile(params);
      case 'fs/write_text_file':
        return this.writeTextFile(params);
      case 'terminal/create':
        return this.createTerminal(params);
      case 'terminal/output':
        return this.terminalOutput(params);
      case 'terminal/wait_for_exit':
        return this.waitForExit(params);
      case 'terminal/kill':
        return this.killTerminal(params);
      case 'terminal/release':
        return this.releaseTerminal(params);
      default:
        throw new RpcError(-32601, `wandr does not implement ${method}`);
    }
  }
}

export function isClientSideMethod(method: string): boolean {
  return method.startsWith('fs/') || method.startsWith('terminal/');
}
