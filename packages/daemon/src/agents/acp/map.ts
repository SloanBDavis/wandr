/**
 * ACP (Agent Client Protocol v1) payloads -> wandr ChatItems.
 *
 * Shapes follow schema/v1/schema.json of @agentclientprotocol/sdk 2.8.0 and
 * the spec repo at v1.20.0 (agentclientprotocol/agent-client-protocol).
 * Everything here is defensive: an agent's JSON is untrusted, fields may be
 * missing, and unknown variants must never throw.
 */
import type { PermissionMode, ToolDetail, ToolItem, ToolStatus } from '@wandr/protocol';
import {
  arr,
  displayPath,
  isRec,
  num,
  oneLine,
  rec,
  str,
  truncateOutput,
  type Rec,
} from '../shared/common.ts';
import { unifiedDiff } from '../shared/diff.ts';
import { isTaskCall, taskView, todoCall, todoTitle, xaiToolName, xaiToolView, type Todo } from './grok.ts';

/** Accumulated state of one ACP tool call (`tool_call` + every `tool_call_update`). */
export interface AcpToolState {
  toolCallId: string;
  title: string;
  kind: string;
  status: string;
  name?: string;
  content: Rec[];
  locations: Rec[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Live output of client terminals embedded in `content`, by terminal id. */
  terminalOutput?: Map<string, { output: string; exitCode?: number | null }>;
  /** Unified Grok Build's call (acp/grok.ts): its name and tools are read its way. */
  xai?: boolean;
  /** The call's `_meta`, merged: wandr's conventions (see callMeta) and unified Grok Build's own. */
  meta?: Rec;
  /** The whole todo list after this call, when it updated only some (unified Grok Build). */
  todos?: Todo[];
}

/**
 * Merge a `tool_call` or `tool_call_update` into the stored state (null/absent fields keep the old value).
 * `xai`: unified Grok Build's, whose name is not in `name` (acp/grok.ts).
 */
export function mergeToolCall(prev: AcpToolState | undefined, u: Rec, xai = false): AcpToolState {
  const id = str(u.toolCallId) ?? prev?.toolCallId ?? '';
  const next: AcpToolState = prev
    ? { ...prev }
    : {
        toolCallId: id,
        title: '',
        kind: 'other',
        status: 'pending',
        content: [],
        locations: [],
        ...(xai ? { xai: true } : {}),
      };
  const title = str(u.title);
  if (title !== undefined) next.title = title;
  const kind = str(u.kind);
  if (kind !== undefined) next.kind = kind;
  const status = str(u.status);
  if (status !== undefined) next.status = status;
  const name = xai ? xaiToolName(u) : str(u.name);
  if (name !== undefined) next.name = name;
  const meta = u['_meta'];
  if (isRec(meta)) next.meta = { ...next.meta, ...meta };
  if (Array.isArray(u.content)) next.content = u.content.filter(isRec);
  if (Array.isArray(u.locations)) next.locations = u.locations.filter(isRec);
  if (u.rawInput !== undefined && u.rawInput !== null) next.rawInput = u.rawInput;
  if (u.rawOutput !== undefined && u.rawOutput !== null) next.rawOutput = u.rawOutput;
  return next;
}

/**
 * What a call's (or an update's) `_meta` says by wandr's ACP conventions (docs/mods.md),
 * at the top of `_meta` or under `_meta.wandr`: the call it belongs to (a sub-agent's
 * Task), that it starts a sub-agent, that it goes on in the background, that it can be
 * stopped alone.
 */
export function callMeta(meta: unknown): {
  parent?: string;
  subagent?: boolean;
  background?: boolean;
  stoppable?: boolean;
} {
  const m = rec(meta);
  const w = rec(m['wandr']);
  const parent = str(w.parentToolCallId) ?? str(m.parentToolCallId);
  const flag = (k: string): boolean | undefined => {
    const own = w[k];
    if (typeof own === 'boolean') return own;
    const top = m[k];
    return typeof top === 'boolean' ? top : undefined;
  };
  const background = flag('background');
  const stoppable = flag('stoppable');
  return {
    ...(parent ? { parent } : {}),
    ...(w.role === 'subagent' || m.role === 'subagent' ? { subagent: true } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(stoppable !== undefined ? { stoppable } : {}),
  };
}

/** Plain text of one ContentBlock (text, resource links and embedded text resources). */
export function blockText(block: unknown): string {
  const b = rec(block);
  switch (str(b.type) ?? '') {
    case 'text':
      return str(b.text) ?? '';
    case 'resource_link': {
      const uri = str(b.uri) ?? '';
      const label = str(b.title) ?? str(b.name) ?? uri;
      return uri ? `[${label}](${uri})` : label;
    }
    case 'resource': {
      const r = rec(b.resource);
      return str(r.text) ?? (str(r.uri) ? `[${str(r.uri)}](${str(r.uri)})` : '');
    }
    case 'image':
      return '[image]';
    case 'audio':
      return '[audio]';
    default:
      return '';
  }
}

function firstStr(o: Rec, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

/** The command in a tool's raw input, as the agent wrote it (string or argv array). */
function rawCommand(input: Rec): unknown {
  return input.command ?? input.cmd ?? input.commandLine ?? input.CommandLine; // CommandLine: Antigravity
}

/**
 * An `execute` call that is a shell command: its input names one, it runs in a client
 * terminal, or it has no input to show (the title is all there is). Another (a sandboxed
 * code runner, say) keeps its input inspectable instead of becoming a one-line command.
 */
function isShellCall(t: AcpToolState): boolean {
  const c = rawCommand(rec(t.rawInput));
  if (typeof c === 'string' || Array.isArray(c)) return true;
  if (t.content.some((x) => x.type === 'terminal')) return true;
  return !isRec(t.rawInput) || Object.keys(t.rawInput).length === 0;
}

/** Shell command from a tool's raw input (string, argv array, or the title). */
function commandOf(t: AcpToolState): string {
  const input = rec(t.rawInput);
  const c = rawCommand(input);
  let cmd: string | undefined;
  if (typeof c === 'string') cmd = c;
  else if (Array.isArray(c)) cmd = c.map(String).join(' ');
  if (cmd !== undefined) {
    const args = arr(input.args).filter((a): a is string => typeof a === 'string');
    if (args.length > 0 && typeof c === 'string') cmd = `${cmd} ${args.join(' ')}`;
    // `bash -lc '...'` wrappers: show the inner command.
    const m = /^(?:\/\S+\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(cmd.trim());
    return m?.[2] ?? cmd;
  }
  return t.title.replace(/^`|`$/g, '');
}

function pathOf(t: AcpToolState): string | undefined {
  const loc = str(t.locations[0]?.path);
  if (loc) return loc;
  const input = rec(t.rawInput);
  const p = firstStr(input, ['path', 'file_path', 'filePath', 'absolute_path', 'file', 'filename', 'target']);
  if (p) return p;
  const diff = t.content.find((c) => c.type === 'diff');
  return str(diff?.path);
}

/** Diff detail over every `diff` content entry (multi-file edits are concatenated). */
export function diffDetail(
  content: Rec[],
  cwd: string,
): { detail: ToolDetail; path: string; isNew: boolean } | undefined {
  const diffs = content.filter((c) => c.type === 'diff' && typeof c.path === 'string');
  if (diffs.length === 0) return undefined;
  let patch = '';
  let added = 0;
  let removed = 0;
  let isNew = true;
  for (const d of diffs) {
    const shown = displayPath(str(d.path) ?? '', cwd);
    const oldText = str(d.oldText);
    if (oldText !== undefined) isNew = false;
    const u = unifiedDiff(oldText ?? '', str(d.newText) ?? '', shown, { isNew: oldText === undefined });
    patch += u.patch;
    added += u.added;
    removed += u.removed;
  }
  const path = displayPath(str(diffs[0]?.path) ?? '', cwd);
  return { detail: { type: 'diff', path, patch, added, removed }, path, isNew };
}

/**
 * A command's result wrapped in a header (Antigravity's run_command):
 *
 *   Created At: 2026-11-27T23:19:56-06:00
 *   Completed At: 2026-11-27T23:19:56-06:00
 *   Command exited with code 0.
 *
 *   Command output:
 *   <what the command printed>
 *
 * A command that went on in the background reports without the two dates. The printed
 * text alone, with plain line ends, and the exit code the header names.
 */
const REPORT =
  /^(?:Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?(?:Command exited with code (-?\d+)\.\n)?\s*(?:Command output:\n)?|Command exited with code (-?\d+)\.\n\s*Command output:\n)/;

export function commandReport(text: string): { output: string; exitCode?: number } {
  // Plain line ends whether or not a header came with it (Windows-style ones show as stray `\r`).
  const plain = text.replaceAll('\r\n', '\n');
  const m = REPORT.exec(plain);
  if (m === null) return { output: plain };
  const output = plain.slice(m[0].length);
  const code = m[1] ?? m[2];
  return code === undefined ? { output } : { output, exitCode: Number(code) };
}

/** Text a tool produced, without a command report's header. */
export function outputOf(t: AcpToolState): string {
  return commandReport(rawOutputText(t)).output;
}

/** Text a tool produced: content blocks, terminal output, else rawOutput. */
function rawOutputText(t: AcpToolState): string {
  const parts: string[] = [];
  for (const c of t.content) {
    if (c.type === 'content') {
      const text = blockText(c.content);
      if (text) parts.push(text);
    } else if (c.type === 'terminal') {
      const term = t.terminalOutput?.get(str(c.terminalId) ?? '');
      if (term?.output) parts.push(term.output);
    }
  }
  if (parts.length > 0) return parts.join('\n');
  const raw = t.rawOutput;
  if (typeof raw === 'string') return raw;
  if (isRec(raw)) {
    const s = firstStr(raw, ['output', 'stdout', 'content', 'result', 'text', 'formatted_output']);
    if (s !== undefined) {
      const stderr = str(raw.stderr);
      return stderr ? `${s}\n${stderr}` : s;
    }
    const stderr = str(raw.stderr);
    if (stderr) return stderr;
  }
  return '';
}

function exitCodeOf(t: AcpToolState): number | undefined {
  for (const term of t.terminalOutput?.values() ?? []) {
    if (typeof term.exitCode === 'number') return term.exitCode;
  }
  const raw = rec(t.rawOutput);
  return num(raw.exitCode) ?? num(raw.exit_code) ?? num(raw.code) ?? commandReport(rawOutputText(t)).exitCode;
}

/** Longest document text kept in a tool item. */
export const DOCUMENT_LIMIT = 200_000;

/** "implementation_plan.md" -> "Implementation plan". */
function documentName(path: string): string {
  const base = (path.split('/').pop() ?? path).replace(/\.(?:md|markdown)$/i, '').replaceAll(/[_-]+/g, ' ');
  const t = base.trim();
  return t === '' ? 'Document' : t.charAt(0).toUpperCase() + t.slice(1);
}

/** The document's first `# heading`, else a name from the file name. */
export function documentTitle(path: string, text: string | undefined): string {
  const h = text === undefined ? undefined : /^#{1,2}\s+(.+?)\s*#*\s*$/m.exec(text)?.[1];
  return oneLine(h?.replaceAll(/[`*_]/g, '') ?? documentName(path), 100);
}

/**
 * An edit that writes a document for the user (Antigravity's artifacts: its file tools
 * carry `ArtifactMetadata`, with a summary and whether the agent waits for a review).
 * Markdown files only; the full text when the call carries it.
 */
export function documentDetail(t: AcpToolState): Extract<ToolDetail, { type: 'document' }> | undefined {
  const input = rec(t.rawInput);
  const meta = input.ArtifactMetadata ?? input.artifactMetadata;
  if (!isRec(meta)) return undefined;
  const path = firstStr(input, ['Path', 'TargetFile', 'path', 'file_path']) ?? pathOf(t);
  if (path === undefined || !/\.(?:md|markdown)$/i.test(path)) return undefined;
  const full = firstStr(input, ['Content', 'content']);
  const summary = str(meta.Summary) ?? str(meta.summary);
  const feedback = meta.RequestFeedback === true || meta.requestFeedback === true;
  return {
    type: 'document',
    path,
    title: documentTitle(path, full),
    ...(summary ? { summary: oneLine(summary, 240) } : {}),
    ...(full === undefined
      ? {}
      : full.length > DOCUMENT_LIMIT
        ? { text: full.slice(0, DOCUMENT_LIMIT), textTruncated: true }
        : { text: full }),
    ...(feedback ? { requestFeedback: true } : {}),
  };
}

function toolStatus(s: string): ToolStatus {
  switch (s) {
    case 'completed':
      return 'done';
    case 'failed':
      return 'error';
    default:
      return 'running'; // pending, in_progress, unknown
  }
}

/** Name, title and detail for a tool call, normalized across agents by ACP's `kind`. */
/**
 * A call that starts a sub-agent: one that says so (`_meta.wandr.role: "subagent"`, or ACP
 * kind `subagent`), a tool named for one (Antigravity's `invoke_subagent`), or a `Task`,
 * `Agent` or `spawn…` tool with a brief (`task` or `prompt`) in its input.
 */
function startsSubagent(t: AcpToolState): boolean {
  if (callMeta(t.meta).subagent === true || t.kind === 'subagent') return true;
  const name = t.name ?? '';
  // Not the tools that list, stop or define them (agy's manage_subagents, define_subagent).
  if (/^(manage|define|list|kill|stop)_/i.test(name)) return false;
  if (/subagent/i.test(name)) return true;
  const input = rec(t.rawInput);
  const brief = typeof input.task === 'string' || typeof input.prompt === 'string';
  return brief && (/^(task|agent)$/i.test(name) || /^spawn/i.test(name));
}

/**
 * A sub-agent the agent started (see startsSubagent; Antigravity's `invoke_subagent` has its
 * brief in `Prompt`, a `Role` and a `TypeName`): a Task, named by its role or description.
 */
export function subagentView(t: AcpToolState): { title: string; prompt?: string } | undefined {
  if (!startsSubagent(t)) return undefined;
  const input = rec(t.rawInput);
  const prompt = firstStr(input, ['Prompt', 'prompt', 'Task', 'task']);
  const role = firstStr(input, ['Role', 'role', 'description']);
  const type = firstStr(input, ['TypeName', 'subagent_type', 'type']);
  const name =
    role ??
    (prompt === undefined ? undefined : oneLine(prompt, 60)) ??
    (/subagent/i.test(t.name ?? '') || t.title === '' ? 'Sub-agent' : oneLine(t.title, 60));
  return {
    title:
      // "general" and "self" (agy's copy of itself) say nothing about the job.
      type && !['general', 'self'].includes(type) && !name.toLowerCase().includes(type.toLowerCase())
        ? `${name} (${type})`
        : name,
    ...(prompt === undefined ? {} : { prompt }),
  };
}

export function toolView(t: AcpToolState, cwd: string): { name: string; title: string; detail?: ToolDetail } {
  const input = rec(t.rawInput);
  const title = t.title || t.name || 'Tool';
  if (t.xai) {
    const own = xaiView(t, cwd);
    if (own) return own;
  }
  const sub = subagentView(t);
  if (sub) return { name: 'Task', title: sub.title };
  const manage = manageSubagents(t);
  if (manage) return { name: 'Sub-agents', title: manage.title };
  switch (t.kind) {
    case 'execute': {
      if (!isShellCall(t)) return { name: t.name || 'Tool', title: oneLine(title, 80) };
      const command = commandOf(t);
      const cmdCwd = str(input.cwd) ?? str(input.workdir) ?? str(input.dir_path);
      const exitCode = exitCodeOf(t);
      return {
        name: 'Bash',
        title: oneLine(command || title, 80),
        detail: {
          type: 'command',
          command,
          ...(cmdCwd ? { cwd: cmdCwd } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        },
      };
    }
    case 'edit':
    case 'delete':
    case 'move': {
      const doc = t.kind === 'edit' ? documentDetail(t) : undefined;
      if (doc) return { name: 'Document', title: doc.title, detail: doc };
      const d = diffDetail(t.content, cwd);
      if (d)
        return { name: d.isNew && t.kind === 'edit' ? 'Write' : 'Edit', title: d.path, detail: d.detail };
      const p = pathOf(t);
      const verb = t.kind === 'delete' ? 'Delete' : t.kind === 'move' ? 'Move' : 'Edit';
      if (p)
        return {
          name: verb,
          title: displayPath(p, cwd),
          detail: { type: 'file', path: displayPath(p, cwd) },
        };
      return { name: verb, title: oneLine(title, 80) };
    }
    case 'read': {
      const p = pathOf(t);
      if (p)
        return {
          name: 'Read',
          title: displayPath(p, cwd),
          detail: { type: 'file', path: displayPath(p, cwd) },
        };
      return { name: 'Read', title: oneLine(title, 80) };
    }
    case 'search': {
      const query = firstStr(input, ['pattern', 'query', 'regex', 'glob', 'search', 'q']) ?? title;
      const p = firstStr(input, ['path', 'dir_path', 'directory', 'cwd']);
      const isGlob =
        input.glob !== undefined ||
        (input.pattern !== undefined &&
          /[*?[]/.test(str(input.pattern) ?? '') &&
          input.query === undefined &&
          !/grep|search/i.test(t.name ?? ''));
      return {
        name: isGlob ? 'Glob' : 'Grep',
        title: oneLine(query, 80),
        detail: { type: 'search', query, ...(p ? { path: displayPath(p, cwd) } : {}) },
      };
    }
    case 'fetch': {
      const url =
        firstStr(input, ['url', 'uri', 'href']) ?? (/^https?:\/\/\S+$/.test(title) ? title : undefined);
      if (url)
        return {
          name: 'WebFetch',
          title: oneLine(url.replace(/^https?:\/\//, ''), 80),
          detail: { type: 'url', url },
        };
      const query = firstStr(input, ['query', 'q', 'prompt']) ?? title;
      return { name: 'WebSearch', title: `Search: ${oneLine(query, 60)}`, detail: { type: 'search', query } };
    }
    case 'think':
      return { name: 'Think', title: oneLine(title, 80) };
    case 'switch_mode':
      return { name: 'Mode', title: oneLine(title, 80) };
    default:
      return { name: t.name || 'Tool', title: oneLine(title, 80) };
  }
}

/** Unified Grok Build's sub-agents, todos and own tools (acp/grok.ts); undefined: the generic view. */
function xaiView(
  t: AcpToolState,
  cwd: string,
): { name: string; title: string; detail?: ToolDetail } | undefined {
  if (isTaskCall(t.name, t.rawInput)) return { name: 'Task', title: taskView(t.rawInput).title };
  const todos = t.todos ?? todoCall(t.name, t.rawInput)?.todos;
  if (todos !== undefined)
    return {
      name: 'Todo',
      title: todoTitle(todos),
      detail: { type: 'todos', todos: todos.map(({ text, status }) => ({ text, status })) },
    };
  return xaiToolView(t.name, t.rawInput, cwd);
}

/** A sub-agent call's brief. */
function taskPrompt(t: AcpToolState): string {
  return (t.xai ? taskView(t.rawInput).prompt : subagentView(t)?.prompt) ?? '';
}

/**
 * agy's manage_subagents: `Action` list, kill (with `ConversationIds`) or kill_all.
 * `stops`: the sub-agents it ends ('all', or their conversation ids).
 */
export function manageSubagents(t: AcpToolState): { title: string; stops?: 'all' | string[] } | undefined {
  if (t.name !== 'manage_subagents') return undefined;
  const input = rec(t.rawInput);
  const action = firstStr(input, ['Action', 'action']) ?? '';
  if (action === 'kill_all') return { title: 'Stop all sub-agents', stops: 'all' };
  if (action === 'kill') {
    const ids = arr(input.ConversationIds ?? input.conversationIds).filter(
      (v): v is string => typeof v === 'string',
    );
    return { title: ids.length === 1 ? 'Stop a sub-agent' : 'Stop sub-agents', stops: ids };
  }
  if (action === 'list') return { title: 'List sub-agents' };
  return { title: action ? `Sub-agents: ${action}` : 'Sub-agents' };
}

/** The ToolItem for a tool call's current state. `denied` keeps a status we set when the user declined. */
export function toolItem(
  t: AcpToolState,
  id: string,
  cwd: string,
  ts: number,
  opts: { denied?: boolean } = {},
): ToolItem {
  const view = toolView(t, cwd);
  let status = toolStatus(t.status);
  if (opts.denied && status !== 'done') status = 'denied';
  const raw = outputOf(t);
  const { output, truncated } = truncateOutput(raw);
  return {
    kind: 'tool',
    id,
    ts,
    name: view.name,
    title: view.title,
    status,
    // A document's input is its text again: the detail has it. A sub-agent's is its brief.
    ...(view.name === 'Task'
      ? { input: { prompt: taskPrompt(t) } }
      : t.rawInput !== undefined && view.detail?.type !== 'document'
        ? { input: t.rawInput }
        : {}),
    ...(view.detail ? { detail: view.detail } : {}),
    ...(output ? { output } : {}),
    ...(truncated ? { outputTruncated: true } : {}),
  };
}

/** ACP plan entries -> Todo detail. */
export function planTodos(
  entries: unknown,
): Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> {
  return arr(entries)
    .map(rec)
    .map((e) => {
      const s = str(e.status);
      const status: 'pending' | 'in_progress' | 'completed' =
        s === 'completed' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending';
      return { text: str(e.content) ?? '', status };
    });
}

/**
 * A readable message from a JSON-RPC error. Agents often wrap provider errors
 * as JSON inside `message` (Gemini CLI: `{"error":{"message":"{\n \"error\": ...`).
 */
export function rpcErrorText(err: unknown): string {
  let msg = str(rec(err).message) ?? (err instanceof Error ? err.message : String(err));
  // Gemini CLI: {code:-32603, message:"Internal error", data:{details:"Cannot enable …"}}
  const data = rec(err).data;
  const details = typeof data === 'string' ? data : (str(rec(data).details) ?? str(rec(data).message));
  if (details && details !== msg) msg = /^internal error$/i.test(msg.trim()) ? details : `${msg}: ${details}`;
  for (let i = 0; i < 4; i++) {
    const t = msg.trim();
    if (!t.startsWith('{')) break;
    try {
      const inner = rec(JSON.parse(t));
      const next = str(rec(inner.error).message) ?? str(inner.message);
      if (next === undefined) break;
      msg = next;
    } catch {
      break;
    }
  }
  return msg;
}

// ------------------------------------------------------------ modes, models

export interface AcpChoice {
  id: string;
  name: string;
  description?: string;
}

/** Values of a config option's `options` (flat or grouped). */
export function selectValues(options: unknown): AcpChoice[] {
  const out: AcpChoice[] = [];
  for (const o of arr(options).map(rec)) {
    if (Array.isArray(o.options)) {
      out.push(...selectValues(o.options));
      continue;
    }
    const id = str(o.value);
    if (id === undefined) continue;
    const description = str(o.description);
    out.push({ id, name: str(o.name) ?? id, ...(description ? { description } : {}) });
  }
  return out;
}

/**
 * Map an agent's own modes onto wandr's PermissionMode, only where the
 * meaning is clear from the id/name/description:
 *   bypassPermissions  yolo, bypass…, full access, auto-approves all, always approve
 *                      (Grok Build's always-approve), dangerous
 *   acceptEdits        accept edits, auto edit, auto-approves edit(s)
 *   plan               plan, read-only, architect
 *   default            id "default"/"normal"/"manual"/"ask before…", else the
 *                      agent's initial mode when it is none of the above
 *                      (e.g. OpenCode's "build")
 * Anything else (e.g. "ask", "debug", custom agents) is not mapped and so is
 * not offered on the phone; the agent keeps whatever mode it is in.
 */
export function mapModes(modes: AcpChoice[], initialId: string | undefined): Map<PermissionMode, string> {
  const out = new Map<PermissionMode, string>();
  const classify = (m: AcpChoice): PermissionMode | undefined => {
    const id = m.id.toLowerCase();
    const text = `${id} ${m.name.toLowerCase()} ${(m.description ?? '').toLowerCase()}`;
    if (
      /yolo|bypass|full[ -_]?access|danger|approves all|approve all|always[ -_]?approve|never ask|skip permissions/.test(
        text,
      )
    )
      return 'bypassPermissions';
    // Antigravity's "auto": edits and safe commands go ahead, irreversible ones ask.
    if (id === 'auto' || /safe commands|irreversible/.test(text)) return 'auto';
    if (/accept[ -_]?edits?|auto[ -_]?edit|approves edit|approve edit/.test(text)) return 'acceptEdits';
    if (/^plan|plan mode|read[ -_]?only|architect/.test(text)) return 'plan';
    if (/^(default|normal|manual)$/.test(id) || /ask before|prompts for approval/.test(text))
      return 'default';
    return undefined;
  };
  for (const m of modes) {
    const pm = classify(m);
    if (pm !== undefined && !out.has(pm)) out.set(pm, m.id);
  }
  if (!out.has('default') && initialId !== undefined && classify({ id: initialId, name: '' }) === undefined) {
    if (modes.some((m) => m.id === initialId)) out.set('default', initialId);
  }
  return out;
}

export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
];
