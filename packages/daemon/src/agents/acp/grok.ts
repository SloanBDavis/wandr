/**
 * Unified Grok Build 2.0.x (`grok agent stdio`, Cursor's agent host behind it): what it
 * sends on top of ACP v1, for the presets with `xai` (acp/config.ts). Other ACP agents
 * never go through here.
 *
 * What is known comes from a run of the real CLI (2.0.7) against wandr and its logs:
 * - A tool call carries no top-level `name`: the tool is in `_meta["x.ai/tool"].name`,
 *   `_meta["x.ai/modelToolName"]`, `rawInput._toolName` or `rawInput.variant` ("Grep").
 * - A sub-agent is started by a call whose `rawInput` is `{prompt, description,
 *   run_in_background, model, task_id}`; in the background it completes at once with
 *   "Subagent started in background.\nsubagent_id: <uuid>". The sub-agent then works in a
 *   session of its own, whose `session/update`s (and `x.ai/session_notification` /
 *   `x.ai/session/update`) come on the same stdio, with that session's id.
 * - Todos are an `updateTodos` call with `todos: [{id, content, status:
 *   "TODO_STATUS_PENDING" | "TODO_STATUS_IN_PROGRESS" | "TODO_STATUS_COMPLETED"}]`; a folder
 *   listing is `ListDir` with `target_directory`.
 * - It asks the user with `cursor/ask_question` (or `x.ai/ask_user_question` when the client
 *   says `_meta.askUserQuestion`), and has a plan approved with `cursor/create_plan` /
 *   `x.ai/exit_plan_mode`.
 * - Background shells are announced with `x.ai/task_backgrounded` and end with
 *   `x.ai/task_completed`.
 *
 * The exact payloads of the requests and notifications above were not captured, so they
 * are read loosely here: every field name that is plausible is accepted, and anything
 * unknown is ignored.
 */
import type { QuestionItem, ToolDetail } from '@wandr/protocol';
import { arr, displayPath, isRec, num, oneLine, rec, str, type Rec } from '../shared/common.ts';

/** The first string among `keys` of `o`. */
function pick(o: Rec, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

/** "update_todos", "updateTodos", "UpdateTodos" -> "updatetodos". */
function norm(name: string | undefined): string {
  return (name ?? '').replaceAll(/[^a-z0-9]/gi, '').toLowerCase();
}

/** A tool call's name: the ACP extension field, else where unified Grok puts it. */
export function xaiToolName(u: Rec): string | undefined {
  const meta = rec(u['_meta']);
  const input = rec(u.rawInput);
  const tool = meta['x.ai/tool'];
  return (
    pick(u, 'name', 'toolName') ??
    (typeof tool === 'string' ? tool : pick(rec(tool), 'name', 'toolName')) ??
    pick(meta, 'x.ai/modelToolName', 'x.ai/toolName') ??
    pick(input, '_toolName', 'toolName', 'variant')
  );
}

const TASK_NAMES = new Set(['task', 'agent', 'subagent', 'spawnsubagent', 'runsubagent', 'launchsubagent']);
const TODO_NAMES = new Set(['updatetodos', 'todowrite', 'writetodos', 'todos', 'updatetodo', 'todo']);
const LIST_NAMES = new Set(['listdir', 'listdirectory', 'ls', 'listfiles']);
const MESSAGE_NAMES = new Set(['sendsubagentmessage', 'messagesubagent', 'sendmessage']);

/** A call that starts a sub-agent: by its name, or by its input (`prompt` plus a task's fields). */
export function isTaskCall(name: string | undefined, input: unknown): boolean {
  const n = norm(name);
  if (MESSAGE_NAMES.has(n)) return false;
  if (TASK_NAMES.has(n)) return true;
  const i = rec(input);
  return (
    typeof i.prompt === 'string' &&
    (typeof i.description === 'string' || 'run_in_background' in i || typeof i.subagent_type === 'string')
  );
}

/** A sub-agent's card: its title (description, else its brief) and its brief. */
export function taskView(input: unknown): { title: string; prompt: string } {
  const i = rec(input);
  const prompt = pick(i, 'prompt', 'task', 'message') ?? '';
  const name = pick(i, 'description', 'title', 'name') ?? (prompt ? oneLine(prompt, 60) : 'Sub-agent');
  const type = pick(i, 'subagent_type', 'subagentType', 'agent_type', 'type');
  return {
    title:
      type && !['general', 'general-purpose', 'default'].includes(type) && !name.toLowerCase().includes(type)
        ? `${name} (${type})`
        : name,
    prompt,
  };
}

/** The id a message to a sub-agent names (`send_subagent_message`). */
export function messageTarget(name: string | undefined, input: unknown): string | undefined {
  if (!MESSAGE_NAMES.has(norm(name))) return undefined;
  return pick(rec(input), 'subagent_id', 'subagentId', 'task_id', 'taskId', 'agent_id', 'to');
}

type TodoStatus = 'pending' | 'in_progress' | 'completed';

export interface Todo {
  id: string;
  text: string;
  status: TodoStatus;
}

/** "TODO_STATUS_IN_PROGRESS", "in_progress", "inProgress", "done" -> wandr's status. */
function todoStatus(s: string | undefined): TodoStatus {
  const n = norm(s).replace(/^todostatus/, '');
  if (/^(completed?|done|finished)$/.test(n)) return 'completed';
  if (/^(inprogress|active|running|started)$/.test(n)) return 'in_progress';
  return 'pending';
}

/** The todos of an `updateTodos` call, and whether they update the list (`merge`) or replace it. */
export function todoCall(
  name: string | undefined,
  input: unknown,
): { todos: Todo[]; merge: boolean } | undefined {
  const i = rec(input);
  if (!TODO_NAMES.has(norm(name)) && !Array.isArray(i.todos)) return undefined;
  const todos = arr(i.todos)
    .map(rec)
    .map((t, n) => ({
      id: pick(t, 'id') ?? (typeof t.id === 'number' ? String(t.id) : `#${n}`),
      text: pick(t, 'content', 'text', 'title', 'description') ?? '',
      status: todoStatus(pick(t, 'status', 'state')),
    }));
  return { todos, merge: i.merge === true };
}

/** A Todo card's title: what is being done now, else how far the list is. */
export function todoTitle(todos: Todo[]): string {
  const active = todos.find((t) => t.status === 'in_progress');
  if (active) return oneLine(active.text, 60);
  return `${todos.filter((t) => t.status === 'completed').length}/${todos.length} done`;
}

/**
 * How unified Grok's own tools look as wandr's: a folder listing as Glob, Grep told apart
 * from Glob by `variant` (a pattern with `*` is not a glob then), a message to a sub-agent.
 * Undefined: the generic view by ACP `kind`.
 */
export function xaiToolView(
  name: string | undefined,
  input: unknown,
  cwd: string,
): { name: string; title: string; detail?: ToolDetail } | undefined {
  const n = norm(name);
  const i = rec(input);
  if (LIST_NAMES.has(n) || typeof i.target_directory === 'string') {
    const dir = pick(i, 'target_directory', 'path', 'directory') ?? '.';
    const shown = displayPath(dir, cwd);
    return { name: 'Glob', title: shown, detail: { type: 'search', query: '*', path: shown } };
  }
  const variant = norm(pick(i, 'variant'));
  if (n === 'grep' || variant === 'grep' || n === 'glob' || variant === 'glob' || n === 'globfilesearch') {
    const glob = n === 'glob' || variant === 'glob' || n === 'globfilesearch';
    const query = pick(i, 'pattern', 'query', 'regex', 'glob_pattern', 'glob') ?? '';
    const p = pick(i, 'path', 'target_directory', 'directory');
    return {
      name: glob ? 'Glob' : 'Grep',
      title: glob ? oneLine(query, 80) : `Search: ${oneLine(query, 60)}`,
      detail: { type: 'search', query, ...(p ? { path: displayPath(p, cwd) } : {}) },
    };
  }
  if (MESSAGE_NAMES.has(n)) {
    const text = pick(i, 'message', 'prompt', 'content', 'text') ?? '';
    return { name: 'Message', title: oneLine(text || 'Message to a sub-agent', 80) };
  }
  const code = codeRun(name, input);
  if (code !== undefined) {
    const first = code.code.split('\n').find((l) => l.trim() !== '') ?? 'Run code';
    return {
      name: 'Bash',
      title: oneLine(first, 80),
      detail: { type: 'command', command: code.code, ...(code.background ? { background: true } : {}) },
    };
  }
  return undefined;
}

const CODE_NAMES = new Set(['executecode', 'runcode', 'codeexecution', 'codeinterpreter']);

/** Its `Execute code` tool (`{code, background}`): the code it runs, and whether it is left running. */
function codeRun(
  name: string | undefined,
  input: unknown,
): { code: string; background: boolean } | undefined {
  const i = rec(input);
  const code = pick(i, 'code', 'source');
  if (!CODE_NAMES.has(norm(name)) || code === undefined) return undefined;
  return { code, background: i.background === true || i.run_in_background === true };
}

// ------------------------------------------------------------- sub-agents

const ID_KEYS = [
  'subagent_id',
  'subagentId',
  'task_id',
  'taskId',
  'child_session_id',
  'childSessionId',
  'session_id',
  'agent_id',
  'agentId',
];

/** Ids in a sub-agent call's result text: `subagent_id: <id>` and the like. */
function idsInText(text: string): string[] {
  const out: string[] = [];
  const re =
    /\b(?:subagent[_ ]?id|task[_ ]?id|child[_ ]?session[_ ]?id|session[_ ]?id|agent[_ ]?id)\b["']?\s*[:=]\s*["']?([\w.-]{4,})/gi;
  for (const m of text.matchAll(re)) if (m[1] !== undefined) out.push(m[1]);
  return out;
}

/** Every id a sub-agent call names for the sub-agent: in its result, its `_meta`, its input's `task_id`. */
export function subagentIds(t: {
  rawInput?: unknown;
  rawOutput?: unknown;
  meta?: Rec;
  text: string;
}): string[] {
  const ids = new Set<string>();
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v !== '') ids.add(v);
  };
  for (const src of [rec(t.rawOutput), t.meta ?? {}, rec(t.meta?.['x.ai/subagent'])])
    for (const k of [...ID_KEYS, 'x.ai/subagentId', 'x.ai/taskId', 'x.ai/childSessionId']) add(src[k]);
  for (const id of idsInText(t.text)) add(id);
  if (typeof t.rawOutput === 'string') for (const id of idsInText(t.rawOutput)) add(id);
  add(rec(t.rawInput).task_id);
  return [...ids];
}

/** The call left its sub-agent (or command) working in the background. */
export function startedInBackground(input: unknown, text: string): boolean {
  const i = rec(input);
  return (
    i.run_in_background === true ||
    i.background === true ||
    i.is_background === true ||
    /\b(?:started|running|runs|continues|launched) in (?:the )?background\b|\bbackgrounded\b/i.test(text)
  );
}

/** The parent a frame names for itself (a child session's `_meta`): the Task call, or the sub-agent. */
export function parentRef(...sources: unknown[]): string[] {
  const out: string[] = [];
  for (const s of sources) {
    const o = rec(s);
    const meta = rec(o['_meta']);
    for (const src of [o, meta, rec(meta['x.ai/subagent'])])
      for (const k of [
        'parentToolCallId',
        'parent_tool_call_id',
        'x.ai/parentToolCallId',
        'subagentId',
        'subagent_id',
        'x.ai/subagentId',
        'taskId',
        'task_id',
      ]) {
        const v = str(src[k]);
        if (v) out.push(v);
      }
  }
  return out;
}

// -------------------------------------------------------------- lifecycle

/** What a `x.ai/*` notification says, read loosely (its payload was not captured). */
export interface XaiEvent {
  /** subagent: a sub-agent started or ended; shell: a background command; other: anything else. */
  about: 'subagent' | 'shell' | 'other';
  phase: 'started' | 'backgrounded' | 'output' | 'ended' | 'other';
  /** How it ended, when it did. */
  outcome?: 'completed' | 'failed' | 'cancelled';
  /** Every id it names (task, sub-agent, tool call, session). */
  ids: string[];
  toolCallId?: string;
  output?: string;
  /** Replaces what was shown, rather than adding to it. */
  outputIsWhole?: boolean;
  exitCode?: number;
  command?: string;
  result?: string;
}

const EVENT_KEYS = ['type', 'event', 'kind', 'name', 'notification', 'sessionUpdate', 'status', 'state'];

/** The parts of a notification's params that may hold its fields. */
function bodies(p: Rec): Rec[] {
  const out = [p];
  for (const k of ['notification', 'event', 'data', 'payload', 'task', 'subagent', 'update', 'params'])
    if (isRec(p[k])) out.push(p[k]);
  return out;
}

export function xaiEvent(method: string, p: Rec): XaiEvent {
  const parts = bodies(p);
  const words = [
    method,
    ...parts.flatMap((b) => EVENT_KEYS.map((k) => (typeof b[k] === 'string' ? b[k] : ''))),
  ]
    .join(' ')
    .toLowerCase();
  const first = (...keys: string[]): string | undefined => {
    for (const b of parts) {
      const v = pick(b, ...keys);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const ids = new Set<string>();
  for (const b of parts)
    for (const k of [...ID_KEYS, 'id', 'toolCallId', 'tool_call_id', 'sessionId', 'shellId', 'shell_id'])
      if (typeof b[k] === 'string' && b[k] !== '') ids.add(b[k]);
  const about: XaiEvent['about'] = /subagent|sub_agent|agent_/.test(words)
    ? 'subagent'
    : /shell|command|bash|task|background|terminal/.test(words)
      ? 'shell'
      : 'other';
  const phase: XaiEvent['phase'] = /backgrounded/.test(words)
    ? 'backgrounded'
    : /complet|finish|ended|exit|done|fail|error|cancel|kill|stopp|terminat/.test(words)
      ? 'ended'
      : /output|progress|stdout|stderr|chunk|log/.test(words)
        ? 'output'
        : /start|spawn|launch|creat|running/.test(words)
          ? 'started'
          : 'other';
  let exitCode: number | undefined;
  for (const b of parts) exitCode ??= num(b.exitCode) ?? num(b.exit_code) ?? num(b.code);
  const failed =
    /fail|error/.test(words) ||
    (exitCode !== undefined && exitCode !== 0) ||
    parts.some((b) => b.success === false || b.ok === false);
  const outcome: XaiEvent['outcome'] =
    phase !== 'ended'
      ? undefined
      : /cancel|kill|stopp|terminat|abort/.test(words)
        ? 'cancelled'
        : failed
          ? 'failed'
          : 'completed';
  const chunk = first('chunk', 'delta', 'text', 'stdout', 'data');
  const whole = first('output', 'aggregatedOutput', 'aggregated_output');
  const toolCallId = first('toolCallId', 'tool_call_id', 'x.ai/toolCallId');
  const command = first('command', 'commandLine', 'cmd');
  const result = first('result', 'summary', 'message', 'finalMessage', 'final_message');
  return {
    about,
    phase,
    ...(outcome ? { outcome } : {}),
    ids: [...ids],
    ...(toolCallId ? { toolCallId } : {}),
    ...(whole !== undefined
      ? { output: whole, outputIsWhole: true }
      : chunk !== undefined
        ? { output: chunk }
        : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(command ? { command } : {}),
    ...(result ? { result } : {}),
  };
}

/** A notification that carries an ordinary session update (`{sessionId, update: {sessionUpdate}}`). */
export function wrappedUpdate(p: Rec): Rec | undefined {
  for (const b of bodies(p)) {
    const u = rec(b.update);
    if (typeof u.sessionUpdate === 'string')
      return { sessionId: str(b.sessionId) ?? str(p.sessionId), update: u };
  }
  return typeof p.sessionUpdate === 'string' ? { sessionId: str(p.sessionId), update: p } : undefined;
}

// -------------------------------------------------------------- questions

interface AskOption {
  id: string;
  label: string;
  description?: string;
}

export interface Ask {
  id: string;
  question: string;
  header?: string;
  multi: boolean;
  options: AskOption[];
}

/** The questions of `cursor/ask_question` (`{id, prompt, options: [{id, label}], allowMultiple}`) or `x.ai/ask_user_question` (Claude's `{question, header, options: [{label, description}], multiSelect}`). */
export function askQuestions(p: Rec): Ask[] {
  const list = Array.isArray(p.questions) ? arr(p.questions) : isRec(p.question) ? [p.question] : [p];
  const out: Ask[] = [];
  for (const [n, raw] of list.entries()) {
    const q = rec(raw);
    const question = pick(q, 'question', 'prompt', 'text', 'title', 'message');
    if (question === undefined) continue;
    const options = arr(q.options ?? q.choices).flatMap((o, k): AskOption[] => {
      if (typeof o === 'string') return [{ id: o, label: o }];
      const r = rec(o);
      const label = pick(r, 'label', 'title', 'text', 'value', 'name');
      if (label === undefined) return [];
      const description = pick(r, 'description', 'detail');
      return [
        {
          id: pick(r, 'id', 'value') ?? (typeof r.id === 'number' ? String(r.id) : String(k)),
          label,
          ...(description ? { description } : {}),
        },
      ];
    });
    const header = pick(q, 'header', 'title') ?? (n === 0 ? pick(p, 'title') : undefined);
    out.push({
      id: pick(q, 'id', 'questionId') ?? String(n),
      question,
      ...(header && header !== question ? { header } : {}),
      multi: [q.multiSelect, q.multi_select, q.allowMultiple, q.allow_multiple, q.multiple].includes(true),
      options,
    });
  }
  return out;
}

export function askItemQuestions(asks: Ask[]): QuestionItem['questions'] {
  return asks.map((a) => ({
    question: a.question,
    ...(a.header ? { header: oneLine(a.header, 80) } : {}),
    ...(a.multi ? { multiSelect: true } : {}),
    options: a.options.map((o) => ({
      label: o.label,
      ...(o.description ? { description: o.description } : {}),
    })),
  }));
}

/** The options picked for a question (the phone joins labels with ", "), and any free text. */
function picked(a: Ask, answer: string): { ids: string[]; labels: string[]; other?: string } {
  const raw = answer.trim();
  const exact = a.options.find((o) => o.label === raw);
  const parts = exact ? [raw] : raw.split(', ').filter((s) => s !== '');
  const found = parts.map((s) => a.options.find((o) => o.label === s));
  const opts = found.filter((o): o is AskOption => o !== undefined);
  const rest = parts.filter((_, i) => found[i] === undefined).join(', ');
  return { ids: opts.map((o) => o.id), labels: opts.map((o) => o.label), ...(rest ? { other: rest } : {}) };
}

/**
 * The answer to `cursor/ask_question`, shaped like ACP's permission outcome:
 * `{outcome: {outcome: 'answered', answers: [{questionId, selectedOptionIds, …}]}}`.
 * Not captured from the real CLI: a guess, with the labels and free text alongside.
 */
export function cursorAnswer(asks: Ask[], answers: Record<string, string>): Rec {
  return {
    outcome: {
      outcome: 'answered',
      answers: asks.map((a) => {
        const p = picked(a, answers[a.question] ?? '');
        return {
          questionId: a.id,
          selectedOptionIds: p.ids,
          selectedOptions: p.labels,
          ...(p.other ? { freeformText: p.other } : {}),
        };
      }),
    },
  };
}

/**
 * The answer to `_x.ai/ask_user_question`, as Grok Build takes it (seen against a live CLI):
 * `{outcome: 'accepted', answers: {<question text>: <label>}}`, a list of labels for a
 * multi-select question, and text typed instead of an option as the answer itself. Grok
 * refuses any other outcome word or value, and reads an answer it cannot take as declined.
 * Nothing answered at all: `{outcome: 'cancelled'}`.
 */
export function xaiAnswer(asks: Ask[], answers: Record<string, string>): Rec {
  const out: Record<string, string | string[]> = {};
  for (const a of asks) {
    const p = picked(a, answers[a.question] ?? '');
    const given = p.other === undefined ? p.labels : [...p.labels, p.other];
    if (given.length === 0) continue;
    out[a.question] = a.multi ? given : (given[0] ?? '');
  }
  return Object.keys(out).length === 0 ? { outcome: 'cancelled' } : { outcome: 'accepted', answers: out };
}

// ------------------------------------------------------------------ plans

/** A plan to approve: `cursor/create_plan` (`plan`, `name`, `overview`, `todos`) or `x.ai/exit_plan_mode` (`plan`). */
export function planText(p: Rec): string {
  const plan = pick(p, 'plan', 'content', 'markdown', 'text') ?? '';
  const name = pick(p, 'name', 'title');
  const overview = pick(p, 'overview', 'summary');
  const todos = arr(p.todos)
    .map(rec)
    .map((t) => pick(t, 'content', 'text', 'title'))
    .filter((t): t is string => t !== undefined);
  return [
    name && !plan.includes(name) ? `### ${name}` : '',
    overview && !plan.includes(overview) ? overview : '',
    plan,
    todos.length > 0 && !todos.every((t) => plan.includes(t))
      ? todos.map((t) => `- [ ] ${t}`).join('\n')
      : '',
  ]
    .filter((s) => s !== '')
    .join('\n\n');
}

/** The answer to a plan approval. Guessed: `cursor/create_plan` like ACP's outcome, `x.ai/exit_plan_mode` flat. */
export function planAnswer(
  method: string,
  decision: 'approved' | 'rejected' | 'cancelled',
  feedback: string | undefined,
): Rec {
  if (method.startsWith('cursor/'))
    return {
      outcome: {
        outcome: decision === 'approved' ? 'accepted' : decision,
        ...(feedback ? { reason: feedback } : {}),
      },
    };
  return {
    outcome: decision,
    approved: decision === 'approved',
    ...(feedback ? { feedback } : {}),
  };
}

/** `_meta` for session/new, load and resume: Grok's own permission modes. */
export function modeMeta(mode: string): Rec | undefined {
  if (mode === 'bypassPermissions') return { yoloMode: true };
  if (mode === 'auto') return { autoMode: true };
  return undefined;
}
