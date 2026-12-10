#!/usr/bin/env bun
// Scripted stand-in for the `claude` CLI in stream-json mode (see README.md).
// Speaks the same stdio protocol wandr's adapter (and the Agent SDK) use:
//   claude --output-format stream-json --verbose --input-format stream-json
//          --include-partial-messages --permission-prompt-tool stdio
//          [--model m] [--effort e] [--permission-mode m] [--session-id id | --resume id]
//          [--resume id --fork-session [--session-id new]]
// Framing and field names are copied from a capture of Claude Code 2.1.330.
// Dependency-free; runs under bun or node.
/* oxlint-disable no-await-in-loop -- a scripted agent streams and runs turns sequentially on purpose */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot } from './boot.mjs';

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
};
// `claude auth status` prints JSON like 2.1.330 does (FAKE_CLAUDE_LOGGED_OUT=1: logged out, exit 1).
if (argv[0] === 'auth' && argv[1] === 'status') {
  const loggedOut = process.env.FAKE_CLAUDE_LOGGED_OUT === '1';
  const auth = { loggedIn: !loggedOut, authMethod: loggedOut ? 'none' : 'oauth_token' };
  process.stdout.write(`${JSON.stringify(auth, null, 2)}\n`);
  process.exit(loggedOut ? 1 : 0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.330 (Claude Code)\n');
  process.exit(0);
}
// The part of `claude --help` the daemon reads (the permission modes this CLI accepts), as 2.1.330 prints it.
const PERMISSION_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'default', 'dontAsk', 'plan'];
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(
    [
      'Usage: claude [options] [command] [prompt]',
      '',
      'Options:',
      '  --permission-mode <mode>              Permission mode to use for the session',
      '                                        (choices: "acceptEdits", "auto",',
      '                                        "bypassPermissions", "manual",',
      '                                        "dontAsk", "plan")',
      '',
    ].join('\n'),
  );
  process.exit(0);
}
boot('fake-claude');
const MODEL_ALIASES = {
  sonnet: 'claude-sonnet-fake',
  opus: 'claude-opus-fake',
  haiku: 'claude-haiku-fake',
  default: 'claude-sonnet-fake',
};
const resolveModel = (m) => MODEL_ALIASES[m] ?? m ?? 'claude-sonnet-fake';
let model = resolveModel(arg('--model'));
let mode = arg('--permission-mode') ?? 'default';
// Thinking level: `--effort`, `apply_flag_settings {effortLevel}`; "high" stands for the user's settings.
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
let effort = arg('--effort') ?? 'high';
const resumeId = arg('--resume');
// `--fork-session`: a new session that starts as a copy of the resumed one (written with its first message).
const forking = resumeId !== undefined && argv.includes('--fork-session');
const sessionId = (forking ? undefined : resumeId) ?? arg('--session-id') ?? randomUUID();
const cwd = process.cwd();
const speed = Number(process.env.FAKE_SPEED ?? 1); // >1 = faster
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));

// ------------------------------------------------------------ transcript
const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const projectDir = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);
const sourceFile = path.join(projectDir, `${resumeId ?? sessionId}.jsonl`);
let lastUuid = null;
let transcript = [];
if (resumeId) {
  try {
    transcript = fs
      .readFileSync(sourceFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    for (const e of transcript) if (e.uuid) lastUuid = e.uuid;
  } catch {
    out({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 0,
      stop_reason: null,
      total_cost_usd: 0,
      usage: usage(0, 0),
      modelUsage: {},
      permission_denials: [],
      errors: [`No conversation found with session ID: ${resumeId}`],
      uuid: randomUUID(),
      session_id: sessionId,
    });
    process.exit(1);
  }
}
/** What the user said in this conversation, oldest first (for `what came before`). */
const prompts = transcript.flatMap((e) => {
  if (e.type !== 'user') return [];
  const c = e.message?.content;
  const text =
    typeof c === 'string' ? c : Array.isArray(c) ? c.find((b) => b.type === 'text')?.text : undefined;
  return text && !text.startsWith('[Request interrupted') ? [text] : [];
});
let forkCopy = forking ? transcript : null;
function persist(entry) {
  if (forkCopy) {
    const copy = forkCopy;
    forkCopy = null;
    try {
      fs.mkdirSync(projectDir, { recursive: true });
      fs.appendFileSync(sessionFile, copy.map((e) => `${JSON.stringify({ ...e, sessionId })}\n`).join(''));
    } catch {
      // read-only home: keep going
    }
  }
  const full = {
    parentUuid: lastUuid,
    isSidechain: false,
    ...entry,
    cwd,
    sessionId,
    version: '2.1.330',
    timestamp: new Date().toISOString(),
  };
  if (full.uuid) lastUuid = full.uuid;
  try {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.appendFileSync(sessionFile, `${JSON.stringify(full)}\n`);
  } catch {
    // read-only home: keep going
  }
}

// Sub-agents, as 2.1.330 stores them: `<project>/<session>/subagents/agent-<id>.jsonl`
// (isSidechain, agentId, a parentUuid chain of their own) plus `agent-<id>.meta.json`
// naming the Agent/Task tool_use that started them.
const subagentDir = path.join(projectDir, sessionId, 'subagents');
const subLast = new Map();
function persistSub(agentId, entry) {
  const full = {
    parentUuid: subLast.get(agentId) ?? null,
    isSidechain: true,
    agentId,
    ...entry,
    cwd,
    sessionId,
    version: '2.1.330',
    timestamp: new Date().toISOString(),
  };
  subLast.set(agentId, full.uuid);
  try {
    fs.mkdirSync(subagentDir, { recursive: true });
    fs.appendFileSync(path.join(subagentDir, `agent-${agentId}.jsonl`), `${JSON.stringify(full)}\n`);
  } catch {
    // read-only home: keep going
  }
}
function startSubagent(agentId, toolUseId, description, prompt) {
  try {
    fs.mkdirSync(subagentDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentDir, `agent-${agentId}.meta.json`),
      JSON.stringify({
        agentType: 'general-purpose',
        isBuiltIn: true,
        description,
        toolUseId,
        spawnDepth: 1,
      }),
    );
  } catch {
    // ignore
  }
  persistSub(agentId, { type: 'user', message: { role: 'user', content: prompt }, uuid: randomUUID() });
}

// ---------------------------------------------------------------- output
function out(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}
const usage = (input, output) => ({
  input_tokens: input,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: output,
  service_tier: 'standard',
});
let totalCost = 0;
const allowRules = []; // from allowAlways (addRules suggestions)
// Like the real CLI in print mode: thinking text is omitted unless the host asks for summaries.
let thinkingDisplay = 'omitted';
/** What the host answered to the last permission request raised outside a turn (`late ask`). */
let lateDecision = 'none';

// ----------------------------------------------------------------- input
let buf = '';
const queue = [];
let wake = null;
const controlWaiters = new Map();
let current = null; // { aborted, onAbort: Set<fn> }

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    onMessage(msg);
  }
});
process.stdin.on('end', () => {
  // Like the real CLI: finish what is running, then exit.
  queue.push({ eof: true });
  wake?.();
});
process.on('SIGTERM', () => process.exit(143));

function onMessage(msg) {
  if (msg.type === 'control_request') return onControl(msg);
  if (msg.type === 'control_response') {
    const w = controlWaiters.get(msg.response?.request_id);
    if (w) {
      controlWaiters.delete(msg.response.request_id);
      w(msg.response);
    }
    return;
  }
  if (msg.type === 'user') {
    queue.push(msg);
    wake?.();
  }
}

function respond(requestId, response) {
  out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
}

function onControl(msg) {
  const req = msg.request ?? {};
  switch (req.subtype) {
    case 'initialize':
      // The host shows a Stop for each background task: interrupts spare them (2.1.334).
      if (req.perTaskStopAffordance === true) perTaskStop = true;
      return respond(msg.request_id, {
        // Shaped like 2.1.330's list: built-ins flagged, skills and custom commands tagged in the description.
        commands: [
          {
            name: 'compact',
            description: 'Clear conversation history but keep a summary in context',
            argumentHint: '<optional custom summarization instructions>',
            builtin: true,
          },
          { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost'], builtin: true },
          { name: 'context', description: 'Show current context usage', argumentHint: '', builtin: true },
          { name: 'release-notes', description: 'Write release notes (user)', argumentHint: '[version]' },
          { name: 'deploy', description: 'Deploy this project (project)', argumentHint: '' },
          { name: '__internal', description: 'hidden', argumentHint: '', builtin: true },
        ],
        agents: [],
        output_style: 'default',
        available_output_styles: ['default'],
        models: [
          {
            value: 'default',
            resolvedModel: 'claude-sonnet-fake',
            displayName: 'Default (recommended)',
            description: 'Sonnet Fake',
            supportsAutoMode: true,
            supportsEffort: true,
            supportedEffortLevels: EFFORT_LEVELS,
          },
          {
            value: 'opus',
            resolvedModel: 'claude-opus-fake',
            displayName: 'Opus Fake',
            description: 'Best for everyday, complex tasks',
            supportsAutoMode: true,
            supportsEffort: true,
            supportedEffortLevels: EFFORT_LEVELS,
          },
          {
            value: 'sonnet',
            resolvedModel: 'claude-sonnet-fake',
            displayName: 'Sonnet Fake',
            description: 'Efficient for routine tasks',
            supportsAutoMode: true,
            supportsEffort: true,
            supportedEffortLevels: EFFORT_LEVELS,
          },
          {
            value: 'haiku',
            resolvedModel: 'claude-haiku-fake',
            displayName: 'Haiku Fake',
            description: 'Fastest for quick answers',
            supportsAutoMode: true,
          },
        ],
        account: { subscriptionType: 'fake' },
        pid: process.pid,
        claude_code_version: '2.1.330',
        current_permission_mode: mode,
        session_state: 'idle',
        capabilities: [],
      });
    case 'set_permission_mode':
      if (!PERMISSION_MODES.includes(req.mode))
        return out({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: msg.request_id,
            error: `Cannot set permission mode: must be one of ${PERMISSION_MODES.join(', ')}`,
          },
        });
      mode = req.mode;
      respond(msg.request_id, { mode });
      return out({
        type: 'system',
        subtype: 'status',
        status: null,
        permissionMode: mode,
        uuid: randomUUID(),
        session_id: sessionId,
      });
    case 'set_model':
      model = resolveModel(req.model);
      out({
        type: 'user',
        message: {
          role: 'user',
          content: `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>`,
        },
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        isReplay: true,
      });
      return respond(msg.request_id, { model });
    case 'apply_flag_settings':
      if (typeof req.settings?.effortLevel === 'string') effort = req.settings.effortLevel;
      return respond(msg.request_id, {});
    case 'get_settings':
      return respond(msg.request_id, {
        effective: { effortLevel: effort },
        sources: [],
        applied: { model, effort },
      });
    case 'stop_task': {
      const task = bgTasks.get(req.task_id);
      if (!task)
        return out({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: msg.request_id,
            error: `No task found with ID: ${req.task_id}`,
          },
        });
      // The notification follows the response: the task ends on a later tick.
      task.stop();
      return respond(msg.request_id, {});
    }
    case 'set_max_thinking_tokens':
      if (req.thinking_display !== undefined) thinkingDisplay = req.thinking_display ?? 'omitted';
      return respond(msg.request_id, {});
    case 'interrupt':
      if (refuseInterrupt)
        return out({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: msg.request_id,
            error: 'This turn cannot be interrupted',
          },
        });
      respond(msg.request_id, { still_queued: [] });
      // Without the host's per-task Stop, an interrupt also kills the background tasks.
      if (!perTaskStop) for (const task of bgTasks.values()) task.stop();
      if (current && !current.aborted) {
        current.aborted = true;
        for (const fn of current.onAbort) fn();
      }
      return;
    default:
      return out({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: msg.request_id,
          error: `Unsupported control request subtype: ${req.subtype}`,
        },
      });
  }
}

/** Ask the host. Resolves with the host's response, or {behavior:'cancelled'} on interrupt. */
function canUseTool(toolName, input, toolUseId, suggestions = []) {
  const requestId = randomUUID();
  out({
    type: 'system',
    subtype: 'session_state_changed',
    state: 'requires_action',
    sdk_host_only: true,
    uuid: randomUUID(),
    session_id: sessionId,
  });
  out({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: toolName,
      display_name: toolName,
      input,
      description: input.description ?? '',
      permission_suggestions: suggestions,
      tool_use_id: toolUseId,
    },
  });
  return new Promise((resolve) => {
    const cancel = () => {
      controlWaiters.delete(requestId);
      out({ type: 'control_cancel_request', request_id: requestId });
      resolve({ behavior: 'cancelled' });
    };
    current.onAbort.add(cancel);
    controlWaiters.set(requestId, (resp) => {
      current.onAbort.delete(cancel);
      out({
        type: 'system',
        subtype: 'session_state_changed',
        state: 'running',
        sdk_host_only: true,
        uuid: randomUUID(),
        session_id: sessionId,
      });
      const r = resp.response ?? {};
      if (r.behavior === 'allow') {
        for (const u of r.updatedPermissions ?? []) {
          if (u.type === 'addRules')
            allowRules.push(...u.rules.map((x) => `${x.toolName}(${x.ruleContent ?? '*'})`));
          if (u.type === 'setMode') {
            mode = u.mode;
            out({
              type: 'system',
              subtype: 'status',
              status: null,
              permissionMode: mode,
              uuid: randomUUID(),
              session_id: sessionId,
            });
          }
        }
      }
      resolve(r);
    });
  });
}

function needsPermission(toolName, input) {
  if (mode === 'bypassPermissions') return false;
  // auto: the real CLI's classifier approves routine actions; the fake approves everything but `rm`.
  if (mode === 'auto') return toolName === 'Bash' && /\brm\b/.test(String(input.command));
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    if (mode === 'acceptEdits') return false;
    return !allowRules.includes(`${toolName}(*)`) && !allowRules.includes('Edit(*)');
  }
  if (toolName === 'Bash') return !allowRules.includes(`Bash(${input.command})`);
  return false;
}

// ---------------------------------------------------------------- turns
class Interrupted extends Error {}

function makeTurn() {
  const msgId = `msg_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  let index = 0;
  const t = {
    msgId,
    parent: /** @type {string | null} */ (null),
    /** Set for a sub-agent: its messages go to its own transcript. */
    agentId: /** @type {string | null} */ (null),
    check() {
      if (current.aborted) throw new Interrupted();
    },
    stream(event) {
      out({
        type: 'stream_event',
        event,
        session_id: sessionId,
        parent_tool_use_id: t.parent,
        uuid: randomUUID(),
      });
    },
    assistant(block, stop = null) {
      const entry = {
        type: 'assistant',
        message: {
          model,
          id: t.msgId,
          type: 'message',
          role: 'assistant',
          content: [block],
          stop_reason: stop,
          stop_sequence: null,
          // What the context holds as of this call: 42k of the 200k window.
          usage: usage(41960, 40),
        },
        parent_tool_use_id: t.parent,
        session_id: sessionId,
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
      };
      out(entry);
      if (t.agentId) persistSub(t.agentId, { type: 'assistant', message: entry.message, uuid: entry.uuid });
      else persist({ type: 'assistant', message: entry.message, uuid: entry.uuid });
    },
    newMessage() {
      t.msgId = `msg_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      index = 0;
      out({
        type: 'system',
        subtype: 'status',
        status: 'requesting',
        session_id: sessionId,
        uuid: randomUUID(),
      });
      t.stream({
        type: 'message_start',
        message: {
          model,
          id: t.msgId,
          type: 'message',
          role: 'assistant',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usage(12, 1),
        },
      });
    },
    endMessage(stop) {
      t.stream({
        type: 'message_delta',
        delta: { stop_reason: stop, stop_sequence: null },
        usage: usage(12, 40),
      });
      t.stream({ type: 'message_stop' });
    },
    /** Stream a text (or thinking) block word by word. */
    async text(text, { kind = 'text', delay = 30 } = {}) {
      const i = index++;
      t.stream({
        type: 'content_block_start',
        index: i,
        content_block:
          kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' },
      });
      // display "omitted": the block arrives with a signature but no text.
      const words =
        kind === 'thinking' && thinkingDisplay !== 'summarized' ? [] : (text.match(/\S+\s*|\s+/g) ?? []);
      let sent = '';
      try {
        for (const w of words) {
          t.check();
          await sleep(delay);
          t.check();
          sent += w;
          t.stream({
            type: 'content_block_delta',
            index: i,
            delta:
              kind === 'text' ? { type: 'text_delta', text: w } : { type: 'thinking_delta', thinking: w },
          });
        }
      } finally {
        if (sent || kind === 'thinking')
          t.assistant(
            kind === 'text'
              ? { type: 'text', text: sent }
              : { type: 'thinking', thinking: sent, signature: 'fake' },
          );
        t.stream({ type: 'content_block_stop', index: i });
      }
    },
    /** Emit a tool_use block (streamed input). Returns the tool_use id. */
    async toolUse(name, input) {
      const i = index++;
      const id = `toolu_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      t.stream({
        type: 'content_block_start',
        index: i,
        content_block: { type: 'tool_use', id, name, input: {} },
      });
      const json = JSON.stringify(input);
      for (let k = 0; k < json.length; k += 24)
        t.stream({
          type: 'content_block_delta',
          index: i,
          delta: { type: 'input_json_delta', partial_json: json.slice(k, k + 24) },
        });
      t.assistant({ type: 'tool_use', id, name, input });
      t.stream({ type: 'content_block_stop', index: i });
      await sleep(20);
      return id;
    },
    toolResult(toolUseId, content, { isError = false, structured, decision } = {}) {
      const entry = {
        type: 'user',
        message: {
          role: 'user',
          content: [{ tool_use_id: toolUseId, type: 'tool_result', content, is_error: isError }],
        },
        parent_tool_use_id: t.parent,
        session_id: sessionId,
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        tool_use_result: structured ?? content,
        ...(decision ? { tool_result_meta: [{ id: toolUseId, permission_decision: { decision } }] } : {}),
      };
      out(entry);
      const stored = {
        type: 'user',
        message: entry.message,
        uuid: entry.uuid,
        toolUseResult: entry.tool_use_result,
        ...(decision ? { permissionDecision: { decision } } : {}),
      };
      if (t.agentId) persistSub(t.agentId, stored);
      else persist(stored);
    },
  };
  return t;
}

/** Run a tool through the permission flow. Returns {ok, denied, message}. */
async function gate(t, name, input, toolUseId, suggestions) {
  if (!needsPermission(name, input)) return { ok: true };
  const r = await canUseTool(name, input, toolUseId, suggestions);
  if (r.behavior === 'cancelled') throw new Interrupted();
  if (r.behavior !== 'allow') {
    const msg = r.message || "The user doesn't want to proceed with this tool use.";
    t.toolResult(toolUseId, msg, { isError: true, structured: `Error: ${msg}`, decision: 'reject' });
    return { ok: false, denied: true, message: msg };
  }
  return { ok: true, input: r.updatedInput ?? input };
}

const scenarios = [];
const scenario = (re, fn) => scenarios.push({ re, fn });

/** Images in the current user message: "image/png" per image block. */
let turnImages = [];

// Says exactly what follows `say verbatim:` (from the next line), streamed word by word:
// any Markdown a test needs. First, so nothing in that text picks another scenario.
scenario(/^say verbatim:/i, async (t, text) => {
  t.newMessage();
  await t.text(text.replace(/^say verbatim:[^\n]*\n?/i, ''), { delay: 12 });
  t.endMessage('end_turn');
  return 'said';
});

// Writes page.html in its folder with Write (no permission asked): a page with a script.
scenario(/^write page/i, async (t) => {
  const file = path.join(cwd, 'page.html');
  const content =
    '<!doctype html>\n<html>\n<head>\n<title>Fake page</title>\n<style>body { font: 16px system-ui; color: #123; }</style>\n</head>\n<body>\n<h1 id="title">Written on disk</h1>\n<p id="status">waiting for the script</p>\n<script>document.getElementById("status").textContent = "script ran in the file";</script>\n</body>\n</html>\n';
  t.newMessage();
  const id = await t.toolUse('Write', { file_path: file, content });
  t.endMessage('tool_use');
  fs.writeFileSync(file, content);
  t.newMessage();
  t.toolResult(id, `File created successfully at: ${file}`, {
    structured: { type: 'create', filePath: file, content, structuredPatch: [], originalFile: null },
  });
  await t.text('I wrote `page.html`.');
  t.endMessage('end_turn');
  return 'page written';
});

// A local slash command, like the real CLI: one synthetic assistant message, no model call.
scenario(/^\/(?:cost|usage|context)\b/, async (t, text) => {
  const body = text.startsWith('/context')
    ? '## Context Usage\n\n**Model:** fake  \n**Tokens:** 1.2k / 200k (1%)'
    : 'Estimated cost:        $0.0000\nTotal duration (API):  0s\nUsage:                 0 input, 0 output';
  const entry = {
    type: 'assistant',
    message: {
      model: '<synthetic>',
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: body }],
      stop_reason: 'end_turn',
      usage: usage(0, 0),
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  };
  out(entry);
  persist({ type: 'assistant', message: entry.message, uuid: entry.uuid });
  return body;
});

// A 1x1 PNG, returned the way Read returns an image file: an image block in the tool result.
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
scenario(/screenshot/i, async (t) => {
  t.newMessage();
  const file = path.join(cwd, 'shot.png');
  const id = await t.toolUse('Read', { file_path: file });
  t.endMessage('tool_use');
  t.newMessage();
  t.toolResult(id, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG } }], {
    structured: { type: 'image', file: { base64: TINY_PNG, type: 'image/png', originalSize: 70 } },
  });
  await t.text('That is a one-pixel screenshot.');
  t.endMessage('end_turn');
  return 'image';
});

// The process stops reading stdin after this turn but keeps running (a wedged CLI).
let closeInputAfterTurn = false;
scenario(/close (?:your )?input/i, async (t) => {
  t.newMessage();
  await t.text('Closing my input now.');
  t.endMessage('end_turn');
  closeInputAfterTurn = true;
  return 'closed';
});

// A command started in the background: the call answers at once with where its output
// goes, the file grows while (and after) the turn runs, and the CLI says when it ends.
scenario(/dev server/i, async (t) => {
  t.newMessage();
  const file = path.join(os.tmpdir(), `fake-claude-bg-${randomUUID()}.output`);
  fs.writeFileSync(file, '');
  const input = { command: 'npm run dev', description: 'Start the dev server', run_in_background: true };
  const id = await t.toolUse('Bash', input);
  t.endMessage('tool_use');
  const taskId = `bg${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  t.toolResult(
    id,
    `Command running in background with ID: ${taskId}. Output is being written to: ${file}. You will be notified when it completes.`,
    { structured: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId } },
  );
  fs.appendFileSync(file, 'ready on http://localhost:3000\n');
  setTimeout(() => fs.appendFileSync(file, 'compiled in 120ms\n'), 2500);
  setTimeout(() => {
    fs.appendFileSync(file, 'server closed\n');
    out({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed' });
  }, 6000);
  t.newMessage();
  await t.text('The dev server is starting in the background.');
  t.endMessage('end_turn');
  return 'started';
});

// A command in the background that fails: the CLI ends its output file with how it exited,
// tells the host (task_notification, with a summary) and the model (a <task-notification>,
// kept in the session file as a queued command).
scenario(/broken build in the background/i, async (t) => {
  t.newMessage();
  const file = path.join(os.tmpdir(), `fake-claude-bg-${randomUUID()}.output`);
  fs.writeFileSync(file, '');
  const input = { command: 'make bild', description: 'Build', run_in_background: true };
  const id = await t.toolUse('Bash', input);
  t.endMessage('tool_use');
  const taskId = `bg${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  t.toolResult(
    id,
    `Command running in background with ID: ${taskId}. Output is being written to: ${file}. You will be notified when it completes.`,
    { structured: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId } },
  );
  setTimeout(() => {
    fs.appendFileSync(file, "make: *** No rule to make target 'bild'.  Stop.\n\n[exited with code 2]\n");
    const summary = 'Background command "Build" failed with exit code 2';
    persist({
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: new Date().toISOString(),
      content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<output-file>${file}</output-file>\n<status>failed</status>\n<summary>${summary}</summary>\n</task-notification>`,
    });
    out({
      type: 'system',
      subtype: 'task_notification',
      task_id: taskId,
      tool_use_id: id,
      status: 'failed',
      output_file: file,
      summary,
    });
  }, 1500);
  t.newMessage();
  await t.text('The build runs in the background.');
  t.endMessage('end_turn');
  return 'started';
});

// A command for the background that needs approval: stopped while it is asked about, it
// never started.
scenario(/guarded watcher/i, async (t) => {
  t.newMessage();
  const input = { command: 'npm run watch', description: 'Watch', run_in_background: true };
  const id = await t.toolUse('Bash', input);
  t.endMessage('tool_use');
  await gate(t, 'Bash', input, id);
  t.newMessage();
  await t.text('Not started.');
  t.endMessage('end_turn');
  return 'asked';
});

// A permission request that arrives after the turn ended (as from a background task).
let lateAskAfterTurn = false;
scenario(/late ask/i, async (t) => {
  t.newMessage();
  await t.text("I'll fetch in the background.");
  t.endMessage('end_turn');
  lateAskAfterTurn = true;
  return 'background';
});
scenario(/background decision/i, async (t) => {
  t.newMessage();
  await t.text(`Background request: ${lateDecision}`);
  t.endMessage('end_turn');
  return lateDecision;
});

function lateAsk() {
  const requestId = randomUUID();
  const toolUseId = `toolu_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  out({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      display_name: 'Bash',
      input: { command: 'git fetch', description: 'Fetch in the background' },
      description: 'Fetch in the background',
      permission_suggestions: [],
      tool_use_id: toolUseId,
    },
  });
  controlWaiters.set(requestId, (resp) => {
    const r = resp.response ?? {};
    lateDecision = `${r.behavior}${r.interrupt ? ' (interrupt)' : ''}`;
  });
}

scenario(/thinking level/i, async (t) => {
  t.newMessage();
  await t.text(`Thinking level: **${effort}**.`);
  t.endMessage('end_turn');
  return `Thinking level: ${effort}`;
});

// A turn that refuses to be interrupted: the request is answered with an error and the turn runs on.
let refuseInterrupt = false;
scenario(/cannot be stopped/i, async (t) => {
  refuseInterrupt = true;
  t.newMessage();
  await t.text('This answer cannot be stopped: one two three four five six seven eight nine ten.', {
    delay: 300,
  });
  t.endMessage('end_turn');
  refuseInterrupt = false;
  return 'unstoppable';
});

scenario(/crash/i, async (t) => {
  t.newMessage();
  await t.text('Starting the work, this will go badly');
  process.stderr.write('fake-claude: simulated crash\n');
  process.exit(3);
});

scenario(/hello/i, async (t) => {
  t.newMessage();
  await t.text(
    "Hello! I'm a **fake Claude** used by the wandr test suite.\n\nI can:\n\n- stream markdown like this\n- run `tests` with permission\n- edit files\n\nWhat should we build?",
  );
  t.endMessage('end_turn');
  return 'Hello!';
});

scenario(/think/i, async (t) => {
  t.newMessage();
  await t.text('The user wants me to think first. Let me consider the options carefully.', {
    kind: 'thinking',
    delay: 15,
  });
  await t.text('I thought about it: the answer is **42**.');
  t.endMessage('end_turn');
  return 'the answer is 42';
});

scenario(/run tests?/i, async (t) => {
  t.newMessage();
  await t.text("I'll run the test suite.");
  const input = { command: 'npm test', description: 'Run the test suite' };
  const id = await t.toolUse('Bash', input);
  const g = await gate(t, 'Bash', input, id, [
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ]);
  t.endMessage('tool_use');
  t.newMessage();
  if (!g.ok) {
    await t.text("Understood, I won't run the tests. Let me know if you want me to try something else.");
    t.endMessage('end_turn');
    return 'not run';
  }
  await sleep(400);
  t.check();
  const stdout =
    '> fake-project@1.0.0 test\n> node --test\n\n✔ adds numbers (0.4ms)\n✔ parses config (1.1ms)\n✔ renders diff (2.3ms)\nℹ tests 3\nℹ pass 3\nℹ fail 0';
  t.toolResult(id, stdout, {
    structured: { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
  });
  await t.text(
    'All **3 tests passed**:\n\n| test | time |\n| --- | --- |\n| adds numbers | 0.4ms |\n| parses config | 1.1ms |\n| renders diff | 2.3ms |',
  );
  t.endMessage('end_turn');
  return 'All 3 tests passed';
});

// A dev server the agent leaves running: a real child process, listening (previews find it).
scenario(/serve the app on (\d+)/i, async (t, text) => {
  const port = /serve the app on (\d+)/i.exec(text)?.[1] ?? '0';
  // The agent's own port (a language server's, say): never one of the chat's previews.
  const own = /listen(?:ing)? myself on (\d+)/i.exec(text)?.[1];
  if (own !== undefined)
    Bun.serve({ hostname: '127.0.0.1', port: Number(own), fetch: () => new Response('agent') });
  const command = `PORT=${port} bun server.mjs`;
  // The runtime this fake runs in: bun, by its shebang (server.mjs needs it).
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd,
    env: { ...process.env, PORT: port },
    stdio: 'ignore',
  });
  process.on('exit', () => server.kill());
  t.newMessage();
  const id = await t.toolUse('Bash', { command, description: 'Start the dev server' });
  t.endMessage('tool_use');
  t.newMessage();
  t.toolResult(id, `Started (pid ${server.pid})`);
  await t.text(`The dev server runs on http://localhost:${port}.`);
  t.endMessage('end_turn');
  return 'started';
});

scenario(/failing/i, async (t) => {
  t.newMessage();
  const input = { command: 'ls ./does-not-exist', description: 'List a missing directory' };
  const id = await t.toolUse('Bash', input);
  t.endMessage('tool_use');
  t.newMessage();
  const err = "Exit code 2\nls: cannot access './does-not-exist': No such file or directory";
  t.toolResult(id, err, { isError: true, structured: `Error: ${err}` });
  await t.text('The directory does not exist (exit code 2).');
  t.endMessage('end_turn');
  return 'exit 2';
});

scenario(/edit file/i, async (t) => {
  const file = path.join(cwd, 'notes.md');
  let original = null;
  try {
    original = fs.readFileSync(file, 'utf8');
  } catch {
    // create
  }
  t.newMessage();
  if (original === null) {
    await t.text("`notes.md` doesn't exist yet, so I'll create it.");
    const content = '# Notes\n\nhello world\n\n- first item\n';
    const input = { file_path: file, content };
    const id = await t.toolUse('Write', input);
    const g = await gate(t, 'Write', input, id, [
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    ]);
    t.endMessage('tool_use');
    t.newMessage();
    if (!g.ok) {
      await t.text('OK, I left the file alone.');
      t.endMessage('end_turn');
      return 'not written';
    }
    fs.writeFileSync(file, content);
    t.toolResult(id, `File created successfully at: ${file}`, {
      structured: { type: 'create', filePath: file, content, structuredPatch: [], originalFile: null },
    });
    await t.text('Created `notes.md`.');
    t.endMessage('end_turn');
    return 'created';
  }
  await t.text("I'll update the greeting in `notes.md`.");
  const oldString = original.includes('hello world')
    ? 'hello world'
    : (original.split('\n').find((l) => l.trim()) ?? original);
  const newString =
    oldString === 'hello world' ? 'hello wandr\nedited by the fake agent' : `${oldString} (edited)`;
  const input = { file_path: file, old_string: oldString, new_string: newString, replace_all: false };
  const id = await t.toolUse('Edit', input);
  const g = await gate(t, 'Edit', input, id, [
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
  ]);
  t.endMessage('tool_use');
  t.newMessage();
  if (!g.ok) {
    await t.text('OK, I left the file alone.');
    t.endMessage('end_turn');
    return 'not edited';
  }
  const updated = original.replace(oldString, newString);
  fs.writeFileSync(file, updated);
  t.toolResult(id, `The file ${file} has been updated successfully.`, {
    structured: {
      filePath: file,
      oldString,
      newString,
      originalFile: original,
      structuredPatch: [],
      userModified: false,
      replaceAll: false,
    },
  });
  await t.text('Done: the greeting in `notes.md` now says **hello wandr**.');
  t.endMessage('end_turn');
  return 'edited';
});

scenario(/ask me/i, async (t) => {
  t.newMessage();
  const questions = [
    {
      question: 'Which package manager should I use?',
      header: 'Tooling',
      multiSelect: false,
      options: [
        { label: 'bun', description: 'Fast, all-in-one' },
        { label: 'npm', description: 'The default' },
      ],
    },
  ];
  const input = { questions };
  const id = await t.toolUse('AskUserQuestion', input);
  const r = await canUseTool('AskUserQuestion', input, id);
  if (r.behavior === 'cancelled') throw new Interrupted();
  t.endMessage('tool_use');
  t.newMessage();
  const answers = r.updatedInput?.answers ?? {};
  const pairs = Object.entries(answers)
    .map(([q, a]) => `"${q}"="${a}"`)
    .join(', ');
  t.toolResult(
    id,
    `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`,
    { structured: { questions, answers } },
  );
  const choice = Object.values(answers)[0] ?? 'nothing';
  await t.text(`Great, I'll use **${choice}**.`);
  t.endMessage('end_turn');
  return `chose ${choice}`;
});

scenario(/todo/i, async (t) => {
  const items = ['Read the code', 'Write the fix', 'Run the tests'];
  const active = ['Reading the code', 'Writing the fix', 'Running the tests'];
  t.newMessage();
  await t.text("Here's my plan.");
  for (let step = 0; step <= items.length; step++) {
    t.check();
    const todos = items.map((content, i) => ({
      content,
      activeForm: active[i],
      status: i < step ? 'completed' : i === step ? 'in_progress' : 'pending',
    }));
    const id = await t.toolUse('TodoWrite', { todos });
    t.toolResult(id, 'Todos have been modified successfully.', {
      structured: { oldTodos: [], newTodos: todos },
    });
    await sleep(500);
  }
  await t.text('All three steps are done.');
  t.endMessage('end_turn');
  return 'done';
});

/** A `system` frame of this session. */
const sys = (fields) => out({ type: 'system', ...fields, uuid: randomUUID(), session_id: sessionId });

/**
 * Background tasks that run until they end or are stopped (`helpers at work`), by task id.
 * `stop_task` stops one, as 2.1.334 does: a task_notification with status `stopped`.
 */
const bgTasks = new Map();
/** The host declared `perTaskStopAffordance` in `initialize`. */
let perTaskStop = false;

/** Lists the live background tasks after a change, as `background_tasks_changed` does. */
function listTasks() {
  sys({ subtype: 'background_tasks_changed', tasks: [...bgTasks.values()].map((t) => t.info) });
}

/** Registers a background task; `run(stopped)` does its work until done or until `stopped` resolves. */
function bgTask(info, toolUseId, run) {
  const { promise: stopped, resolve } = Promise.withResolvers();
  bgTasks.set(info.task_id, { info, stop: () => resolve(true) });
  listTasks();
  void run(stopped).then((how) => {
    bgTasks.delete(info.task_id);
    sys({
      subtype: 'task_notification',
      task_id: info.task_id,
      tool_use_id: toolUseId,
      status: how,
      summary: '',
    });
    listTasks();
    return undefined;
  });
}

// A sub-agent and a command, both in the background for up to a minute, then a slow answer
// (time to press Stop while both run). Each can be stopped alone with stop_task.
scenario(/helpers at work/i, async (t) => {
  t.newMessage();
  const agentInput = {
    description: 'Watch the logs',
    prompt: 'Watch the logs until told to stop.',
    subagent_type: 'general-purpose',
    run_in_background: true,
  };
  const aid = await t.toolUse('Agent', agentInput);
  const cmdInput = { command: 'npm run watch', description: 'Watch the sources', run_in_background: true };
  const cid = await t.toolUse('Bash', cmdInput);
  t.endMessage('tool_use');
  const agentId = `a${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const shellId = `b${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const file = path.join(os.tmpdir(), `fake-claude-bg-${randomUUID()}.output`);
  fs.writeFileSync(file, 'watching\n');
  const agentInfo = {
    task_id: agentId,
    task_type: 'local_agent',
    subagent_type: 'general-purpose',
    description: agentInput.description,
  };
  bgTask(agentInfo, aid, async (stopped) => {
    const sub = makeTurn();
    sub.parent = aid;
    sub.agentId = agentId;
    startSubagent(agentId, aid, agentInput.description, agentInput.prompt);
    const bid = `toolu_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    sub.assistant({
      type: 'tool_use',
      id: bid,
      name: 'Bash',
      input: { command: 'tail -f app.log', description: 'Watch' },
    });
    const killed = await Promise.race([stopped, sleep(60_000).then(() => false)]);
    sub.toolResult(bid, killed ? 'Interrupted' : 'quiet', { isError: killed });
    if (!killed) sub.assistant({ type: 'text', text: 'The logs stayed quiet.' });
    return killed ? 'stopped' : 'completed';
  });
  sys({
    subtype: 'task_started',
    ...agentInfo,
    tool_use_id: aid,
    is_backgrounded: true,
    prompt: agentInput.prompt,
  });
  t.toolResult(
    aid,
    [
      {
        type: 'text',
        text: `Async agent launched successfully. (This tool result is internal metadata.)\nagentId: ${agentId} (internal ID - do not mention to user.)\nThe agent is working in the background.`,
      },
    ],
    { structured: { status: 'async_launched', agentId } },
  );
  bgTask(
    { task_id: shellId, task_type: 'local_bash', description: cmdInput.description },
    cid,
    async (stopped) => {
      for (let n = 1; n <= 60; n++) {
        if (await Promise.race([stopped, sleep(1000).then(() => false)])) return 'stopped';
        fs.appendFileSync(file, `change ${n}\n`);
      }
      return 'completed';
    },
  );
  t.toolResult(
    cid,
    `Command running in background with ID: ${shellId}. Output is being written to: ${file}. You will be notified when it completes.`,
    { structured: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: shellId } },
  );
  t.newMessage();
  const words = Array.from({ length: 60 }, (_, i) => `note${i + 1}`).join(' ');
  await t.text(`Both are running in the background. ${words}`, { delay: 100 });
  t.endMessage('end_turn');
  return 'started';
});

// A sub-agent started in the background, as Claude Code 2.1.330 runs one: the Agent call
// answers at once ("Async agent launched … agentId: <id>") and the turn ends; the
// sub-agent works on (its messages carry parent_tool_use_id); the CLI's task events say
// when it is done, and the CLI starts a turn of its own to tell the model.
scenario(/helper in the background/i, async (t) => {
  t.newMessage();
  const input = {
    description: 'Count the files',
    prompt: 'Count the files and report back.',
    subagent_type: 'general-purpose',
    run_in_background: true,
  };
  const id = await t.toolUse('Agent', input);
  t.endMessage('tool_use');
  const agentId = `a${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const task = {
    task_id: agentId,
    task_type: 'local_agent',
    subagent_type: 'general-purpose',
    description: input.description,
  };
  sys({ subtype: 'background_tasks_changed', tasks: [task] });
  sys({ subtype: 'task_started', ...task, tool_use_id: id, is_backgrounded: true, prompt: input.prompt });
  t.toolResult(
    id,
    [
      {
        type: 'text',
        text: `Async agent launched successfully. (This tool result is internal metadata.)\nagentId: ${agentId} (internal ID - do not mention to user.)\nThe agent is working in the background.`,
      },
    ],
    { structured: { status: 'async_launched', agentId } },
  );
  void (async () => {
    await sleep(300);
    const sub = makeTurn();
    sub.parent = id;
    sub.agentId = agentId;
    startSubagent(agentId, id, input.description, input.prompt);
    const bid = `toolu_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    sub.assistant({
      type: 'tool_use',
      id: bid,
      name: 'Bash',
      input: { command: 'ls | wc -l', description: 'Count files' },
    });
    await sleep(5000);
    sub.toolResult(bid, '3', { structured: { stdout: '3', stderr: '', interrupted: false } });
    sub.assistant({ type: 'text', text: 'There are 3 files.' });
    sys({
      subtype: 'task_notification',
      task_id: agentId,
      status: 'completed',
      summary: 'There are 3 files.',
    });
    sys({ subtype: 'background_tasks_changed', tasks: [] });
    // The CLI's own turn, telling the model.
    await runTurn({ message: { role: 'user', content: 'background report' }, own: true });
  })();
  t.newMessage();
  await t.text('A helper is counting the files in the background.');
  t.endMessage('end_turn');
  return 'started';
});
scenario(/^background report$/, async (t) => {
  t.newMessage();
  await t.text('The helper counted 3 files.');
  t.endMessage('end_turn');
  return 'reported';
});

// A sub-agent in the background that the conversation sends a message while it works
// (SendMessage): the CLI starts the same task again, for the SendMessage call. The agent's
// card is still the Agent call, and it ends when the agent does.
scenario(/helper woken by a message/i, async (t) => {
  t.newMessage();
  const input = {
    description: 'Count the files',
    prompt: 'Count the files and report back.',
    subagent_type: 'general-purpose',
    run_in_background: true,
  };
  const id = await t.toolUse('Agent', input);
  t.endMessage('tool_use');
  const agentId = `a${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const task = {
    task_id: agentId,
    task_type: 'local_agent',
    subagent_type: 'general-purpose',
    description: input.description,
  };
  sys({ subtype: 'background_tasks_changed', tasks: [task] });
  sys({ subtype: 'task_started', ...task, tool_use_id: id, is_backgrounded: true, prompt: input.prompt });
  t.toolResult(
    id,
    [
      {
        type: 'text',
        text: `Async agent launched successfully. (This tool result is internal metadata.)\nagentId: ${agentId} (internal ID - do not mention to user.)\nThe agent is working in the background.`,
      },
    ],
    { structured: { status: 'async_launched', agentId } },
  );
  const sub = makeTurn();
  sub.parent = id;
  sub.agentId = agentId;
  startSubagent(agentId, id, input.description, input.prompt);
  void (async () => {
    await sleep(2500);
    sub.assistant({ type: 'text', text: 'Counted again: 3 files.' });
    sys({ subtype: 'task_notification', task_id: agentId, status: 'completed', summary: '' });
    sys({ subtype: 'background_tasks_changed', tasks: [] });
  })();
  t.newMessage();
  const send = await t.toolUse('SendMessage', { to: agentId, message: 'Count the hidden files too.' });
  t.endMessage('tool_use');
  sys({
    subtype: 'task_started',
    ...task,
    tool_use_id: send,
    is_backgrounded: true,
    prompt: 'Count the hidden files too.',
  });
  t.toolResult(send, 'Message sent.', { structured: { success: true } });
  t.newMessage();
  await t.text('I asked the helper to count the hidden files too.');
  t.endMessage('end_turn');
  return 'sent';
});

// A sub-agent whose answer streams, as the CLI streams a sub-agent's tokens (stream events
// with its parent_tool_use_id).
scenario(/streaming helper/i, async (t) => {
  t.newMessage();
  const taskInput = {
    description: 'Describe the repo',
    prompt: 'Describe the repo.',
    subagent_type: 'general-purpose',
  };
  const id = await t.toolUse('Task', taskInput);
  t.endMessage('tool_use');
  const sub = makeTurn();
  sub.parent = id;
  sub.agentId = randomUUID().replace(/-/g, '').slice(0, 17);
  startSubagent(sub.agentId, id, taskInput.description, taskInput.prompt);
  sub.newMessage();
  const report = 'The repo holds a small web app with its tests and a README that explains how to run it.';
  await sub.text(report, { delay: 60 });
  sub.endMessage('end_turn');
  t.toolResult(id, [{ type: 'text', text: report }], {
    structured: { status: 'completed', agentId: sub.agentId, totalToolUseCount: 0 },
  });
  t.newMessage();
  await t.text('The helper described the repo.');
  t.endMessage('end_turn');
  return 'described';
});

// "slow agent": the sub-agent's command takes a few seconds (long enough to watch it run).
scenario(/agent|task/i, async (t, text) => {
  t.newMessage();
  const taskInput = {
    description: 'Inspect the repo',
    prompt: 'List the files and report back.',
    subagent_type: 'general-purpose',
  };
  const id = await t.toolUse('Task', taskInput);
  t.endMessage('tool_use');
  // Sub-agent: full messages with parent_tool_use_id, no stream events.
  const sub = makeTurn();
  sub.parent = id;
  sub.agentId = randomUUID().replace(/-/g, '').slice(0, 17);
  startSubagent(sub.agentId, id, taskInput.description, taskInput.prompt);
  // What the sub-agent says and thinks on the way is shown inside its card too.
  sub.assistant({ type: 'thinking', thinking: 'A listing is enough here.' });
  sub.assistant({ type: 'text', text: 'Looking at the top level first.' });
  const bashInput = { command: 'ls', description: 'List files' };
  const bid = `toolu_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  sub.assistant({ type: 'tool_use', id: bid, name: 'Bash', input: bashInput });
  await sleep(/slow/i.test(text) ? 6000 : 300);
  sub.toolResult(bid, 'README.md\npackage.json\nsrc', {
    structured: { stdout: 'README.md\npackage.json\nsrc', stderr: '', interrupted: false },
  });
  sub.assistant({ type: 'text', text: 'The repo has README.md, package.json and src.' });
  t.toolResult(id, [{ type: 'text', text: 'The repo has README.md, package.json and src.' }], {
    structured: { status: 'completed', agentId: sub.agentId, totalToolUseCount: 1 },
  });
  t.newMessage();
  await t.text('The sub-agent found **3 entries**.');
  t.endMessage('end_turn');
  return 'found 3 entries';
});

// Mermaid diagrams in an answer: one that draws, one Mermaid cannot read.
scenario(/diagram/i, async (t) => {
  t.newMessage();
  await t.text(
    [
      'Here is the flow:',
      '',
      '```mermaid',
      'flowchart LR',
      '  Phone -->|pairs with| Daemon',
      '  Daemon --> Agent',
      '```',
      '',
      'And one that is not a diagram:',
      '',
      '```mermaid',
      'this is not mermaid',
      '```',
    ].join('\n'),
    { delay: 5 },
  );
  t.endMessage('end_turn');
  return 'diagram';
});

scenario(/plan/i, async (t) => {
  t.newMessage();
  const plan = '## Plan\n\n1. Add a `--json` flag\n2. Print results as JSON\n3. Document it in the README';
  const input = { plan };
  const id = await t.toolUse('ExitPlanMode', input);
  const r = await canUseTool('ExitPlanMode', input, id);
  if (r.behavior === 'cancelled') throw new Interrupted();
  t.endMessage('tool_use');
  t.newMessage();
  if (r.behavior !== 'allow') {
    t.toolResult(id, r.message || 'The user wants to keep planning.', { isError: true, decision: 'reject' });
    await t.text("OK, let's keep refining the plan.");
  } else {
    t.toolResult(id, 'User has approved your plan. You can now start coding.', { structured: { plan } });
    await t.text(`Plan approved. Mode is now **${mode}**.`);
  }
  t.endMessage('end_turn');
  return 'plan';
});

// A turn with many steps, slow enough to watch: after a pause it says what it will do, reads six files
// (a word in between), then answers.
scenario(/busy/i, async (t) => {
  // Like a real model, a moment passes before its first word.
  await sleep(1600);
  t.newMessage();
  await t.text('On it: I will read through the project first.');
  for (let i = 1; i <= 6; i++) {
    const id = await t.toolUse('Read', { file_path: path.join(cwd, `src/part${i}.ts`) });
    t.endMessage('tool_use');
    await sleep(700);
    t.newMessage();
    t.toolResult(id, `export const part${i} = ${i};`);
    if (i === 3) await t.text('Half way through.');
  }
  await sleep(700);
  await t.text('All six parts are in order.');
  t.endMessage('end_turn');
  return 'busy';
});

// A long answer with structure (headings, lists, a table, code), streamed word by word over ~15 s.
scenario(/structured report/i, async (t) => {
  t.newMessage();
  const parts = [];
  for (let n = 1; n <= 30; n++) {
    parts.push(
      `## Part ${n}\n\nThis part looks at area ${n} of the project and says what was found there, in a few plain sentences.\n`,
    );
    parts.push(`- first finding of part ${n}\n- second finding of part ${n}\n`);
    if (n % 5 === 0) parts.push(`| file | lines |\n| --- | --- |\n| part${n}.ts | ${n * 10} |\n`);
    if (n % 7 === 0) parts.push(`\`\`\`ts\nexport const part${n} = ${n};\n\`\`\`\n`);
  }
  await t.text(parts.join('\n'), { delay: 12 });
  t.endMessage('end_turn');
  return 'report';
});

scenario(/long/i, async (t) => {
  t.newMessage();
  const words = [];
  for (let i = 1; i <= 100; i++) words.push(`word${i}`);
  await t.text(`Here is a long answer: ${words.join(' ')}.`, { delay: 100 });
  t.endMessage('end_turn');
  return 'long';
});

scenario(/compact/i, async (t) => {
  out({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId, uuid: randomUUID() });
  await sleep(300);
  out({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'manual', pre_tokens: 48000 },
    session_id: sessionId,
    uuid: randomUUID(),
  });
  t.newMessage();
  await t.text('Compacted.');
  t.endMessage('end_turn');
  return 'compacted';
});

scenario(/rate limit/i, async (t) => {
  out({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed_warning',
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
      rateLimitType: 'five_hour',
      utilization: 0.91,
    },
    uuid: randomUUID(),
    session_id: sessionId,
  });
  out({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 500,
    error_status: 529,
    error: 'overloaded',
    session_id: sessionId,
    uuid: randomUUID(),
  });
  await sleep(300);
  t.newMessage();
  await t.text('Made it through the retries.');
  t.endMessage('end_turn');
  return 'retried';
});

// Steps, something said along the way, more steps, then the answer.
scenario(/talk while working/i, async (t) => {
  const read = async (file) => {
    const id = await t.toolUse('Read', { file_path: path.join(cwd, file) });
    t.endMessage('tool_use');
    t.newMessage();
    t.toolResult(id, `1\tcontents of ${file}`);
  };
  t.newMessage();
  await read('a.txt');
  await read('b.txt');
  await t.text('Halfway there: a.txt and b.txt look fine.');
  await read('c.txt');
  await read('d.txt');
  await t.text('All four files look fine.');
  t.endMessage('end_turn');
  return 'talked';
});

// What the conversation held before this message: shows what a fork (`--fork-session`) started from.
scenario(/what came before/i, async (t) => {
  t.newMessage();
  const earlier = prompts.slice(0, -1);
  await t.text(
    earlier.length
      ? `Before this you said: ${earlier.map((p) => `"${p}"`).join(', ')}`
      : 'Nothing came before.',
  );
  t.endMessage('end_turn');
  return 'before';
});

scenario(/./s, async (t, text) => {
  t.newMessage();
  const images = turnImages.length ? ` [with ${turnImages.length} image(s): ${turnImages.join(', ')}]` : '';
  await t.text(`You said: ${text.slice(0, 200)}${images}`);
  t.endMessage('end_turn');
  return 'echo';
});

function promptText(msg) {
  const c = msg.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c))
    return c
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  return '';
}

let turnIndex = 0;
async function runTurn(msg) {
  const text = promptText(msg);
  const c = msg.message?.content;
  turnImages = Array.isArray(c)
    ? c.filter((b) => b.type === 'image' && b.source?.type === 'base64').map((b) => b.source.media_type)
    : [];
  const started = Date.now();
  current = { aborted: false, onAbort: new Set() };
  // A turn the CLI starts itself (`own`) begins with `init` alone, as 2.1.330's do.
  if (!msg.own)
    out({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'running',
      sdk_host_only: true,
      uuid: randomUUID(),
      session_id: sessionId,
    });
  out({
    type: 'system',
    subtype: 'init',
    cwd,
    session_id: sessionId,
    tools: [
      'Task',
      'AskUserQuestion',
      'Bash',
      'Edit',
      'ExitPlanMode',
      'Glob',
      'Grep',
      'Read',
      'TodoWrite',
      'WebFetch',
      'WebSearch',
      'Write',
    ],
    mcp_servers: [],
    model,
    permissionMode: mode,
    slash_commands: ['compact'],
    apiKeySource: 'none',
    claude_code_version: '2.1.330',
    output_style: 'default',
    uuid: randomUUID(),
  });
  prompts.push(text);
  persist({
    type: 'user',
    message: { role: 'user', content: msg.message?.content ?? text },
    uuid: randomUUID(),
    permissionMode: mode,
  });
  const t = makeTurn();
  const sc = scenarios.find((s) => s.re.test(text));
  let resultText = '';
  let outcome = 'success';
  try {
    resultText = await sc.fn(t, text);
  } catch (e) {
    if (!(e instanceof Interrupted)) throw e;
    outcome = 'interrupted';
    const u = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
    };
    out(u);
    persist({ type: 'user', message: u.message, uuid: u.uuid });
    t.stream({ type: 'message_stop' });
  }
  turnIndex++;
  const cost = 0.0012 + 0.0003 * turnIndex;
  totalCost += cost;
  const base = {
    duration_ms: Date.now() - started,
    duration_api_ms: Date.now() - started,
    num_turns: 1,
    stop_reason: outcome === 'success' ? 'end_turn' : null,
    session_id: sessionId,
    total_cost_usd: Number(totalCost.toFixed(6)),
    usage: usage(1200 + turnIndex, 85),
    modelUsage: { [model]: { inputTokens: 1200, outputTokens: 85, costUSD: cost, contextWindow: 200000 } },
    permission_denials: [],
    uuid: randomUUID(),
    ...(msg.uuid ? { user_message_uuids: [msg.uuid] } : {}),
  };
  if (outcome === 'success')
    out({ type: 'result', subtype: 'success', is_error: false, result: resultText, ...base });
  else out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], ...base });
  if (!msg.own)
    out({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
      sdk_host_only: true,
      uuid: randomUUID(),
      session_id: sessionId,
    });
  current = null;
  if (lateAskAfterTurn) {
    lateAskAfterTurn = false;
    await sleep(300);
    lateAsk();
  }
  if (closeInputAfterTurn) {
    closeInputAfterTurn = false;
    process.stdin.removeAllListeners('end');
    process.stdin.destroy();
    try {
      fs.closeSync(0); // the host's next write fails with EPIPE
    } catch {
      // already closed
    }
    // Keep running without input, like a wedged process.
    setInterval(() => {}, 60_000);
  }
}

// Main loop: one turn at a time, in order.
void (async () => {
  for (;;) {
    while (queue.length === 0) await new Promise((r) => (wake = r));
    wake = null;
    const msg = queue.shift();
    if (msg.eof) process.exit(0);
    await runTurn(msg);
  }
})();
