/**
 * Pi (pi.dev, `@earendil-works/pi-coding-agent`): its RPC mode, JSON records over
 * stdio (docs/rpc.md, rpc-commands.md, json.md of pi 1.1.0):
 *
 *   pi --mode rpc --session-id <id> [--session <file>] [--model provider/id] [--thinking level]
 *   us -> pi   {id, type: 'prompt' | 'abort' | 'set_model' | 'set_thinking_level' | 'get_state' | …}
 *   pi -> us   {id, type: 'response', command, success, data | error}
 *   pi -> us   session events: agent_start, message_start/update/end, tool_execution_start/
 *              update/end, agent_settled (nothing more will happen on its own), …
 *   pi -> us   {type: 'extension_ui_request', id, method: select | confirm | input | editor | notify}
 *   us -> pi   {type: 'extension_ui_response', id, value | confirmed | cancelled}
 *
 * Pi runs its tools without asking (it has no permission modes); an extension can ask
 * the user, and those questions are QuestionItems here. A message sent during a turn
 * waits in the core's queue and goes out when Pi has settled (no `acceptsMessage`).
 *
 * The MCP servers wandr gives agents reach Pi through a small extension (`-e`) that
 * registers them (`pi.registerMcpServer`, pi 0.99 and newer).
 *
 * Pi needs Node.js 22.19 or newer (and 23.8 or newer on 23): its launcher runs the
 * `node` on PATH, so a computer whose first `node` is older gets one that is new
 * enough put first on Pi's PATH (piPath).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  Attachment,
  ModelOption,
  NoticeItem,
  PermissionDecision,
  PermissionMode,
  QuestionItem,
  ResumableSession,
  SlashCommand,
  ThinkingItem,
  TextItem,
  ToolItem,
} from '@wandr/protocol';
import type {
  AgentAdapter,
  AgentEvents,
  AgentSession,
  AgentStartOptions,
  McpServer,
  ProcessRoot,
} from '../types.ts';
import {
  StatusTracker,
  arr,
  attachmentText,
  effortOptions,
  errorMessage,
  num,
  oneLine,
  rec,
  safeEvents,
  str,
  truncateOutput,
  type Rec,
} from '../shared/common.ts';
import { childEnv, pidsOf, runQuick, spawnAgent, type SpawnedAgent } from '../shared/proc.ts';
import { stateDir } from '../../config.ts';
import { findPiSession, listPiResumable, loadPiTranscript, piHistory } from './history.ts';
import { finishTool, modelKey, resultImages, resultText, splitModel, toolView } from './map.ts';

/** The pi binary: WANDR_PI_BIN, or `pi` on PATH, or where pi's installer puts it. */
export function piBin(env: NodeJS.ProcessEnv = process.env): string {
  const own = env['WANDR_PI_BIN'];
  if (own) return own;
  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, 'pi'))) return path.join(dir, 'pi');
  }
  for (const p of [path.join(homedir(), '.local/bin/pi'), path.join(homedir(), '.pi/agent/bin/pi')])
    if (existsSync(p)) return p;
  return 'pi';
}

const THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** A Node.js pi runs on: 22.19+ on 22, 23.8+ on 23 (zstd), anything from 24. */
function nodeOk(version: string | undefined): boolean {
  const m = /v?(\d+)\.(\d+)/.exec(version ?? '');
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return (major === 22 && minor >= 19) || (major === 23 && minor >= 8) || major >= 24;
}

let pathCache: { path: string | undefined; found?: string } | undefined;

/**
 * The PATH pi runs with: the daemon's when its first `node` is new enough (or pi
 * brings its own), else with a new enough one put first. Undefined: none was found.
 */
async function piPath(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string | undefined; found?: string }> {
  const base = env['PATH'] ?? '';
  if (env['WANDR_PI_BIN']) return { path: base };
  if (pathCache) return pathCache;
  const own = path.join(
    env['XDG_DATA_HOME'] || path.join(homedir(), '.local/share'),
    'pi-node/current/bin/node',
  );
  if (existsSync(own)) return (pathCache = { path: base });
  const first = await runQuick('node', ['--version'], 4000);
  if (nodeOk(first)) return (pathCache = { path: base });
  const nvm = path.join(homedir(), '.nvm/versions/node');
  let nvmNodes: string[] = [];
  try {
    nvmNodes = readdirSync(nvm)
      .toSorted((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => path.join(nvm, v, 'bin/node'));
  } catch {
    // no nvm
  }
  for (const node of ['/opt/homebrew/bin/node', '/usr/local/bin/node', ...nvmNodes]) {
    if (!existsSync(node)) continue;
    // oxlint-disable-next-line no-await-in-loop -- the first one that is new enough
    if (nodeOk(await runQuick(node, ['--version'], 4000)))
      return (pathCache = { path: `${path.dirname(node)}${path.delimiter}${base}` });
  }
  return (pathCache = { path: undefined, ...(first ? { found: first } : {}) });
}

const NODE_HINT =
  'Pi needs Node.js 22.19 or newer. Install a newer Node (or reinstall Pi with its installer: curl -fsSL https://pi.dev/install.sh | sh).';

/**
 * After an uncaught error Node says its version last ("Node.js v23.3.0"). On one too old
 * for pi that error is the Node's (pi 1.7.0 on 23.3: "Cannot read properties of undefined
 * (reading 'bind')" in undici); on any other, pi crashed for a reason of its own.
 */
function crashedOnOldNode(stderr: string): boolean {
  const version = /\nNode\.js (v\d+\.\d+\.\d+)\s*$/.exec(stderr)?.[1];
  return version !== undefined && !nodeOk(version);
}

/** The thinking levels a model takes (Model.thinkingLevelMap: a null level is not offered). */
function modelEfforts(m: Rec): string[] {
  if (m.reasoning !== true) return [];
  const map = rec(m.thinkingLevelMap);
  if (Object.keys(map).length === 0) return ['off', 'minimal', 'low', 'medium', 'high'];
  return THINKING_ORDER.filter((l) => l in map && map[l] !== null);
}

function modelOption(
  m: Rec,
  current: string | undefined,
  currentEffort: string | undefined,
): ModelOption | undefined {
  const id = modelKey(m);
  if (!id) return undefined;
  const efforts = effortOptions(modelEfforts(m).map((l) => ({ id: l })));
  return {
    id,
    name: str(m.name) ?? id,
    ...(id === current ? { isDefault: true } : {}),
    ...(efforts.length ? { efforts } : {}),
    ...(id === current && currentEffort ? { defaultEffort: currentEffort } : {}),
  };
}

function slashCommands(data: unknown): SlashCommand[] {
  return arr(rec(data).commands)
    .map(rec)
    .flatMap((c): SlashCommand[] => {
      const name = str(c.name);
      if (!name) return [];
      const scope = str(rec(c.sourceInfo).scope);
      const source: SlashCommand['source'] =
        c.source === 'extension'
          ? scope === 'temporary'
            ? 'builtin'
            : 'plugin'
          : scope === 'project'
            ? 'project'
            : 'user';
      const description = str(c.description);
      return [{ name, ...(description ? { description } : {}), source }];
    });
}

/**
 * Asks a short-lived pi (no session, no network) the given commands and returns their
 * responses' data, in order (undefined for one that failed or did not answer in time).
 */
async function askPi(
  bin: string,
  envPath: string | undefined,
  commands: Array<Record<string, unknown>>,
  timeoutMs = 20_000,
): Promise<unknown[]> {
  const answers: unknown[] = commands.map(() => undefined);
  let left = commands.length;
  let done: (() => void) | undefined;
  const all = new Promise<void>((resolve) => {
    done = resolve;
  });
  const proc = spawnAgent(bin, ['--mode', 'rpc', '--no-session', '--offline'], {
    cwd: homedir(),
    env: { ...childEnv(undefined, []), ...(envPath === undefined ? {} : { PATH: envPath }) },
    onLine: (v) => {
      const r = rec(v);
      if (r.type !== 'response') return;
      const i = Number(/^q(\d+)$/.exec(str(r.id) ?? '')?.[1]);
      if (!Number.isInteger(i) || i < 0 || i >= commands.length) return;
      if (r.success === true) answers[i] = r.data;
      if (--left === 0) done?.();
    },
  });
  commands.forEach((c, i) => proc.writeJson({ ...c, id: `q${i}` }));
  const timer = setTimeout(() => done?.(), timeoutMs);
  await Promise.race([all, proc.exited.then(() => undefined)]);
  clearTimeout(timer);
  void proc.kill(500);
  return answers;
}

interface PendingUi {
  uiId: string;
  method: string;
  question: string;
  /** The choices it offered: an answered or cancelled card still shows them. */
  options: Array<{ label: string }>;
}

/** The extension that gives Pi wandr's MCP servers (WANDR_PI_MCP_SERVERS: name, command, args, env). */
const MCP_EXTENSION = `// Written by wandr: registers the MCP servers of the wandr chat Pi runs in.
export default function (pi) {
  if (typeof pi.registerMcpServer !== 'function') return;
  let servers = [];
  try {
    servers = JSON.parse(process.env.WANDR_PI_MCP_SERVERS || '[]');
  } catch {
    return;
  }
  for (const s of servers) pi.registerMcpServer(s.name, { command: s.command, args: s.args, env: s.env });
}
`;

/** The `-e` arguments and environment that give Pi `servers` (none: nothing to add). */
function mcpLaunch(servers: McpServer[]): { args: string[]; env: Record<string, string> } {
  if (servers.length === 0) return { args: [], env: {} };
  const file = path.join(stateDir(), 'pi-mcp-extension.mjs');
  try {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== MCP_EXTENSION) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, MCP_EXTENSION);
    }
  } catch {
    return { args: [], env: {} };
  }
  // Pi takes letters, digits, `_` and `-` in a server's name.
  const list = servers.map((s) => ({ ...s, name: s.name.replace(/[^\w-]/g, '_') }));
  return { args: ['-e', file], env: { WANDR_PI_MCP_SERVERS: JSON.stringify(list) } };
}

class PiSession implements AgentSession {
  private readonly events: AgentEvents;
  private readonly status: StatusTracker;
  private proc: SpawnedAgent | undefined;
  private disposed = false;
  private sessionId: string;
  private model: string | undefined;
  private effort: string | undefined;
  /** Levels set so far: a state asked for before the last one has an old level. */
  private effortsSet = 0;
  private envPath: string | undefined;
  private readonly waiters = new Map<string, { resolve: (r: Rec) => void; reject: (e: Error) => void }>();
  private cmdSeq = 0;
  private readonly inst = randomUUID().slice(0, 8);
  /** The turn going on: when it began, what it cost, how it ended. */
  private turn:
    | {
        startedAt: number;
        seq: number;
        input: number;
        output: number;
        cost: number;
        context?: number;
        error?: string;
      }
    | undefined;
  private turnSeq = 0;
  private msgSeq = 0;
  /** The streaming text and thinking of the assistant message going on, by content index. */
  private readonly blocks = new Map<number, TextItem | ThinkingItem>();
  private readonly tools = new Map<string, { item: ToolItem; name: string }>();
  private readonly ui = new Map<string, PendingUi>();
  private noticeSeq = 0;
  private contextWindow: number | undefined;

  constructor(
    private readonly opts: AgentStartOptions,
    events: AgentEvents,
  ) {
    this.events = safeEvents(events);
    this.status = new StatusTracker(this.events);
    this.sessionId = opts.resumeId ?? randomUUID();
    this.model = opts.model;
    this.effort = opts.effort;
  }

  // ------------------------------------------------------------ lifecycle

  async init(): Promise<void> {
    const env = this.opts.env ?? process.env;
    if (this.opts.resumeId) {
      try {
        const file = await findPiSession(this.opts.resumeId, env);
        // No file: a chat never messaged (pi saves a session with its first message), which
        // `--session-id` starts under this id.
        if (file) {
          for (const item of await loadPiTranscript(file, this.opts.cwd, (d) => this.events.image(d)))
            this.events.upsert(item);
        }
      } catch (e) {
        this.notice('warn', `Could not load the earlier conversation: ${errorMessage(e)}`);
      }
    }
    this.events.nativeSessionId(this.sessionId);
    this.events.meta({ permissionModes: [] });
    this.envPath = (await piPath(env)).path;
    this.launch();
    this.status.emit();
    void this.refreshMeta();
  }

  private launch(): void {
    const env = this.opts.env ?? process.env;
    // --session-id: this chat's session in this folder, made the first time.
    const args = ['--mode', 'rpc', '--session-id', this.sessionId];
    if (this.model) args.push('--model', this.model);
    if (this.effort) args.push('--thinking', this.effort);
    const mcp = mcpLaunch(this.opts.mcpServers ?? []);
    args.push(...mcp.args);
    const proc = spawnAgent(piBin(env), args, {
      cwd: this.opts.cwd,
      env: {
        ...childEnv(this.opts.env, []),
        ...mcp.env,
        ...(this.envPath === undefined ? {} : { PATH: this.envPath }),
      },
      onLine: (v) => this.onLine(v),
      onInputLost: () =>
        this.lost(
          proc,
          'Pi stopped reading its input, so wandr stopped it. Send your message again to restart it.',
        ),
    });
    this.proc = proc;
    this.status.crashed = false;
    void this.watchExit(proc, env);
  }

  /** Pi exited: why, as the user can act on it (not installed, a Node too old, a crash). */
  private async watchExit(proc: SpawnedAgent, env: NodeJS.ProcessEnv): Promise<void> {
    const info = await proc.exited;
    if (this.proc !== proc || this.disposed) return;
    const tail = proc.stderrTail();
    let text: string;
    if (info.error && /ENOENT/.test(info.error.message))
      text = `Pi was not found (${piBin(env)}). Install it: curl -fsSL https://pi.dev/install.sh | sh`;
    else if (crashedOnOldNode(tail)) text = NODE_HINT;
    else {
      const last = oneLine(tail.trim().split('\n').slice(-3).join(' '), 300);
      text = `Pi exited unexpectedly (${info.signal ?? `code ${info.code ?? '?'}`})${last ? `: ${last}` : ''}`;
    }
    this.lost(proc, text);
  }

  /** The model, thinking level and its choices, and the commands, once pi has started. */
  private async refreshMeta(): Promise<void> {
    const set = this.effortsSet;
    try {
      const [state, levels, commands] = await Promise.all([
        this.call({ type: 'get_state' }),
        this.call({ type: 'get_available_thinking_levels' }),
        this.call({ type: 'get_commands' }),
      ]);
      this.applyState(state, set !== this.effortsSet);
      // ["off"] is a model that does not think: no levels to choose from.
      const ids = arr(rec(levels).levels).flatMap((l) => (typeof l === 'string' ? [l] : []));
      this.events.meta({
        efforts: ids.length === 1 && ids[0] === 'off' ? [] : effortOptions(ids.map((id) => ({ id }))),
        commands: slashCommands(commands),
      });
    } catch {
      // pi is not running (it reported why) or is too old to answer
    }
  }

  private applyState(state: unknown, oldEffort: boolean): void {
    const s = rec(state);
    const m = rec(s.model);
    const model = modelKey(m);
    if (model) this.model = model;
    const effort = oldEffort ? undefined : str(s.thinkingLevel);
    if (effort) this.effort = effort;
    const window = num(m.contextWindow);
    if (window) this.contextWindow = window;
    const title = str(s.sessionName);
    this.events.meta({
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(title ? { title } : {}),
    });
  }

  private lost(proc: SpawnedAgent, text: string): void {
    if (this.proc !== proc) return;
    this.proc = undefined;
    for (const w of this.waiters.values()) w.reject(new Error('Pi exited'));
    this.waiters.clear();
    this.cancelUi();
    if (this.disposed) return;
    this.notice('error', text);
    if (this.turn) this.finishTurn('error', text);
    this.status.crashed = true;
    this.status.turnActive = false;
    this.status.emit(true);
  }

  pids(): ProcessRoot[] {
    return pidsOf(this.proc);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const proc = this.proc;
    this.proc = undefined;
    for (const w of this.waiters.values()) w.reject(new Error('Session is closed'));
    this.waiters.clear();
    this.settleOpen('interrupted');
    await proc?.kill();
    this.status.turnActive = false;
    this.status.crashed = false;
    this.status.exited = true;
    this.status.emit();
  }

  // ------------------------------------------------------------ rpc

  private call(cmd: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const proc = this.proc;
    if (!proc) return Promise.reject(new Error('Pi is not running'));
    const id = `c${++this.cmdSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`${String(cmd.type)} timed out`));
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          if (r.success === true) resolve(r.data);
          else reject(new Error(str(r.error) ?? `${String(cmd.type)} failed`));
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      proc.writeJson({ ...cmd, id });
    });
  }

  private onLine(v: unknown): void {
    const e = rec(v);
    switch (e.type) {
      case 'response': {
        const id = str(e.id);
        const w = id === undefined ? undefined : this.waiters.get(id);
        if (w && id) {
          this.waiters.delete(id);
          w.resolve(e);
        }
        return;
      }
      case 'message_start':
        if (rec(e.message).role === 'assistant') {
          this.msgSeq += 1;
          this.blocks.clear();
        }
        return;
      case 'message_update':
        this.onUpdate(rec(e.assistantMessageEvent));
        return;
      case 'message_end':
        this.onMessageEnd(rec(e.message));
        return;
      case 'tool_execution_start':
        this.onToolStart(str(e.toolCallId), str(e.toolName), rec(e.args));
        return;
      case 'tool_execution_update':
        this.onToolUpdate(str(e.toolCallId), e.partialResult);
        return;
      case 'tool_execution_end':
        this.onToolEnd(str(e.toolCallId), str(e.toolName), e.result, e.isError === true);
        return;
      case 'agent_settled':
        if (this.turn)
          this.finishTurn(e.aborted === true ? 'interrupted' : this.turn.error ? 'error' : 'completed');
        return;
      case 'auto_retry_start':
        this.notice(
          'warn',
          `${oneLine(str(e.errorMessage) ?? 'An error', 160)}: retrying (${num(e.attempt) ?? '?'}/${num(e.maxAttempts) ?? '?'})…`,
        );
        return;
      case 'compaction_start':
        this.notice('info', 'Compacting conversation…');
        return;
      case 'compaction_end':
        if (e.aborted !== true)
          this.notice(
            str(e.errorMessage) ? 'warn' : 'info',
            str(e.errorMessage)
              ? `Compaction failed: ${oneLine(str(e.errorMessage) ?? '', 200)}`
              : 'Conversation compacted',
          );
        return;
      case 'session_info_changed': {
        const name = str(e.name);
        if (name) this.events.meta({ title: name });
        return;
      }
      case 'thinking_level_changed': {
        const level = str(e.level);
        if (level) {
          this.effort = level;
          this.events.meta({ effort: level });
        }
        return;
      }
      case 'extension_ui_request':
        this.onUiRequest(e);
        return;
      case 'extension_error':
        this.notice('warn', `A Pi extension failed: ${oneLine(str(e.error) ?? '', 200)}`);
        return;
      default:
        return; // agent_start, turn_start/end, agent_end, queue_update, retries' end, …
    }
  }

  // ------------------------------------------------------------ streaming

  private onUpdate(u: Rec): void {
    const type = str(u.type) ?? '';
    const index = num(u.contentIndex) ?? 0;
    const kind = type.startsWith('thinking') ? 'thinking' : type.startsWith('text') ? 'text' : undefined;
    if (!kind) return; // tool calls are shown when they run (tool_execution_start)
    let item = this.blocks.get(index);
    if (!item || item.kind !== kind) {
      const id = `pi:${this.inst}:${this.msgSeq}:${index}`;
      const ts = Date.now();
      const fresh: TextItem | ThinkingItem =
        kind === 'text'
          ? { kind: 'text', id, ts, text: '', streaming: true }
          : { kind: 'thinking', id, ts, text: '', streaming: true };
      item = fresh;
      this.blocks.set(index, fresh);
      this.events.upsert(fresh);
    }
    if (type.endsWith('_delta')) {
      const delta = str(u.delta) ?? '';
      if (delta === '') return;
      item.text += delta;
      this.events.delta(item.id, delta);
    } else if (type.endsWith('_end')) {
      const content = str(u.content);
      if (content !== undefined) item.text = content;
      item.streaming = false;
      this.events.upsert({ ...item });
    }
  }

  private closeBlocks(): void {
    for (const item of this.blocks.values()) {
      if (!item.streaming) continue;
      item.streaming = false;
      this.events.upsert({ ...item });
    }
  }

  private onMessageEnd(m: Rec): void {
    if (m.role !== 'assistant') return;
    this.closeBlocks();
    const t = this.turn;
    if (!t) return;
    const u = rec(m.usage);
    const input = num(u.input) ?? 0;
    t.input += input;
    t.output += num(u.output) ?? 0;
    t.cost += num(rec(u.cost).total) ?? 0;
    const context = input + (num(u.cacheRead) ?? 0) + (num(u.cacheWrite) ?? 0) + (num(u.output) ?? 0);
    if (context > 0) {
      t.context = context;
      // How full the context is, as the turn goes (the turn's footer says it again at the end).
      if (this.contextWindow) this.events.meta({ context: { tokens: context, window: this.contextWindow } });
    }
    if (m.stopReason === 'error') t.error = providerError(str(m.errorMessage));
  }

  private onToolStart(id: string | undefined, name: string | undefined, args: Rec): void {
    if (!id || !name) return;
    this.closeBlocks();
    const item: ToolItem = {
      kind: 'tool',
      id: `tool:${this.inst}:${id}`,
      ts: Date.now(),
      ...toolView(name, args, this.opts.cwd),
      status: 'running',
      input: args,
    };
    this.tools.set(id, { item, name });
    this.events.upsert(item);
  }

  private onToolUpdate(id: string | undefined, partial: unknown): void {
    const t = id === undefined ? undefined : this.tools.get(id);
    if (!t) return;
    const { output, truncated } = truncateOutput(resultText(partial));
    if (output === '') return;
    t.item = { ...t.item, output, ...(truncated ? { outputTruncated: true } : {}) };
    this.events.upsert(t.item);
  }

  private onToolEnd(
    id: string | undefined,
    name: string | undefined,
    result: unknown,
    isError: boolean,
  ): void {
    const t = id === undefined ? undefined : this.tools.get(id);
    if (!t) return;
    const done = finishTool(t.item, name ?? t.name, result, isError);
    const refs = resultImages(result).flatMap((im) => {
      const ref = this.events.image(im.data);
      return ref ? [ref] : [];
    });
    if (refs.length) done.images = refs;
    t.item = done;
    this.events.upsert(done);
  }

  // ------------------------------------------------------------ turns

  private beginTurn(): void {
    this.turnSeq += 1;
    this.turn = { startedAt: Date.now(), seq: this.turnSeq, input: 0, output: 0, cost: 0 };
    this.status.turnActive = true;
    this.status.emit();
  }

  private finishTurn(outcome: 'completed' | 'interrupted' | 'error', error?: string): void {
    const t = this.turn;
    if (!t) return;
    this.turn = undefined;
    this.settleOpen(outcome);
    const message = error ?? t.error;
    this.events.upsert({
      kind: 'turn',
      id: `turn:${this.inst}:${t.seq}`,
      ts: Date.now(),
      outcome,
      durationMs: Date.now() - t.startedAt,
      ...(t.cost > 0 ? { costUsd: Math.round(t.cost * 1e6) / 1e6 } : {}),
      ...(t.input > 0 ? { inputTokens: t.input } : {}),
      ...(t.output > 0 ? { outputTokens: t.output } : {}),
      ...(t.context ? { contextTokens: t.context } : {}),
      ...(t.context && this.contextWindow ? { contextWindow: this.contextWindow } : {}),
      ...(outcome === 'error' && message ? { error: message } : {}),
    });
    this.status.turnActive = false;
    this.status.emit();
  }

  /** Nothing stays open past its turn (or its session): streaming text, running tools, questions. */
  private settleOpen(outcome: 'completed' | 'interrupted' | 'error'): void {
    this.closeBlocks();
    for (const tool of this.tools.values()) {
      if (tool.item.status !== 'running') continue;
      tool.item = {
        ...tool.item,
        status: 'error',
        output: tool.item.output ?? (outcome === 'interrupted' ? 'Interrupted' : 'Failed'),
      };
      this.events.upsert(tool.item);
    }
    this.cancelUi();
  }

  private async prompt(text: string, attachments: Attachment[] | undefined): Promise<void> {
    if (!this.proc) this.launch();
    this.beginTurn();
    const images = (attachments ?? [])
      .filter((a) => a.mediaType.startsWith('image/'))
      .map((a) => ({ type: 'image', data: a.data, mimeType: a.mediaType }));
    const files = (attachments ?? []).filter((a) => !a.mediaType.startsWith('image/')).map(attachmentText);
    const message = [...files, text].join('\n\n');
    try {
      const data = rec(await this.call({ type: 'prompt', message, ...(images.length ? { images } : {}) }));
      // Consumed by an extension command: no run follows.
      if (data.disposition === 'handled') this.finishTurn('completed');
    } catch (e) {
      if (this.turn) this.finishTurn('error', errorMessage(e));
    }
  }

  // ------------------------------------------------------------ questions

  private onUiRequest(e: Rec): void {
    const uiId = str(e.id);
    const method = str(e.method);
    if (!uiId || !method) return;
    if (method === 'notify') {
      const level = e.notifyType === 'error' ? 'error' : e.notifyType === 'warning' ? 'warn' : 'info';
      this.notice(level, str(e.message) ?? '');
      return;
    }
    if (!['select', 'confirm', 'input', 'editor'].includes(method)) return; // status, widgets, titles: the terminal's
    const title = str(e.title) ?? 'Pi asks';
    const question = [title, str(e.message)].filter(Boolean).join('\n\n');
    const options =
      method === 'select'
        ? arr(e.options).flatMap((o) => (typeof o === 'string' ? [{ label: o }] : []))
        : method === 'confirm'
          ? [{ label: 'Yes' }, { label: 'No' }]
          : [];
    const item: QuestionItem = {
      kind: 'question',
      id: `question:${this.inst}:${uiId}`,
      ts: Date.now(),
      questions: [{ question, options, multiSelect: false }],
      status: 'pending',
    };
    this.ui.set(item.id, { uiId, method, question, options });
    this.status.pending.add(item.id);
    this.events.upsert(item);
    this.status.emit();
  }

  answerQuestion(itemId: string, answers: Record<string, string>): void {
    const p = this.ui.get(itemId);
    if (!p) return;
    this.ui.delete(itemId);
    this.status.pending.delete(itemId);
    const value = answers[p.question] ?? Object.values(answers)[0] ?? '';
    const reply =
      p.method === 'confirm'
        ? { confirmed: value === 'Yes' }
        : value === ''
          ? { cancelled: true }
          : { value };
    this.proc?.writeJson({ type: 'extension_ui_response', id: p.uiId, ...reply });
    this.events.upsert({
      kind: 'question',
      id: itemId,
      ts: Date.now(),
      questions: [{ question: p.question, options: p.options, multiSelect: false }],
      status: 'answered',
      answers,
    });
    this.status.emit();
  }

  private cancelUi(): void {
    for (const [itemId, p] of this.ui) {
      this.proc?.writeJson({ type: 'extension_ui_response', id: p.uiId, cancelled: true });
      this.status.pending.delete(itemId);
      this.events.upsert({
        kind: 'question',
        id: itemId,
        ts: Date.now(),
        questions: [{ question: p.question, options: p.options, multiSelect: false }],
        status: 'cancelled',
      });
    }
    this.ui.clear();
  }

  private notice(level: NoticeItem['level'], text: string): void {
    this.noticeSeq += 1;
    this.events.upsert({
      kind: 'notice',
      id: `notice:${this.inst}:${this.noticeSeq}`,
      ts: Date.now(),
      level,
      text,
    });
  }

  // ------------------------------------------------------------ actions

  async send(text: string, attachments?: Attachment[]): Promise<void> {
    if (this.disposed) throw new Error('Session is closed');
    await this.prompt(text, attachments);
  }

  async interrupt(): Promise<void> {
    this.cancelUi();
    if (!this.turn) {
      this.status.emit();
      return;
    }
    try {
      await this.call({ type: 'abort' });
    } catch {
      // pi is gone: lost() ended the turn
    }
  }

  resolvePermission(_itemId: string, _decision: PermissionDecision, _message?: string): void {
    // Pi asks no permission (an extension's question is a QuestionItem).
  }

  async setPermissionMode(_mode: PermissionMode): Promise<void> {
    // none: Pi runs its tools without asking
  }

  async setModel(model: string): Promise<void> {
    const target = splitModel(model);
    if (!target) return;
    this.model = model;
    if (!this.proc) {
      this.events.meta({ model });
      return;
    }
    try {
      await this.call({ type: 'set_model', ...target });
      await this.refreshMeta();
    } catch (e) {
      this.notice('warn', `Could not switch to ${model}: ${errorMessage(e)}`);
    }
  }

  async setEffort(effort: string): Promise<void> {
    this.effort = effort;
    this.effortsSet += 1;
    if (!this.proc) {
      this.events.meta({ effort });
      return;
    }
    try {
      await this.call({ type: 'set_thinking_level', level: effort });
      this.events.meta({ effort });
    } catch (e) {
      this.notice('warn', `Could not set the thinking level: ${errorMessage(e)}`);
    }
  }
}

/**
 * A provider's error as a sentence: pi passes the response body on ("402 {"error":
 * {"message":"Your credits are depleted…"}}"); its innermost message is the readable part.
 */
function providerError(raw: string | undefined, depth = 0): string | undefined {
  if (!raw) return undefined;
  const status = /^\s*(\d{3})\b/.exec(raw)?.[1] ?? /"code"\s*:\s*(\d{3})/.exec(raw)?.[1];
  const inner = [...raw.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].at(-1)?.[1];
  if (inner === undefined) return oneLine(raw, 300);
  let text = inner;
  try {
    const parsed: unknown = JSON.parse(`"${inner}"`);
    if (typeof parsed === 'string') text = parsed;
  } catch {
    // as it is
  }
  // The message may itself be the body of another error (JSON inside JSON).
  if (depth < 3 && /"message"\s*:/.test(text)) {
    const deeper = providerError(text, depth + 1);
    if (deeper) return status && !/^\d{3}:/.test(deeper) ? `${status}: ${deeper}` : deeper;
  }
  return oneLine(`${status ? `${status}: ` : ''}${text.trim()}`, 300);
}

export function createPiAdapter(): AgentAdapter {
  return {
    kind: 'pi',
    name: 'Pi',
    monogram: 'Pi',
    history: piHistory(),
    async detect() {
      const bin = piBin();
      // With the Node pi runs on: on an older one, pi 1.7 fails even to say its version.
      const node = await piPath();
      const version = await runQuick(bin, ['--version'], 10_000, false, {
        ...process.env,
        ...(node.path === undefined ? {} : { PATH: node.path }),
      });
      if (version === undefined)
        return {
          available: false,
          permissionModes: [],
          // Without a new enough Node, an installed pi cannot even say its version.
          setupHint:
            node.path === undefined && existsSync(bin)
              ? `${NODE_HINT}${node.found ? ` (This computer has ${node.found}.)` : ''}`
              : 'Not installed. On your computer run: curl -fsSL https://pi.dev/install.sh | sh',
        };
      if (node.path === undefined)
        return {
          available: false,
          version: version.trim(),
          permissionModes: [],
          setupHint: `${NODE_HINT}${node.found ? ` (This computer has ${node.found}.)` : ''}`,
        };
      const [state, models, commands] = await askPi(bin, node.path, [
        { type: 'get_state' },
        { type: 'get_available_models' },
        { type: 'get_commands' },
      ]);
      const current = modelKey(rec(rec(state).model));
      const currentEffort = str(rec(state).thinkingLevel);
      const options = arr(rec(models).models)
        .map(rec)
        .flatMap((m) => {
          const o = modelOption(m, current, currentEffort);
          return o ? [o] : [];
        })
        .toSorted((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
      return {
        available: true,
        version: version.trim(),
        models: options.map((o) => o.id),
        modelOptions: options,
        permissionModes: [],
        commands: slashCommands(commands),
        ...(options.length === 0
          ? { setupHint: 'No model is set up. On your computer run `pi`, then /login to choose a provider.' }
          : {}),
      };
    },
    async start(opts, events) {
      const session = new PiSession(opts, events);
      await session.init();
      return session;
    },
    async listResumable(limit?: number): Promise<ResumableSession[]> {
      return listPiResumable(limit ?? 50);
    },
  };
}
