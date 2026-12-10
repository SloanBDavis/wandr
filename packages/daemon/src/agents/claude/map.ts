/**
 * Turns Claude Code messages (live stream-json frames or session-JSONL
 * entries, which share the same message shapes) into ChatItems.
 *
 * Item ids:
 *   text / thinking  `${apiMessageId}:${blockIndex}` (same live and on resume)
 *   tool             the tool_use id
 *   plan text        `plan:${toolUseId}`
 */
import type { ChatItem, ImageRef, TextItem, ThinkingItem, ToolItem, ToolStatus } from '@wandr/protocol';
import type { AgentEvents } from '../types.ts';
import { arr, isRec, num, rec, str, truncateOutput, type Rec } from '../shared/common.ts';
import { tailFile } from '../shared/tail.ts';
import {
  HIDDEN_TOOLS,
  bashExitCode,
  describeTool,
  fileDiff,
  refineFileDetail,
  toolResultText,
} from './tools.ts';

type Sink = Pick<AgentEvents, 'upsert' | 'delta'> & Partial<Pick<AgentEvents, 'image'>>;

/** Text inside `<local-command-stdout>` / `<local-command-stderr>` (what a local slash command printed). */
export function localCommandOutput(text: string): string | undefined {
  const parts = [
    ...text.matchAll(/<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/g),
  ]
    // oxlint-disable-next-line no-control-regex -- stripping ANSI colour codes from command output
    .map((m) => (m[1] ?? '').replaceAll(/\u001B\[[0-9;]*[A-Za-z]/g, '').trim())
    .filter((t) => t !== '');
  return parts.length ? parts.join('\n\n') : undefined;
}

interface StreamBlock {
  kind: 'text' | 'thinking' | 'tool_use' | 'other';
  itemId: string;
  text: string;
  shown: boolean;
  done: boolean;
  /** The Task call of the sub-agent writing it (absent: the main thread). */
  parentId: string | undefined;
}

const DENIAL_PREFIXES = [
  "The user doesn't want to proceed",
  'User denied',
  'Permission denied by user',
  'Error: User denied',
];

export class ClaudeMapper {
  readonly tools = new Map<string, ToolItem>();
  /** Raw (un-normalized) tool name per tool id. */
  readonly rawNames = new Map<string, string>();
  private readonly texts = new Map<string, TextItem | ThinkingItem>();
  private readonly blocks = new Map<string, StreamBlock>();
  private readonly blockCount = new Map<string, number>();
  /** The message being streamed, per thread: the main one ('') and each sub-agent's (its Task call). */
  private readonly currentMsg = new Map<string, string>();
  private turnTools = new Set<string>();
  /** Tool ids the user denied through us. */
  readonly denied = new Set<string>();
  /** Called after a tool item's detail was refined (so pending permissions can follow). */
  onToolRefined: ((toolId: string) => void) | undefined;
  /** Background commands still running, by the CLI's task id. */
  private readonly background = new Map<string, BackgroundTask>();
  /**
   * Sub-agents started in the background, by the CLI's task id: their tool id. The call
   * answers at once ("Async agent launched"), so the card is kept running until the CLI's
   * list of background tasks has neither the agent nor anything it started.
   */
  private readonly agents = new Map<string, string>();
  /** The CLI keeps a list of background tasks (`background_tasks_changed`); older ones do not. */
  private taskList = false;
  /**
   * The last thing each sub-agent said, by its Task call: a sub-agent in the background ends
   * without a result of its call, and this is its report.
   */
  private readonly reports = new Map<string, string>();

  constructor(
    private readonly sink: Sink,
    private readonly cwd: string,
    private readonly live: boolean,
  ) {}

  private upsert(input: ChatItem): void {
    let item = input;
    if (item.kind === 'tool') {
      // A background task the CLI can stop alone (stop_task), while it runs.
      const tool: ToolItem = { ...item };
      if (tool.status === 'running' && this.taskOf(tool.id) !== undefined) tool.stoppable = true;
      else delete tool.stoppable;
      item = tool;
      this.tools.set(tool.id, tool);
    } else if (item.kind === 'text' || item.kind === 'thinking') {
      this.texts.set(item.id, item);
      if (item.kind === 'text' && item.parentId !== undefined && !item.streaming && item.text.trim())
        this.reports.set(item.parentId, item.text);
    }
    this.sink.upsert(item);
  }

  beginTurn(): void {
    this.turnTools = new Set();
  }

  // ------------------------------------------------------------ streaming

  onStreamEvent(evValue: unknown, parentToolUseId: string | null): void {
    // A sub-agent's tokens stream too, into its own message (its items go inside its Task card).
    const thread = parentToolUseId ?? '';
    const parentId = parentToolUseId ?? undefined;
    const under = parentId !== undefined ? { parentId } : {};
    const ev = rec(evValue);
    switch (ev.type) {
      case 'message_start': {
        const id = str(rec(ev.message).id);
        if (id) this.currentMsg.set(thread, id);
        return;
      }
      case 'content_block_start': {
        const msg = this.currentMsg.get(thread);
        const index = num(ev.index);
        if (!msg || index === undefined) return;
        const cb = rec(ev.content_block);
        const itemId = `${msg}:${index}`;
        const type = str(cb.type);
        const block = { itemId, shown: false, done: false, parentId };
        if (type === 'text') {
          const text = str(cb.text) ?? '';
          this.blocks.set(itemId, { ...block, kind: 'text', text, shown: true });
          this.upsert({ kind: 'text', id: itemId, ts: Date.now(), text, streaming: true, ...under });
        } else if (type === 'thinking') {
          const text = str(cb.thinking) ?? '';
          const shown = text.length > 0;
          this.blocks.set(itemId, { ...block, kind: 'thinking', text, shown });
          if (shown)
            this.upsert({ kind: 'thinking', id: itemId, ts: Date.now(), text, streaming: true, ...under });
        } else if (type === 'tool_use' || type === 'server_tool_use') {
          const id = str(cb.id);
          const name = str(cb.name) ?? 'tool';
          this.blocks.set(itemId, { ...block, kind: 'tool_use', itemId: id ?? itemId, text: '' });
          if (id && !HIDDEN_TOOLS.has(name) && !this.tools.has(id)) {
            const view = describeTool(name === 'web_search' ? 'WebSearch' : name, {}, this.cwd);
            this.rawNames.set(id, name);
            this.turnTools.add(id);
            this.upsert({
              kind: 'tool',
              id,
              ts: Date.now(),
              name: view.name,
              title: view.name,
              status: 'running',
              ...under,
            });
          }
        } else {
          this.blocks.set(itemId, { ...block, kind: 'other', text: '' });
        }
        return;
      }
      case 'content_block_delta': {
        const msg = this.currentMsg.get(thread);
        const index = num(ev.index);
        if (!msg || index === undefined) return;
        const block = this.blocks.get(`${msg}:${index}`);
        if (!block || block.done) return;
        const d = rec(ev.delta);
        const piece =
          d.type === 'text_delta' ? str(d.text) : d.type === 'thinking_delta' ? str(d.thinking) : undefined;
        if (!piece) return;
        block.text += piece;
        if (block.kind === 'thinking' && !block.shown) {
          block.shown = true;
          this.upsert({
            kind: 'thinking',
            id: block.itemId,
            ts: Date.now(),
            text: block.text,
            streaming: true,
            ...under,
          });
        } else if (block.kind === 'text' || block.kind === 'thinking') {
          const item = this.texts.get(block.itemId);
          if (item) item.text = block.text;
          this.sink.delta(block.itemId, piece);
        }
        return;
      }
      case 'content_block_stop': {
        const msg = this.currentMsg.get(thread);
        const index = num(ev.index);
        if (!msg || index === undefined) return;
        const block = this.blocks.get(`${msg}:${index}`);
        if (block) this.finishBlock(block);
        return;
      }
      default:
        return;
    }
  }

  private finishBlock(block: StreamBlock): void {
    if (block.done) return;
    block.done = true;
    if ((block.kind === 'text' || block.kind === 'thinking') && block.shown) {
      const prev = this.texts.get(block.itemId);
      this.upsert({
        kind: block.kind,
        id: block.itemId,
        ts: prev?.ts ?? Date.now(),
        text: block.text,
        streaming: false,
        ...(block.parentId !== undefined ? { parentId: block.parentId } : {}),
      });
    }
  }

  /**
   * Close still-streaming blocks (turn ended, interrupted, crashed): those of the turn, or
   * `all`, with those of sub-agents still at work in the background.
   */
  closeStreams(all = false): void {
    for (const [key, block] of this.blocks) {
      if (!all && block.parentId !== undefined && this.inBackgroundAgent(block.parentId)) continue;
      this.finishBlock(block);
      this.blocks.delete(key);
    }
  }

  // ------------------------------------------------------- full messages

  onAssistant(entry: Rec): void {
    const message = rec(entry.message);
    const msgId = str(message.id) ?? str(entry.uuid) ?? `m${Date.now()}`;
    const parent = str(entry.parent_tool_use_id) ?? str(entry.parentToolUseID) ?? null;
    const ts = tsOf(entry);
    const content = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : [];
    for (const blockValue of content) {
      const n = this.blockCount.get(msgId) ?? 0;
      this.blockCount.set(msgId, n + 1);
      const block = rec(blockValue);
      const itemId = `${msgId}:${n}`;
      const streamed = this.blocks.get(itemId);
      switch (block.type) {
        case 'text': {
          // A sub-agent's prose arrives as whole messages and goes inside its Task card.
          const text = str(block.text) ?? '';
          if (streamed) streamed.done = true;
          if (!text && !streamed?.shown) break;
          this.upsert({
            kind: 'text',
            id: itemId,
            ts: this.texts.get(itemId)?.ts ?? ts,
            text,
            streaming: false,
            ...(parent ? { parentId: parent } : {}),
          });
          break;
        }
        case 'thinking': {
          const finalText = str(block.thinking) ?? '';
          const text = finalText || streamed?.text || '';
          if (streamed) streamed.done = true;
          if (!text) break;
          this.upsert({
            kind: 'thinking',
            id: itemId,
            ts: this.texts.get(itemId)?.ts ?? ts,
            text,
            streaming: false,
            ...(parent ? { parentId: parent } : {}),
          });
          break;
        }
        case 'tool_use':
        case 'server_tool_use':
          if (streamed) streamed.done = true;
          this.onToolUse(block, parent, ts);
          break;
        case 'web_search_tool_result': {
          const id = str(block.tool_use_id);
          const tool = id ? this.tools.get(id) : undefined;
          if (tool) {
            const results = arr(block.content).map((r) =>
              `${str(rec(r).title) ?? ''} ${str(rec(r).url) ?? ''}`.trim(),
            );
            this.upsert({ ...tool, status: 'done', output: results.join('\n') });
          }
          break;
        }
        default:
          break; // redacted_thinking and future block types
      }
    }
  }

  private onToolUse(block: Rec, parent: string | null, ts: number): void {
    const id = str(block.id);
    const raw = str(block.name) ?? 'tool';
    if (!id) return;
    const rawName = raw === 'web_search' ? 'WebSearch' : raw === 'web_fetch' ? 'WebFetch' : raw;
    const input = block.input;
    if (rawName === 'ExitPlanMode') {
      const plan = str(rec(input).plan);
      if (plan && !parent)
        this.upsert({ kind: 'text', id: `plan:${id}`, ts, text: `**Plan**\n\n${plan}`, streaming: false });
      return;
    }
    if (HIDDEN_TOOLS.has(rawName)) return;
    this.rawNames.set(id, rawName);
    this.turnTools.add(id);
    const view = describeTool(rawName, input, this.cwd);
    const prev = this.tools.get(id);
    const item: ToolItem = {
      kind: 'tool',
      id,
      ts: prev?.ts ?? ts,
      name: view.name,
      title: view.title,
      status: prev && prev.status !== 'running' ? prev.status : 'running',
      input,
      ...(view.detail ? { detail: view.detail } : {}),
      ...(parent ? { parentId: parent } : {}),
      ...(prev?.output !== undefined ? { output: prev.output, outputTruncated: prev.outputTruncated } : {}),
    };
    this.upsert(item);
    if (this.live) void this.refine(id, rawName, input);
  }

  /** Re-diff against the file on disk so the card shows real line numbers and context. */
  private async refine(id: string, rawName: string, input: unknown): Promise<void> {
    let detail;
    try {
      detail = await refineFileDetail(rawName, input, this.cwd);
    } catch {
      return;
    }
    const cur = this.tools.get(id);
    // Only while the tool has not run yet: afterwards the file already holds the new content.
    if (!detail || !cur || cur.status !== 'running') return;
    if (JSON.stringify(detail) === JSON.stringify(cur.detail)) return;
    this.upsert({ ...cur, detail });
    this.onToolRefined?.(id);
  }

  /**
   * A user-role message: tool results (live and history). `toolUseResult` is
   * the structured result (live: `tool_use_result`, JSONL: `toolUseResult`).
   */
  onToolResults(entry: Rec): void {
    const message = rec(entry.message);
    const structured = entry.tool_use_result ?? entry.toolUseResult;
    const metas = arr(entry.tool_result_meta);
    for (const blockValue of arr(message.content)) {
      const block = rec(blockValue);
      if (block.type !== 'tool_result') continue;
      const id = str(block.tool_use_id);
      if (!id) continue;
      const tool = this.tools.get(id);
      if (!tool) continue;
      const rawName = this.rawNames.get(id) ?? tool.name;
      const text = toolResultText(block.content);
      const isError = block.is_error === true;
      const meta = rec(metas.find((m) => rec(m).id === id));
      // live: tool_result_meta[].permission_decision; JSONL: permissionDecision / toolDenialKind
      const rejected =
        rec(meta.permission_decision).decision === 'reject' ||
        rec(entry.permissionDecision).decision === 'reject' ||
        typeof entry.toolDenialKind === 'string';
      let status: ToolStatus = 'done';
      if (isError) {
        status =
          rejected || this.denied.has(id) || DENIAL_PREFIXES.some((p) => text.startsWith(p))
            ? 'denied'
            : 'error';
      }
      let outputText = text;
      let detail = tool.detail;
      const s = rec(structured);
      // A command started in the background answers at once, saying where its output goes:
      // that says nothing of how it exits (its task notification does).
      const bg = !isError && rawName === 'Bash' ? backgroundTask(text) : undefined;
      if ((rawName === 'Bash' || rawName === 'PowerShell') && isRec(structured)) {
        const stdout = str(s.stdout) ?? '';
        const stderr = str(s.stderr) ?? '';
        if (!isError && (stdout || stderr))
          outputText = stderr ? `${stdout}${stdout ? '\n' : ''}${stderr}` : stdout;
      }
      if (detail?.type === 'command' && bg === undefined) {
        const exitCode = bashExitCode(text, isError);
        if (exitCode !== undefined) detail = { ...detail, exitCode };
      }
      if (
        ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(rawName) &&
        isRec(structured) &&
        'originalFile' in s
      ) {
        const orig = s.originalFile;
        const original = typeof orig === 'string' ? orig : s.type === 'create' ? null : undefined;
        const d = fileDiff(rawName, rec(tool.input), this.cwd, original);
        if (d) detail = d;
      }
      // A sub-agent started in the background: the card stays running (see `agents`). What
      // the call answers is the CLI's internal note, never shown: the report is what the
      // sub-agent says last.
      const agentId =
        !isError && (rawName === 'Task' || rawName === 'Agent') ? asyncAgentId(text) : undefined;
      if (agentId !== undefined) {
        if (!this.agents.has(agentId)) this.agents.set(agentId, id);
        this.upsert({ ...tool, status: 'running', output: undefined, outputTruncated: undefined });
        continue;
      }
      // A command started in the background: the card stays running and shows its output
      // file as it grows (live; a replay has only what the call answered).
      if (bg !== undefined) {
        if (detail?.type === 'command') {
          const { exitCode: _launch, ...rest } = detail;
          detail = { ...rest, background: true };
        }
        // Followed first: the card then knows its task (stoppable).
        if (this.live) this.followBackground(id, bg.taskId, bg.file);
        else this.background.set(bg.taskId, { toolId: id, stop: () => {} });
        this.upsert({
          ...tool,
          status: 'running',
          output: this.live ? '' : text,
          ...(detail ? { detail } : {}),
        });
        continue;
      }
      // Stopping a background command (TaskStop, KillShell) ends its card.
      if (!isError && (rawName === 'TaskStop' || rawName === 'KillShell')) {
        const input = rec(tool.input);
        const target = str(input.task_id) ?? str(input.shell_id) ?? str(input.bash_id);
        if (target) this.endBackground(target, 'stopped');
      }
      const { output, truncated } = truncateOutput(outputText);
      const images = this.resultImages(block.content);
      this.upsert({
        ...tool,
        status,
        ...(images.length ? { images } : {}),
        output,
        ...(truncated ? { outputTruncated: true } : { outputTruncated: undefined }),
        ...(detail ? { detail } : {}),
      });
    }
  }

  /** Images (base64 `image` blocks) in a tool result, stored through the sink. */
  private resultImages(content: unknown): ImageRef[] {
    if (!this.sink.image) return [];
    const refs: ImageRef[] = [];
    for (const b of arr(content).map(rec)) {
      const src = rec(b.source);
      if (b.type !== 'image' || src.type !== 'base64') continue;
      const data = str(src.data);
      const ref = data ? this.sink.image(data) : undefined;
      if (ref && !refs.some((r) => r.id === ref.id)) refs.push(ref);
    }
    return refs;
  }

  /** A user-role message carrying what a local slash command printed (`/cost`, `/context` in older CLIs). */
  onLocalCommandOutput(entry: Rec, ts = Date.now()): void {
    const content = rec(entry.message).content;
    const text =
      typeof content === 'string'
        ? content
        : arr(content)
            .map(rec)
            .filter((b) => b.type === 'text')
            .map((b) => str(b.text) ?? '')
            .join('\n');
    const out = localCommandOutput(text);
    if (out === undefined) return;
    const id = `cmd:${str(entry.uuid) ?? ts}`;
    this.upsert({ kind: 'text', id, ts, text: '```\n' + out + '\n```', streaming: false });
  }

  // ------------------------------------------------- background commands

  private followBackground(toolId: string, taskId: string, file: string): void {
    this.background.get(taskId)?.stop();
    let size = -1;
    let busy = false;
    const read = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const text = await tailFile(file, size);
        if (text !== undefined) {
          size = text.size;
          const tool = this.tools.get(toolId);
          if (tool !== undefined) {
            const { output, truncated } = truncateOutput(text.tail);
            this.upsert({
              ...tool,
              output,
              ...(truncated || text.cut ? { outputTruncated: true } : { outputTruncated: undefined }),
            });
          }
        }
      } catch {
        // Not written yet, or gone: the next read tries again.
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void read(), BACKGROUND_POLL_MS);
    // Never forever: a command nobody reports the end of is left as it is after this.
    const giveUp = setTimeout(() => clearInterval(timer), BACKGROUND_MAX_MS);
    this.background.set(taskId, {
      toolId,
      read,
      stop: () => {
        clearInterval(timer);
        clearTimeout(giveUp);
      },
    });
    void read();
  }

  /** The CLI's task id of a tool item that started a background command or sub-agent. */
  taskOf(toolId: string): string | undefined {
    for (const [taskId, id] of this.agents) if (id === toolId) return taskId;
    for (const [taskId, task] of this.background) if (task.toolId === toolId) return taskId;
    return undefined;
  }

  /**
   * A sub-agent started in the background (the CLI's `task_started`), or woken again: by
   * something it started ending, or by a SendMessage to it. Its card stays the call that
   * started it, so that card is the one that ends with it.
   */
  startAgent(taskId: string, toolId: string): void {
    if (!this.live || !this.tools.has(toolId)) return;
    if (!this.agents.has(taskId)) this.agents.set(taskId, toolId);
    this.agentRunning(taskId, true);
  }

  /**
   * The CLI's list of background tasks: a sub-agent is at work while it is listed, or
   * something it started is (its own commands and watches carry `parent_task_id`).
   */
  backgroundTasks(tasks: unknown[]): void {
    this.taskList = true;
    const active = new Set<string>();
    for (const t of tasks.filter(isRec)) {
      const id = str(t.task_id);
      const parent = str(t.parent_task_id);
      if (id) active.add(id);
      if (parent) active.add(parent);
    }
    for (const taskId of this.agents.keys()) this.agentRunning(taskId, active.has(taskId));
  }

  private agentRunning(taskId: string, running: boolean, failed = false): void {
    const toolId = this.agents.get(taskId);
    const tool = toolId === undefined ? undefined : this.tools.get(toolId);
    if (tool === undefined || toolId === undefined) return;
    if (running && tool.status !== 'running') this.upsert({ ...tool, status: 'running' });
    else if (!running && tool.status === 'running') {
      // Its report: the last thing it said (its call answered long ago, with an internal note).
      const report = this.reports.get(toolId);
      const { output, truncated } = truncateOutput(report ?? tool.output ?? '');
      this.upsert({
        ...tool,
        status: failed ? 'error' : 'done',
        ...(output ? { output, outputTruncated: truncated || undefined } : {}),
      });
    }
  }

  /**
   * A background command or sub-agent ended (the CLI's task notification) or was stopped.
   * `summary`: the notification's, which says how a command exited ("… (exit code 0)").
   */
  endBackground(taskId: string, how: string, summary?: string): void {
    if (this.agents.has(taskId)) {
      const failed = how === 'failed' || how === 'error';
      // A sub-agent says it is done when its turn ends, even with commands of its own still
      // running (it is woken when they end): the list of tasks knows better, when there is one.
      if (!this.taskList || failed || how === 'stopped' || how === 'killed')
        this.agentRunning(taskId, false, failed);
      return;
    }
    const task = this.background.get(taskId);
    if (task === undefined) return;
    task.stop();
    this.background.delete(taskId);
    const settle = (): void => {
      const tool = this.tools.get(task.toolId);
      if (tool === undefined || tool.status !== 'running') return;
      const failed = how === 'failed' || how === 'error';
      // The CLI ends the output file with "[exited with code N]" too.
      const exitCode = exitCodeIn(summary ?? '') ?? exitCodeIn(tool.output?.slice(-200) ?? '');
      this.upsert({
        ...tool,
        status: failed ? 'error' : 'done',
        ...(how === 'stopped' || how === 'killed'
          ? { output: `${tool.output ?? ''}${tool.output ? '\n' : ''}Stopped` }
          : {}),
        ...(tool.detail?.type === 'command' && exitCode !== undefined
          ? { detail: { ...tool.detail, exitCode } }
          : {}),
      });
    };
    if (task.read === undefined) settle();
    else void task.read().then(settle);
  }

  /**
   * `<task-notification>` text the CLI hands the model when a background command
   * ends (`<task-id>…</task-id>`, `<status>completed|failed|killed</status>`).
   */
  onTaskNotifications(text: string): void {
    for (const block of text.split('<task-notification>').slice(1)) {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim();
      const status = /<status>([^<]+)<\/status>/.exec(block)?.[1]?.trim();
      const summary = /<summary>([^<]*)<\/summary>/.exec(block)?.[1];
      if (id && status && status !== 'running' && status !== 'pending')
        this.endBackground(id, status, summary);
    }
  }

  /** The session is going away: stop watching files. The commands themselves are the CLI's. */
  dispose(): void {
    for (const t of this.background.values()) t.stop();
    this.background.clear();
    this.agents.clear();
  }

  /**
   * The CLI is gone, and nothing will say how what it ran in the background ends:
   * stop watching, and end those cards as failed.
   */
  abandonBackground(): void {
    for (const taskId of [...this.agents.keys(), ...this.background.keys()])
      this.endBackground(taskId, 'failed');
    this.agents.clear();
    this.closeStreams(true);
  }

  /**
   * The end of a replayed conversation: what ran in the background then, and was never said
   * to end in it, is over now (the CLI that ran it is gone). Sub-agents get their report.
   */
  endReplay(): void {
    for (const taskId of [...this.agents.keys(), ...this.background.keys()])
      this.endBackground(taskId, 'completed');
    this.agents.clear();
  }

  /** `parentId` is, or is inside, a sub-agent still running in the background. */
  private inBackgroundAgent(parentId: string | undefined): boolean {
    const running = new Set(this.agents.values());
    const seen = new Set<string>();
    let parent = parentId;
    while (parent !== undefined && !seen.has(parent)) {
      if (running.has(parent) && this.tools.get(parent)?.status === 'running') return true;
      seen.add(parent);
      parent = this.tools.get(parent)?.parentId;
    }
    return false;
  }

  /** End of turn: close streams; tools that never got a result failed unless the turn completed. */
  endTurn(outcome: 'completed' | 'interrupted' | 'error'): void {
    this.closeStreams();
    if (outcome === 'completed') return;
    for (const id of this.turnTools) {
      const tool = this.tools.get(id);
      if (tool?.status === 'running') {
        // A background command or sub-agent outlives the turn once it started: its card ends
        // when it does. One stopped before it started (at its approval) ends with the turn.
        if (this.taskOf(id) !== undefined) continue;
        // So do the calls of a sub-agent in the background (an interrupt spares it).
        if (this.inBackgroundAgent(tool.parentId)) continue;
        this.upsert({
          ...tool,
          status: 'error',
          output: tool.output ?? (outcome === 'interrupted' ? 'Interrupted' : 'Failed'),
        });
      }
    }
  }
}

interface BackgroundTask {
  toolId: string;
  /** Reads its output file into the card (absent in a replay: nothing to follow). */
  read?: () => Promise<void>;
  stop: () => void;
}

const BACKGROUND_POLL_MS = Number(process.env['WANDR_BACKGROUND_POLL_MS']) || 1000;
const BACKGROUND_MAX_MS = 12 * 60 * 60_000;

/**
 * What an Agent (Task) call with `run_in_background` answers: "Async agent launched
 * successfully. … agentId: <id> (…" (Claude Code 2.1.330). The id is the task id the
 * CLI's task events carry.
 */
export function asyncAgentId(text: string): string | undefined {
  if (!text.startsWith('Async agent launched')) return undefined;
  return /agentId: ([\w-]+)/.exec(text)?.[1];
}

/**
 * What a Bash call with `run_in_background` answers: "Command running in
 * background with ID: <id>. Output is being written to: <file>. …".
 */
export function backgroundTask(text: string): { taskId: string; file: string } | undefined {
  const m = /running in background with ID: ([\w-]+)\. Output is being written to: (\S+)/.exec(text);
  const taskId = m?.[1];
  const file = m?.[2]?.replace(/[.,;]+$/, '');
  return taskId && file ? { taskId, file } : undefined;
}

/** The exit code in "… (exit code 1)", "… failed with exit code 127" or "[exited with code 0]". */
function exitCodeIn(text: string): number | undefined {
  const all = [...text.matchAll(/\bexit(?:ed with)? code (\d+)/g)];
  const code = all.at(-1)?.[1];
  return code === undefined ? undefined : Number(code);
}

export function tsOf(entry: Rec): number {
  const t = str(entry.timestamp);
  if (t) {
    const ms = Date.parse(t);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}
