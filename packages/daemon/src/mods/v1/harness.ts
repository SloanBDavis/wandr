/**
 * The harness kit of mod API 1: a mod's `wandr.harness({...})` as an
 * AgentAdapter. This file is the only place the kit meets the core's agent
 * contract (agents/types.ts): when that contract changes, this file changes
 * and the kit, which mods are written against, does not.
 *
 * A turn: `send` starts it (the chat is running), and it ends when the
 * harness's `send` settles or it calls `emit.done()`; the kit then closes
 * what is still open (streaming text, tool calls and sub-agents, apart from
 * commands left running in the background) and adds the turn's end. Questions
 * and approvals the turn still waits on are cancelled when it is stopped or
 * ends. A harness with `steer` takes messages in the middle of a turn: the
 * turn that runs ends there, and the rest of the work is the new message's.
 */
import type {
  AgentEmitter,
  Harness,
  HarnessAttachment,
  HarnessEmitter,
  HarnessSession,
  McpServer as ModMcpServer,
  PermissionAsk,
  Question,
  SubagentCall,
  SubagentHandle,
  ToolCall,
  ToolHandle,
} from '@wandr/mod-api';
import type {
  ChatItem,
  EffortOption,
  ImageRef,
  ModelOption,
  PermissionDecision,
  PermissionMode,
  ResumableSession,
  SlashCommand,
  ToolDetail,
  ToolItem,
  ToolStatus,
  TurnItem,
} from '@wandr/protocol';
import { DOCUMENT_LIMIT, documentTitle } from '../../agents/acp/map.ts';
import { truncateOutput } from '../../agents/shared/common.ts';
import { countPatch, unifiedDiff } from '../../agents/shared/diff.ts';
import type {
  AgentAdapter,
  AgentAttachment,
  AgentEvents,
  AgentSession,
  AgentStartOptions,
  ProcessRoot,
} from '../../agents/types.ts';
import { randomId } from '../../util/files.ts';
import { isRecord } from '../../util/guards.ts';
import type { ModRegistrar } from '../types.ts';

/** After a stop, how long the harness's `send` may take to return before the turn is ended for it. */
const STOP_GRACE_MS = 3000;
/** How long `dispose`, `interrupt`, a setting, `stop` and `history` may take. */
const CALL_LIMIT_MS = 5000;
const MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
const TODO_STATES = ['pending', 'in_progress', 'completed'] as const;
const COMMAND_NAME = /^[\w][\w:.-]{0,63}$/;

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * What a mod passed, looked at as what it may really be: mods are JavaScript too, and
 * their arguments are checked, not trusted to match the types.
 */
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
/** Text a mod passed: a string, a number or a boolean as one, else nothing. */
const textOf = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
/** A number that can be shown: finite, not negative. */
const countOf = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const intOf = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined;
const modeOf = (v: unknown): PermissionMode | undefined => MODES.find((m) => m === v);

type QuestionItem = Extract<ChatItem, { kind: 'question' }>['questions'][number];

/** One question a mod asked, checked. */
function questionOf(q: Record<string, unknown>): QuestionItem {
  const out: QuestionItem = {
    question: textOf(q['question']),
    options: listOf(q['options'])
      .filter(isRecord)
      .map((o) => {
        const option: QuestionItem['options'][number] = { label: textOf(o['label']) };
        const description = strOf(o['description']);
        if (description !== undefined) option.description = description;
        return option;
      }),
  };
  const header = strOf(q['header']);
  if (header !== undefined) out.header = header;
  if (q['multiSelect'] === true) out.multiSelect = true;
  return out;
}

/** Runs `fn` with a time limit: its value, or its failure (or lateness) thrown. */
async function limited<T>(fn: () => T | Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('it took too long')), CALL_LIMIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `limited`, with its failure reported, never thrown: undefined then. */
async function bounded<T>(fn: () => T | Promise<T>, onError: (err: unknown) => void): Promise<T | undefined> {
  try {
    return await limited(fn);
  } catch (err) {
    onError(err);
    return undefined;
  }
}

function effortsOf(v: unknown): EffortOption[] {
  return listOf(v)
    .map(rec)
    .flatMap((e) => {
      const id = strOf(e['id']);
      if (id === undefined || id === '') return [];
      const name = strOf(e['name']);
      const description = strOf(e['description']);
      return [
        {
          id,
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
        },
      ];
    });
}

/** A harness's models, checked, as the app lists them. */
function modelsOf(v: unknown): ModelOption[] {
  return listOf(v)
    .map(rec)
    .flatMap((m) => {
      const id = strOf(m['id']);
      if (id === undefined || id === '') return [];
      const name = strOf(m['name']);
      const description = strOf(m['description']);
      const efforts = effortsOf(m['efforts']);
      const defaultEffort = strOf(m['defaultEffort']);
      const sizes = listOf(m['contextSizes']).flatMap((n) => {
        const size = intOf(n);
        return size !== undefined && size > 0 ? [size] : [];
      });
      const defaultSize = intOf(m['defaultContextSize']);
      const option: ModelOption = {
        id,
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
        ...(m['default'] === true ? { isDefault: true } : {}),
        ...(efforts.length > 0 ? { efforts } : {}),
        ...(defaultEffort === undefined ? {} : { defaultEffort }),
        ...(sizes.length > 0 ? { contextSizes: sizes } : {}),
        ...(defaultSize !== undefined && defaultSize > 0 ? { defaultContextSize: defaultSize } : {}),
        ...(m['fast'] === true ? { fast: true } : {}),
      };
      return [option];
    });
}

/** A tool call's detail as a harness gave it (`ToolCallDetail`), checked, as the app shows it. */
function detailFrom(raw: unknown): ToolDetail | undefined {
  const d = rec(raw);
  const path = strOf(d['path']);
  switch (d['type']) {
    case 'command': {
      const command = strOf(d['command']);
      if (command === undefined) return undefined;
      const cwd = strOf(d['cwd']);
      const exitCode = intOf(d['exitCode']);
      return {
        type: 'command',
        command,
        ...(cwd === undefined ? {} : { cwd }),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(d['background'] === true ? { background: true } : {}),
      };
    }
    case 'diff': {
      if (path === undefined) return undefined;
      const patch = strOf(d['patch']);
      if (patch !== undefined) return { type: 'diff', path, patch, ...countPatch(patch) };
      const after = strOf(d['after']);
      if (after === undefined) return undefined;
      const before = strOf(d['before']) ?? '';
      return { type: 'diff', path, ...unifiedDiff(before, after, path, { isNew: before === '' }) };
    }
    case 'file': {
      if (path === undefined) return undefined;
      const content = strOf(d['content']);
      return {
        type: 'file',
        path,
        ...(content === undefined ? {} : { content: truncateOutput(content).output }),
      };
    }
    case 'todos':
      return {
        type: 'todos',
        todos: listOf(d['todos'])
          .map(rec)
          .flatMap((t) => {
            const status = TODO_STATES.find((s) => s === t['status']);
            const text = textOf(t['text']);
            return text === '' || status === undefined ? [] : [{ text, status }];
          }),
      };
    case 'search': {
      const query = strOf(d['query']);
      if (query === undefined) return undefined;
      return { type: 'search', query, ...(path === undefined ? {} : { path }) };
    }
    case 'url': {
      const url = strOf(d['url']);
      return url === undefined ? undefined : { type: 'url', url };
    }
    case 'document': {
      if (path === undefined) return undefined;
      const text = strOf(d['text']);
      const summary = strOf(d['summary']);
      return {
        type: 'document',
        path,
        title: strOf(d['title']) ?? documentTitle(path, text),
        ...(summary === undefined ? {} : { summary }),
        ...(text === undefined
          ? {}
          : text.length > DOCUMENT_LIMIT
            ? { text: text.slice(0, DOCUMENT_LIMIT), textTruncated: true }
            : { text }),
        ...(d['requestFeedback'] === true ? { requestFeedback: true } : {}),
      };
    }
    default:
      return undefined;
  }
}

/** What API 1.0 shows natively without a detail: a Bash command, a file read or written. */
function guessDetail(name: string, input: unknown): ToolDetail | undefined {
  if (!isRecord(input)) return undefined;
  if (name === 'Bash' && typeof input['command'] === 'string')
    return { type: 'command', command: input['command'] };
  if ((name === 'Read' || name === 'Write' || name === 'Edit') && typeof input['path'] === 'string')
    return { type: 'file', path: input['path'] };
  return undefined;
}

/** A call's title when the harness gave none. */
function titleOf(name: string, detail: ToolDetail | undefined): string {
  if (detail?.type === 'command') return detail.command;
  if (detail?.type === 'diff' || detail?.type === 'file') return detail.path;
  if (detail?.type === 'document') return detail.title;
  if (detail?.type === 'search') return detail.query;
  if (detail?.type === 'url') return detail.url;
  return name;
}

/** Its output, cut to its start and end when long (the end is where errors are). */
function clip(output: string | undefined): { output?: string; outputTruncated?: boolean } {
  if (output === undefined) return {};
  const { output: text, truncated } = truncateOutput(output);
  return truncated ? { output: text, outputTruncated: true } : { output: text };
}

const isBackground = (item: ToolItem): boolean =>
  item.detail?.type === 'command' && item.detail.background === true;

/** How a turn ended, and what it used (`TurnResult`). */
interface Outcome {
  error?: string;
  usage: Pick<TurnItem, 'costUsd' | 'inputTokens' | 'outputTokens' | 'contextTokens' | 'contextWindow'>;
}

/** What `send` resolved with, or `done` was given: a failure's message, or a `TurnResult`. */
function outcomeOf(v: unknown): Outcome {
  if (typeof v === 'string') return { error: v || 'The turn failed.', usage: {} };
  const r = rec(v);
  const usage: Outcome['usage'] = {};
  for (const key of ['costUsd', 'inputTokens', 'outputTokens', 'contextTokens', 'contextWindow'] as const) {
    const n = countOf(r[key]);
    if (n !== undefined) usage[key] = n;
  }
  return r['error'] === undefined ? { usage } : { error: textOf(r['error']) || 'The turn failed.', usage };
}

/** A harness definition, checked. */
interface Kit {
  def: Harness;
  id: string;
  name: string;
  models: ModelOption[];
  /** Its permission modes; the first is the default. */
  modes: PermissionMode[];
  efforts: EffortOption[];
  canFork: boolean;
}

interface Turn {
  started: number;
  ended: boolean;
  interrupted: boolean;
  /** After a stop: when the turn is ended for a harness that does not end it. */
  grace?: ReturnType<typeof setTimeout>;
}

/** One `send` of the harness: the turn it runs now (a steered message starts another). */
interface Run {
  turn: Turn;
}

interface Stream {
  id: string;
  text: string;
}

/** Where what the agent says goes: the chat itself, or a sub-agent's card (`parentId`). */
interface Lane {
  parentId?: string;
  text?: Stream;
  thinking?: Stream;
  /** Its sub-agent ended: what it still says is dropped. */
  closed?: boolean;
}

/** A tool call (or sub-agent) still open. */
interface OpenTool {
  item: ToolItem;
  /** Stops it alone (`ToolCall.stop`). */
  stop?: () => unknown;
  /** A sub-agent's own lane. */
  lane?: Lane;
}

type Ask =
  | {
      kind: 'permission';
      item: Extract<ChatItem, { kind: 'permission' }>;
      resolve(v: 'allow' | 'deny'): void;
    }
  | {
      kind: 'question';
      item: Extract<ChatItem, { kind: 'question' }>;
      resolve(v: Record<string, string> | undefined): void;
    };

class KitSession implements AgentSession {
  private session: HarnessSession | undefined;
  private turn: Turn | undefined;
  private run: Run | undefined;
  private readonly main: Lane = {};
  /** Open tool calls and sub-agents, by item id. */
  private readonly tools = new Map<string, OpenTool>();
  private readonly asks = new Map<string, Ask>();
  private mode: PermissionMode;
  private disposed = false;
  /** `pids` threw once already: counted once, not on every scan. */
  private pidsFailed = false;

  constructor(
    private readonly kit: Kit,
    private readonly opts: AgentStartOptions,
    private readonly events: AgentEvents,
    private readonly mod: ModRegistrar,
  ) {
    this.mode = modeOf(opts.permissionMode) ?? kit.modes[0] ?? 'default';
    if (!kit.modes.includes(this.mode)) this.mode = kit.modes[0] ?? 'default';
  }

  async start(): Promise<void> {
    const { def, models } = this.kit;
    const tools: ModMcpServer[] = (this.opts.mcpServers ?? []).map((s) => ({
      name: s.name,
      command: s.command,
      args: [...s.args],
      env: { ...s.env },
    }));
    const model = this.opts.model ?? models.find((m) => m.isDefault === true)?.id;
    const forkFrom = this.kit.canFork ? this.opts.forkFrom : undefined;
    const session = await def.start({
      cwd: this.opts.cwd,
      ...(model === undefined ? {} : { model }),
      ...(this.opts.resumeId === undefined ? {} : { resumeId: this.opts.resumeId }),
      ...(forkFrom === undefined ? {} : { forkFrom }),
      permissionMode: this.mode,
      ...(this.opts.effort === undefined ? {} : { effort: this.opts.effort }),
      ...(this.opts.contextSize === undefined ? {} : { contextSize: this.opts.contextSize }),
      ...(this.opts.fast === undefined ? {} : { fast: this.opts.fast }),
      tools,
      emit: this.emitter(),
    });
    if (typeof rec(session)['send'] !== 'function')
      throw new Error(`${this.kit.name}'s start() returned no session with a send()`);
    this.session = session;
    if (this.opts.resumeId !== undefined) this.events.nativeSessionId(this.opts.resumeId);
    this.events.meta({
      ...(model === undefined ? {} : { model }),
      permissionMode: this.mode,
      permissionModes: this.kit.modes,
      ...(this.kit.efforts.length > 0 ? { efforts: this.kit.efforts } : {}),
    });
  }

  private live(): boolean {
    return !this.disposed;
  }

  private busy(): boolean {
    return this.turn !== undefined && !this.turn.ended;
  }

  private fault(what: string): (err: unknown) => void {
    return (err) => this.mod.fault(`${this.kit.name}: ${what}`, err);
  }

  // ------------------------------------------------------------- emitting

  private closeStream(lane: Lane, kind: 'text' | 'thinking'): void {
    const s = lane[kind];
    if (s === undefined) return;
    delete lane[kind];
    const parent = lane.parentId === undefined ? {} : { parentId: lane.parentId };
    this.events.upsert({ id: s.id, ts: Date.now(), kind, text: s.text, streaming: false, ...parent });
  }

  private closeLane(lane: Lane): void {
    this.closeStream(lane, 'text');
    this.closeStream(lane, 'thinking');
  }

  private stream(lane: Lane, kind: 'text' | 'thinking', chunk: unknown): void {
    if (!this.live() || lane.closed === true) return;
    const piece = textOf(chunk);
    if (piece === '') return;
    this.closeStream(lane, kind === 'text' ? 'thinking' : 'text');
    let s = lane[kind];
    if (s === undefined) {
      s = { id: `${kind === 'text' ? 'kt' : 'kk'}_${randomId()}`, text: '' };
      lane[kind] = s;
      const parent = lane.parentId === undefined ? {} : { parentId: lane.parentId };
      this.events.upsert({ id: s.id, ts: Date.now(), kind, text: '', streaming: true, ...parent });
    }
    s.text += piece;
    this.events.delta(s.id, piece);
  }

  /** What the agent (`lane` the chat) or a sub-agent (its card) says and does. */
  private agentEmitter(lane: Lane): AgentEmitter {
    return {
      text: (chunk) => this.stream(lane, 'text', chunk),
      thinking: (chunk) => this.stream(lane, 'thinking', chunk),
      tool: (call) => this.tool(lane, call),
      subagent: (call) => this.subagent(lane, call),
    };
  }

  private emitter(): HarnessEmitter {
    return {
      ...this.agentEmitter(this.main),
      permission: (request) => this.permission(request),
      question: (questions) => this.question(questions),
      sessionId: (id) => {
        const native = textOf(id);
        if (this.live() && native !== '') this.events.nativeSessionId(native);
      },
      error: (message) => {
        if (!this.live()) return;
        this.closeLane(this.main);
        this.events.upsert({
          id: `kn_${randomId()}`,
          ts: Date.now(),
          kind: 'notice',
          level: 'error',
          text: textOf(message) || 'The harness failed.',
        });
      },
      done: (result) => {
        if (this.turn !== undefined)
          this.end(this.turn, result === undefined ? { usage: {} } : outcomeOf(result));
      },
      meta: (meta) => this.meta(meta),
    };
  }

  private meta(raw: unknown): void {
    if (!this.live()) return;
    const m = rec(raw);
    const out: Parameters<AgentEvents['meta']>[0] = {};
    const model = strOf(m['model']);
    if (model !== undefined && model !== '') out.model = model;
    if (Array.isArray(m['models'])) {
      out.modelOptions = modelsOf(m['models']);
      out.models = out.modelOptions.map((o) => o.id);
    }
    const title = strOf(m['title']);
    if (title !== undefined) out.title = title;
    const context = rec(m['context']);
    const tokens = countOf(context['tokens']);
    const window = countOf(context['window']);
    if (tokens !== undefined && window !== undefined && window > 0) out.context = { tokens, window };
    if (Array.isArray(m['commands']))
      out.commands = listOf(m['commands'])
        .map(rec)
        .flatMap((c) => {
          const name = strOf(c['name'])?.replace(/^\//, '');
          if (name === undefined || !COMMAND_NAME.test(name)) return [];
          const command: SlashCommand = { name };
          const description = strOf(c['description']);
          const argumentHint = strOf(c['argumentHint']);
          if (description !== undefined) command.description = description;
          if (argumentHint !== undefined) command.argumentHint = argumentHint;
          return [command];
        });
    const mode = modeOf(m['permissionMode']);
    if (mode !== undefined && this.kit.modes.includes(mode)) out.permissionMode = this.mode = mode;
    const effort = strOf(m['effort']);
    if (effort !== undefined) out.effort = effort;
    const size = intOf(m['contextSize']);
    if (size !== undefined && size >= 0) out.contextSize = size;
    if (typeof m['fast'] === 'boolean') out.fast = m['fast'];
    if (Object.keys(out).length > 0) this.events.meta(out);
  }

  /** Adds images to a call: bytes at once, files once read. */
  private images(open: OpenTool, raw: unknown): void {
    const now: ImageRef[] = [];
    for (const img of listOf(raw).map(rec)) {
      const name = strOf(img['name']);
      const data = img['data'];
      const path = strOf(img['path']);
      if (typeof data === 'string' || data instanceof Uint8Array) {
        const ref = this.events.image(data, name);
        if (ref !== undefined) now.push(ref);
      } else if (path !== undefined) {
        void this.events.imageFile(path, name).then((ref) => {
          if (ref !== undefined && this.live())
            this.put(open, { images: [...(open.item.images ?? []), ref] });
          return ref;
        });
      }
    }
    if (now.length > 0) this.put(open, { images: [...(open.item.images ?? []), ...now] });
  }

  /** A tool call (or a sub-agent's card) starts in `lane`. */
  private open(lane: Lane, item: ToolItem, stop: unknown, images: unknown): OpenTool {
    const open: OpenTool = { item };
    if (typeof stop === 'function') {
      open.stop = (): unknown => Reflect.apply(stop, undefined, []);
      item.stoppable = true;
    }
    if (lane.parentId !== undefined) item.parentId = lane.parentId;
    if (!this.live() || lane.closed === true) return open;
    this.tools.set(item.id, open);
    this.closeLane(lane);
    this.events.upsert(item);
    this.images(open, images);
    return open;
  }

  private isOpen(open: OpenTool): boolean {
    return this.live() && this.tools.get(open.item.id) === open;
  }

  /** A change to a call, shown. */
  private put(open: OpenTool, change: Partial<ToolItem>): void {
    open.item = { ...open.item, ...change };
    if (this.live()) this.events.upsert(open.item);
  }

  /** A call ends; a sub-agent's card ends with all it still has open. */
  private close(open: OpenTool, change: Partial<ToolItem> & { status: ToolStatus }): void {
    this.tools.delete(open.item.id);
    this.put(open, change);
    const lane = open.lane;
    if (lane === undefined) return;
    lane.closed = true;
    this.closeLane(lane);
    // Deleting from a Map while going through it is fine: what is gone is not visited.
    for (const child of this.tools.values())
      if (child.item.parentId === open.item.id && this.tools.get(child.item.id) === child)
        this.abandon(child, change.status === 'done', 'Its agent ended first');
  }

  /** Closes a call its harness left open: done when what it was part of ended well, else failed. */
  private abandon(open: OpenTool, ok: boolean, note: string): void {
    this.close(open, {
      status: ok ? 'done' : 'error',
      ...(ok || open.item.output !== undefined ? {} : { output: note }),
    });
  }

  private handle(open: OpenTool): ToolHandle {
    return {
      update: (change) => {
        if (!this.isOpen(open)) return;
        const p = rec(change);
        const title = strOf(p['title']);
        const detail = p['detail'] === undefined ? undefined : detailFrom(p['detail']);
        this.put(open, {
          ...(title === undefined ? {} : { title }),
          ...(detail === undefined ? {} : { detail }),
          ...clip(strOf(p['output'])),
        });
        this.images(open, p['images']);
      },
      finish: (end) => {
        if (!this.isOpen(open)) return;
        const r = rec(end);
        const exitCode = intOf(r['exitCode']);
        let detail = (r['detail'] === undefined ? undefined : detailFrom(r['detail'])) ?? open.item.detail;
        if (exitCode !== undefined && detail?.type === 'command') detail = { ...detail, exitCode };
        const given = r['status'];
        const status: ToolStatus =
          given === 'error' || given === 'denied' || given === 'done'
            ? given
            : exitCode !== undefined && exitCode !== 0
              ? 'error'
              : 'done';
        this.close(open, {
          status,
          ...(detail === undefined ? {} : { detail }),
          ...clip(strOf(r['output'])),
        });
        this.images(open, r['images']);
      },
    };
  }

  private tool(lane: Lane, raw: ToolCall): ToolHandle {
    const call = rec(raw);
    const name = strOf(call['name']) || 'Tool';
    const input = call['input'];
    const detail = detailFrom(call['detail']) ?? guessDetail(name, input);
    const item: ToolItem = {
      id: `kc_${randomId()}`,
      ts: Date.now(),
      kind: 'tool',
      name,
      title: strOf(call['title']) ?? titleOf(name, detail),
      status: 'running',
      ...(input === undefined ? {} : { input }),
      ...(detail === undefined ? {} : { detail }),
    };
    return this.handle(this.open(lane, item, call['stop'], call['images']));
  }

  private subagent(lane: Lane, raw: SubagentCall): SubagentHandle {
    const call = rec(raw);
    const prompt = strOf(call['prompt']);
    const given = call['input'];
    const input = prompt === undefined ? given : isRecord(given) ? { ...given, prompt } : { prompt };
    const item: ToolItem = {
      id: `ka_${randomId()}`,
      ts: Date.now(),
      kind: 'tool',
      name: 'Task',
      title: textOf(call['title']).trim() || 'Agent',
      status: 'running',
      ...(input === undefined ? {} : { input }),
    };
    const open = this.open(lane, item, call['stop'], undefined);
    open.lane = { parentId: item.id };
    return { ...this.handle(open), emit: this.agentEmitter(open.lane) };
  }

  private permission(raw: PermissionAsk): Promise<'allow' | 'deny'> {
    if (!this.live()) return Promise.resolve('deny');
    this.closeLane(this.main);
    const request = rec(raw);
    const tool = strOf(request['tool']) || 'Tool';
    const input = request['input'];
    const detail = detailFrom(request['detail']) ?? guessDetail(tool, input);
    const item: Extract<ChatItem, { kind: 'permission' }> = {
      id: `kp_${randomId()}`,
      ts: Date.now(),
      kind: 'permission',
      toolName: tool,
      title: strOf(request['title']) ?? tool,
      ...(input === undefined ? {} : { input }),
      ...(detail === undefined ? {} : { detail }),
      status: 'pending',
      canDenyWithMessage: false,
    };
    return new Promise((resolve) => {
      this.asks.set(item.id, { kind: 'permission', item, resolve });
      this.events.upsert(item);
      this.events.status('waiting');
    });
  }

  private question(raw: readonly Question[]): Promise<Record<string, string> | undefined> {
    const questions: unknown = raw;
    if (!this.live() || !Array.isArray(questions)) return Promise.resolve(undefined);
    this.closeLane(this.main);
    const item: Extract<ChatItem, { kind: 'question' }> = {
      id: `kq_${randomId()}`,
      ts: Date.now(),
      kind: 'question',
      questions: listOf(questions).filter(isRecord).map(questionOf),
      status: 'pending',
    };
    return new Promise((resolve) => {
      this.asks.set(item.id, { kind: 'question', item, resolve });
      this.events.upsert(item);
      this.events.status('waiting');
    });
  }

  /** After an answer: running again, unless something else still waits for the user. */
  private afterAnswer(): void {
    if (this.asks.size > 0) return;
    this.events.status(this.busy() ? 'running' : 'idle');
  }

  /** Cancels what still waits for the user. */
  private cancelAsks(): void {
    for (const ask of this.asks.values()) {
      if (ask.kind === 'permission') {
        this.events.upsert({ ...ask.item, ts: Date.now(), status: 'cancelled' });
        ask.resolve('deny');
      } else {
        this.events.upsert({ ...ask.item, ts: Date.now(), status: 'cancelled' });
        ask.resolve(undefined);
      }
    }
    this.asks.clear();
  }

  /** The turn's end in the transcript, with the main lane's text closed first. */
  private turnItem(turn: Turn, outcome: TurnItem['outcome'], result: Outcome): void {
    this.closeLane(this.main);
    if (!this.live()) return;
    this.events.upsert({
      id: `kd_${randomId()}`,
      ts: Date.now(),
      kind: 'turn',
      outcome,
      durationMs: Date.now() - turn.started,
      ...result.usage,
      ...(result.error === undefined ? {} : { error: result.error }),
    });
  }

  private end(turn: Turn, result: Outcome): void {
    if (turn.ended) return;
    turn.ended = true;
    clearTimeout(turn.grace);
    this.cancelAsks();
    const outcome = result.error !== undefined ? 'error' : turn.interrupted ? 'interrupted' : 'completed';
    // What it left open is closed with it: all but commands that keep running in the background.
    for (const open of this.tools.values())
      if (this.tools.get(open.item.id) === open && !isBackground(open.item))
        this.abandon(
          open,
          outcome === 'completed',
          outcome === 'interrupted' ? 'Stopped' : 'The turn failed',
        );
    this.turnItem(turn, outcome, result);
    if (this.live()) this.events.status('idle');
  }

  // ----------------------------------------------------------- the session

  private filesOf(attachments: AgentAttachment[] | undefined): HarnessAttachment[] | undefined {
    const files = (attachments ?? []).map((a) => {
      const file: HarnessAttachment = { mediaType: a.mediaType, data: a.data };
      if (a.name !== undefined) file.name = a.name;
      if (a.path !== undefined) file.path = a.path;
      return file;
    });
    return files.length > 0 ? files : undefined;
  }

  send(text: string, attachments?: AgentAttachment[]): Promise<void> {
    const session = this.session;
    if (session === undefined || this.disposed) return Promise.reject(new Error('it has stopped'));
    const files = this.filesOf(attachments);
    // In the middle of a turn: only after acceptsMessage said yes.
    if (this.busy() && this.run !== undefined) return this.steer(session, this.run, text, files);
    const run: Run = { turn: { started: Date.now(), ended: false, interrupted: false } };
    this.run = run;
    this.turn = run.turn;
    this.events.status('running');
    // The turn runs on its own: `send` only hands the message over. It ends the turn
    // that runs when it settles: a message steered in meanwhile started another.
    void Promise.resolve()
      .then(() => session.send(text, files))
      .then(
        (result: unknown) => this.end(run.turn, outcomeOf(result ?? {})),
        (err: unknown) => this.end(run.turn, { error: describe(err), usage: {} }),
      );
    return Promise.resolve();
  }

  /** A message in the middle of a turn: the turn that runs ends here, the rest is this message's. */
  private async steer(
    session: HarnessSession,
    run: Run,
    text: string,
    files: HarnessAttachment[] | undefined,
  ): Promise<void> {
    if (typeof session.steer !== 'function') throw new Error(`${this.kit.name} is busy`);
    const prev = run.turn;
    prev.ended = true;
    this.turnItem(prev, 'completed', { usage: {} });
    run.turn = { started: Date.now(), ended: false, interrupted: false };
    this.turn = run.turn;
    this.events.status('running');
    await bounded(
      () => session.steer?.(text, files),
      (err) => {
        this.fault('steer')(err);
        this.emitter().error(`${this.kit.name} could not take the message: ${describe(err)}`);
      },
    );
  }

  acceptsMessage(): boolean {
    const turn = this.turn;
    return (
      turn !== undefined &&
      !turn.ended &&
      !turn.interrupted &&
      this.asks.size === 0 &&
      !this.disposed &&
      typeof this.session?.steer === 'function'
    );
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (turn === undefined || turn.ended) return;
    turn.interrupted = true;
    this.cancelAsks();
    const session = this.session;
    if (session !== undefined) await bounded(() => session.interrupt(), this.fault('interrupt'));
    this.grace(turn);
  }

  /** A harness whose send does not return when stopped: the turn ends anyway, a little later. */
  private grace(turn: Turn): void {
    clearTimeout(turn.grace);
    if (!turn.ended) turn.grace = setTimeout(() => this.end(turn, { usage: {} }), STOP_GRACE_MS);
  }

  async stopTask(itemId: string): Promise<void> {
    const open = this.tools.get(itemId);
    const stop = open?.stop;
    if (stop === undefined) throw new Error('it cannot be stopped on its own');
    try {
      await limited(stop);
    } catch (err) {
      this.fault('stop')(err);
      throw err;
    }
  }

  pids(): ProcessRoot[] {
    const session = this.session;
    if (session?.pids === undefined || this.disposed) return [];
    try {
      return listOf(session.pids()).flatMap((p): ProcessRoot[] => {
        const pid = intOf(isRecord(p) ? p['pid'] : p);
        if (pid === undefined || pid <= 0) return [];
        return [isRecord(p) && p['agent'] === true ? { pid, agent: true } : { pid }];
      });
    } catch (err) {
      if (!this.pidsFailed) this.fault('pids')(err);
      this.pidsFailed = true;
      return [];
    }
  }

  resolvePermission(itemId: string, decision: PermissionDecision): void {
    const ask = this.asks.get(itemId);
    if (ask?.kind !== 'permission') return;
    this.asks.delete(itemId);
    const allow = decision !== 'deny';
    this.events.upsert({ ...ask.item, ts: Date.now(), status: allow ? 'allowed' : 'denied' });
    ask.resolve(allow ? 'allow' : 'deny');
    this.afterAnswer();
  }

  answerQuestion(itemId: string, answers: Record<string, string>): void {
    const ask = this.asks.get(itemId);
    if (ask?.kind !== 'question') return;
    this.asks.delete(itemId);
    this.events.upsert({ ...ask.item, ts: Date.now(), status: 'answered', answers });
    ask.resolve({ ...answers });
    this.afterAnswer();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    const session = this.session;
    if (this.kit.modes.includes(mode)) {
      if (session?.setPermissionMode !== undefined)
        await bounded(() => session.setPermissionMode?.(mode), this.fault('setPermissionMode'));
      this.mode = mode;
    }
    this.events.meta({ permissionMode: this.mode });
  }

  async setModel(model: string): Promise<void> {
    const session = this.session;
    if (session?.setModel !== undefined)
      await bounded(() => session.setModel?.(model), this.fault('setModel'));
    this.events.meta({ model });
  }

  async setEffort(effort: string): Promise<void> {
    const session = this.session;
    if (session?.setEffort !== undefined)
      await bounded(() => session.setEffort?.(effort), this.fault('setEffort'));
    this.events.meta({ effort });
  }

  async setContextSize(size: number): Promise<void> {
    const session = this.session;
    if (session?.setContextSize !== undefined)
      await bounded(() => session.setContextSize?.(size), this.fault('setContextSize'));
    this.events.meta({ contextSize: size });
  }

  async setFast(on: boolean): Promise<void> {
    const session = this.session;
    if (session?.setFast !== undefined) await bounded(() => session.setFast?.(on), this.fault('setFast'));
    this.events.meta({ fast: on });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    // Nothing is left running in the transcript once the harness is gone.
    const turn = this.turn;
    if (turn !== undefined) {
      turn.ended = true;
      clearTimeout(turn.grace);
    }
    this.cancelAsks();
    for (const open of this.tools.values())
      if (this.tools.get(open.item.id) === open) this.abandon(open, false, 'Stopped');
    this.closeLane(this.main);
    this.disposed = true;
    const session = this.session;
    if (session !== undefined) await bounded(() => session.dispose(), this.fault('dispose'));
  }
}

/** Checks a harness definition and makes it an adapter. Throws with what is wrong. */
export function kitAdapter(def: Harness, mod: ModRegistrar): AgentAdapter {
  const raw: unknown = def;
  if (!isRecord(raw)) throw new Error('harness(): give it an object');
  const id = strOf(raw['id']) ?? '';
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))
    throw new Error('harness(): "id" must be lowercase letters, digits, ".", "_" or "-"');
  const name = strOf(raw['name'])?.trim() ?? '';
  if (name === '') throw new Error('harness(): "name" is missing');
  if (typeof raw['start'] !== 'function') throw new Error('harness(): "start" must be a function');
  const models = modelsOf(raw['models']);
  const modes = [...new Set(listOf(raw['permissionModes']).flatMap((m) => modeOf(m) ?? []))];
  const kit: Kit = {
    def,
    id,
    name,
    models,
    modes: modes.length > 0 ? modes : ['default'],
    efforts: effortsOf(raw['efforts']),
    canFork: raw['fork'] === true,
  };
  const shortName = strOf(raw['shortName']);
  const monogram = strOf(raw['monogram']);
  const hasDetect = typeof raw['detect'] === 'function';
  const hasHistory = typeof raw['history'] === 'function';
  return {
    kind: id,
    name: name.slice(0, 60),
    ...(shortName === undefined ? {} : { shortName: shortName.slice(0, 30) }),
    ...(monogram !== undefined && /^\S{1,2}$/u.test(monogram) ? { monogram } : {}),
    ...(kit.canFork ? { canFork: true } : {}),
    source: 'mod',
    async detect() {
      const known = {
        permissionModes: kit.modes,
        ...(models.length > 0 ? { models: models.map((m) => m.id), modelOptions: models } : {}),
      };
      if (!hasDetect || def.detect === undefined) return { available: true, ...known };
      try {
        const s: unknown = await def.detect();
        if (!isRecord(s)) return { available: true, ...known };
        return {
          available: s['available'] !== false,
          ...(typeof s['version'] === 'string' ? { version: s['version'] } : {}),
          ...(typeof s['setupHint'] === 'string' ? { setupHint: s['setupHint'] } : {}),
          ...known,
        };
      } catch (err) {
        mod.fault(`${name}: detect`, err);
        return { available: false, setupHint: `${mod.name} failed to check it: ${describe(err)}` };
      }
    },
    async start(opts, events) {
      const session = new KitSession(kit, opts, events, mod);
      try {
        await session.start();
      } catch (err) {
        await session.dispose();
        mod.fault(`${name}: start`, err);
        throw err;
      }
      return session;
    },
    async listResumable(limit = 50): Promise<ResumableSession[]> {
      if (!hasHistory || def.history === undefined) return [];
      const history = def.history.bind(def);
      const list = await bounded(
        () => history(limit),
        (err) => mod.fault(`${name}: history`, err),
      );
      return listOf(list)
        .map(rec)
        .flatMap((c): ResumableSession[] => {
          const resumeId = strOf(c['resumeId']);
          const cwd = strOf(c['cwd']);
          if (resumeId === undefined || resumeId === '' || cwd === undefined) return [];
          const count = intOf(c['messageCount']);
          return [
            {
              agent: id,
              agentName: name,
              resumeId,
              cwd,
              title: textOf(c['title']).trim() || 'Untitled',
              updatedAt: countOf(c['updatedAt']) ?? 0,
              ...(count === undefined ? {} : { messageCount: count }),
            },
          ];
        })
        .slice(0, limit);
    },
  };
}
