#!/usr/bin/env bun
// Scripted stand-in for an Agent Client Protocol (ACP v1) agent such as
// `gemini --acp` or `opencode acp` (see README.md): JSON-RPC 2.0 over stdio,
// one object per line, with "jsonrpc":"2.0". Shapes follow the stable v1
// schema of @agentclientprotocol/sdk 2.8.0; modes/models are shaped like
// Gemini CLI 0.70.0's (legacy `modes`) and OpenCode 1.19.6's (`configOptions`).
// Started as `agent stdio` it plays Grok Build (see GROK below).
// Dependency-free; bun or node.
/* oxlint-disable no-await-in-loop, consistent-return -- a scripted agent streams sequentially; handlers return their reply */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot } from './boot.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('fake-acp 1.0.0\n');
  process.exit(0);
}
boot('fake-acp');

// Grok Build's `--leader` (joining its shared host): one that cannot be joined exits at once.
if (argv.includes('--leader') && process.env.FAKE_ACP_LEADER_FAIL === '1') {
  process.stderr.write('grok: could not connect to the leader daemon (scripted)\n');
  process.exit(1);
}

const speed = Number(process.env.FAKE_SPEED ?? 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));
const home = process.env.FAKE_ACP_HOME || path.join(os.tmpdir(), 'fake-acp-home');
const requireAuth = process.env.FAKE_ACP_REQUIRE_AUTH === '1';
// An agent that can neither load nor resume a session: after a restart it remembers nothing.
const noResume = process.env.FAKE_ACP_NO_RESUME === '1';
// An agent that speaks wandr's conventions (docs/mods.md): says so in `initialize`
// (agentCapabilities._meta.wandr), takes `_wandr/stop_task` and `_wandr/steer`.
const WANDR = process.env.FAKE_ACP_WANDR === '1';
/** The MCP servers each session was opened with (not saved: they carry wandr's token). */
const mcpSeen = new Map();
// Started as `agy acp` (the Antigravity preset): an agent with no mode that approves everything.
const MODES = [
  { id: 'default', name: 'Default', description: 'Prompts for approval' },
  ...(argv[0] === 'acp'
    ? []
    : [
        { id: 'autoEdit', name: 'Auto Edit', description: 'Auto-approves edit tools' },
        { id: 'yolo', name: 'YOLO', description: 'Auto-approves all tools' },
      ]),
  { id: 'plan', name: 'Plan', description: 'Read-only mode' },
];
const MODELS = ['fake-pro', 'fake-flash'];
// Started as `agy acp`: also keeps Antigravity's files (its artifacts and a transcript per
// conversation) under ~/.gemini/antigravity-cli/brain/<session id>, as agy 1.5.18 does.
const AGY = argv[0] === 'acp';
const brainDir = (s) => path.join(os.homedir(), '.gemini/antigravity-cli/brain', s.id);

// Started as `grok agent stdio` (the Grok Build preset) it plays Grok Build 2.0.x as its bundled
// guide (2.0.9, docs/user-guide 15-agent-mode and 04-slash-commands) and the 1.x source
// (github.com/xai-org/grok-build: agent/session_config.rs, handlers/config_option.rs,
// handlers/model_switch.rs, agent/config.rs acp_model_meta) describe it. Each model in `models`
// carries its efforts and context windows in `_meta`; effort is the `reasoning_effort` option
// (category thought_level) with only the levels the model lists, and it is gone for a model
// without any; a window is chosen with session/set_model and `_meta.contextWindow`. A model with
// a fast mode lists it in `_meta.modelOptions` (the 2.0.9 build's ModelOption), and set_model
// turns it on with the model id `<model>[fast=true]` (its `/model` guide). No `modes`, and no
// usage_update.
const GROK = argv[0] === 'agent' && argv.includes('stdio');
// Unified Grok Build's permission modes (always-approve is what `_meta.yoloMode` turns on, auto
// what `_meta.autoMode` does). Its list is a guess from the CLI's mode ids; never captured.
const GROK_MODES = [
  { id: 'default', name: 'Default', description: 'Ask before running tools' },
  { id: 'plan', name: 'Plan', description: 'Read-only: plan first' },
  { id: 'auto', name: 'Auto-review', description: 'Reviews each tool call and runs the safe ones' },
  { id: 'always-approve', name: 'Always approve', description: 'Runs every tool without asking' },
];
const modesOf = () => (GROK ? GROK_MODES : MODES);
/** No asking at all. */
const yolo = (s) => s.mode === 'yolo' || s.mode === 'always-approve';
/** The mode `_meta` opens a session in (unified Grok Build). */
function metaMode(s, meta) {
  if (!GROK || !meta) return;
  s.meta = meta;
  if (meta.yoloMode === true) s.mode = 'always-approve';
  else if (meta.autoMode === true) s.mode = 'auto';
}
const effort = (id, label, isDefault = false) => ({
  id,
  value: id,
  label,
  description: null,
  default: isDefault,
});
const GROK_MODELS = [
  {
    modelId: 'grok-4.6',
    name: 'Grok 4.6',
    description: 'The most capable model',
    efforts: [
      effort('low', 'Low'),
      effort('medium', 'Medium'),
      effort('high', 'High', true),
      effort('xhigh', 'X-High'),
    ],
    window: 256000,
    windows: [256000, 500000],
    fast: true,
  },
  {
    modelId: 'grok-4.5',
    name: 'Grok 4.5',
    efforts: [effort('low', 'Low'), effort('medium', 'Medium', true), effort('high', 'High')],
    window: 256000,
    windows: [256000],
    fast: true,
  },
  { modelId: 'grok-code-fast', name: 'Grok Code Fast', efforts: [], window: 128000, windows: [128000] },
];
const grokModel = (s) => GROK_MODELS.find((m) => m.modelId === s.model) ?? GROK_MODELS[0];
const grokDefaultEffort = (m) => m.efforts.find((e) => e.default)?.id;
/** The window it runs with: the one chosen, while the model offers it, else the model's own. */
const grokWindow = (s) => {
  const m = grokModel(s);
  return s.window !== undefined && (m.windows.includes(s.window) || m.window === s.window)
    ? s.window
    : m.window;
};
/** Fast mode is on: the session's setting, on a model that has one. */
const grokFast = (s) => grokModel(s).fast === true && s.fast === true;
const fastOption = (s) => ({
  id: 'fast',
  label: 'Fast',
  kind: 'boolean',
  values: [
    { value: 'false', label: 'Off' },
    { value: 'true', label: 'On' },
  ],
  currentValue: s.fast === true ? 'true' : 'false',
});
function grokModels(s) {
  return {
    currentModelId: s.model,
    availableModels: GROK_MODELS.map((m) => ({
      modelId: m.modelId,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      _meta: {
        totalContextTokens: m.window,
        agentType: 'grok-build',
        ...(m.efforts.length
          ? {
              supportsReasoningEffort: true,
              reasoningEffort: grokDefaultEffort(m),
              reasoningEfforts: m.efforts,
            }
          : {}),
        ...(m.windows.length > 1 ? { contextWindows: m.windows } : {}),
        ...(m.fast ? { modelOptions: [fastOption(s)] } : {}),
      },
    })),
  };
}
function grokOptions(s) {
  const m = grokModel(s);
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: s.model,
      options: GROK_MODELS.map((x) => ({ value: x.modelId, name: x.name })),
    },
    ...(m.efforts.length
      ? [
          {
            id: 'reasoning_effort',
            name: 'Reasoning Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: s.thought,
            options: m.efforts.map((e) => ({ value: e.id, name: e.label })),
          },
        ]
      : []),
  ];
}
/**
 * A model switch keeps the effort, listed by the new model or not; a model without efforts has
 * none, and one with efforts after such a model starts at its default (model_switch.rs).
 */
function grokSwitch(s, modelId) {
  s.model = modelId;
  const m = grokModel(s);
  if (!m.efforts.length) s.thought = undefined;
  else s.thought ??= grokDefaultEffort(m);
}

// ---------------------------------------------------------------- output
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const result = (id, res) => send({ id, result: res });
const rpcError = (id, code, message, data) =>
  send({ id, error: { code, message, ...(data ? { data } : {}) } });
let nextServerId = 1;
const serverWaiters = new Map();
function request(method, params) {
  const id = `srv-${nextServerId++}`;
  send({ id, method, params });
  return new Promise((resolve) => serverWaiters.set(id, resolve));
}

// ---------------------------------------------------------------- state
let clientCaps = {};
let authenticated = !requireAuth;
/** @type {Map<string, {id: string, cwd: string, mode: string, model: string, title: string, history: any[], updatedAt: string}>} */
const sessions = new Map();
let current = null; // { sessionId, aborted, steps: Set<toolCallId>, detached: Set<toolCallId>, handOver?, work? }
const alwaysAllowed = new Set();

const file = (id) => path.join(home, 'sessions', `${id}.json`);
function save(s) {
  try {
    fs.mkdirSync(path.dirname(file(s.id)), { recursive: true });
    fs.writeFileSync(file(s.id), JSON.stringify(s));
  } catch {
    // ignore
  }
}
function loadStored(id) {
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch {
    return undefined;
  }
}
function listStored() {
  let names = [];
  try {
    names = fs.readdirSync(path.join(home, 'sessions'));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json'))
    .map((n) => loadStored(n.slice(0, -5)))
    .filter(Boolean);
}

function configOptions(s) {
  if (GROK) return grokOptions(s);
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: s.model,
      options: MODELS.map((m) => ({ value: m, name: m })),
    },
    // Like OpenCode's "variant" / Gemini's thinking budget: the spec's thought_level category.
    {
      id: 'thought',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: s.thought ?? 'medium',
      options: THOUGHT_LEVELS.map((t) => ({ value: t.value, name: t.name })),
    },
  ];
}
const THOUGHT_LEVELS = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'deep', name: 'Deep think' },
];
const modesState = (s) => ({ availableModes: modesOf(), currentModeId: s.mode });

/** Send a session/update and keep it for session/load replay. */
function update(s, upd, { keep = true } = {}) {
  send({ method: 'session/update', params: { sessionId: s.id, update: upd } });
  if (keep) s.history.push(upd);
}

// ------------------------------------------------------------- scenarios
class Aborted extends Error {}

function ctx(s) {
  const turn = current;
  const check = () => {
    if (turn.aborted) throw new Aborted();
  };
  let msgN = 0;
  // The agent's own tool calls that are open: the steps this turn is in the middle of.
  const step = (toolCallId, status) => {
    if (toolCallId.includes(':')) return; // a sub-agent's
    if (status === 'pending' || status === 'in_progress') turn.steps.add(toolCallId);
    else if (status !== undefined) {
      turn.steps.delete(toolCallId);
      turn.detached.delete(toolCallId);
    }
  };
  return {
    s,
    check,
    async say(text, kind = 'agent_message_chunk', delay = 40) {
      const messageId = randomUUID();
      msgN++;
      if (kind === 'agent_message_chunk') said.push(text);
      for (const w of text.split(/(?<= )/)) {
        check();
        update(s, { sessionUpdate: kind, messageId, content: { type: 'text', text: w } });
        await sleep(delay);
      }
    },
    tool(toolCallId, fields) {
      step(toolCallId, fields.status);
      update(s, { sessionUpdate: 'tool_call', toolCallId, ...fields });
    },
    toolUpdate(toolCallId, fields) {
      step(toolCallId, fields.status);
      update(s, { sessionUpdate: 'tool_call_update', toolCallId, ...fields });
    },
    /**
     * A command left running in the background (agy's run_command past its
     * WaitMsBeforeAsync): still a step of the turn, a running one, until it ends.
     */
    detach(toolCallId) {
      turn.detached.add(toolCallId);
    },
    /** Ask for permission. Resolves 'allow' | 'always' | 'deny' | 'cancelled'. */
    async permission(toolCall, auto) {
      if (auto) return 'allow';
      const options = [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'proceed_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ];
      const res = await request('session/request_permission', { sessionId: s.id, toolCall, options });
      const outcome = res?.result?.outcome;
      if (!outcome || outcome.outcome === 'cancelled') return 'cancelled';
      return outcome.optionId === 'proceed_always'
        ? 'always'
        : outcome.optionId === 'proceed_once'
          ? 'allow'
          : 'deny';
    },
    get msgN() {
      return msgN;
    },
  };
}

/** One Antigravity artifact written in full (write_file with ArtifactMetadata), on disk too. */
function writeArtifact(c, name, content, meta) {
  const target = path.join(brainDir(c.s), name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  const id = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = { ArtifactMetadata: meta, Content: content, Overwrite: true, Path: target };
  c.tool(id, { name: 'write_file', title: `File ${name}`, kind: 'edit', status: 'in_progress', rawInput });
  c.toolUpdate(id, {
    status: 'completed',
    rawInput,
    content: [{ type: 'diff', path: target, newText: content }],
  });
  return target;
}

/** Plan mode, the way agy does it: an implementation plan artifact, linked from the answer. */
async function writePlan(c) {
  await c.say('I looked at the code. ');
  const target = writeArtifact(
    c,
    'implementation_plan.md',
    '# Fix `add` in math.js\n\n## Proposed Changes\n\n- Return `a + b` instead of `a - b`.\n\n## Verification Plan\n\n- Run `node src/main.js`: it prints 5.\n',
    {
      RequestFeedback: true,
      Summary: 'Fix the subtraction bug in add() and check the output.',
      UserFacing: true,
    },
  );
  await c.say(
    `I've created a short plan in [implementation_plan.md](file://${target}). Let me know if I should proceed.`,
  );
}

/** A task list artifact, then an in-place edit of it: the call carries only the change. */
async function updateTasks(c) {
  const before = '# Tasks\n\n- [ ] Fix add\n- [ ] Run main.js\n';
  const target = writeArtifact(c, 'task.md', before, { Summary: 'What is left to do.', UserFacing: true });
  const after = before.replace('- [ ] Fix add', '- [x] Fix add');
  fs.writeFileSync(target, after);
  const id = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = {
    ArtifactMetadata: { Summary: 'What is left to do.', UserFacing: true },
    TargetFile: target,
    ReplacementChunks: [{ TargetContent: '- [ ] Fix add', ReplacementContent: '- [x] Fix add' }],
  };
  c.tool(id, {
    name: 'replace_file_content',
    title: 'File task.md',
    kind: 'edit',
    status: 'in_progress',
    rawInput,
  });
  c.toolUpdate(id, {
    status: 'completed',
    rawInput,
    content: [{ type: 'diff', path: target, oldText: '- [ ] Fix add', newText: '- [x] Fix add' }],
  });
  await c.say('Fixed add; one task left.');
}

/** agy's run_command result: the output under a header with the times and the exit code. */
async function listFiles(c) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: 'List files' };
  c.tool(id, { name: 'run_command', title: 'ls', kind: 'execute', status: 'in_progress', rawInput });
  const text =
    'Created At: 2026-11-27T23:19:56-06:00\nCompleted At: 2026-11-27T23:19:56-06:00\nCommand exited with code 0.\n\nCommand output:\nREADME.md\r\nsrc\r\n';
  c.toolUpdate(id, {
    status: 'completed',
    rawInput,
    content: [{ type: 'content', content: { type: 'text', text } }],
    rawOutput: { output: text, exit_code: 0 },
  });
  await c.say('Two entries.');
}

/**
 * A sub-agent the way agy 1.5.18 runs one: `invoke_subagent` (Prompt, Role, TypeName)
 * completes at once, the agent says it delegated, then the sub-agent's own calls arrive
 * with ids `<its conversation id>:<call id>`, and the agent reports when it is done.
 */
async function delegate(c) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = {
    Prompt: 'List the files in src and say what each does.',
    Role: 'Source Code Explorer',
    TypeName: 'research',
  };
  c.tool(id, {
    name: 'invoke_subagent',
    title: 'Run invoke_subagent',
    kind: 'other',
    status: 'in_progress',
    rawInput,
  });
  c.toolUpdate(id, { name: 'invoke_subagent', status: 'completed', rawInput });
  await c.say('I have delegated that to a research subagent. ');
  const sub = randomUUID();
  c.s.lastSub = sub;
  for (const [cmd, out] of [
    ['ls src', 'main.js\r\nmath.js\r\n'],
    ['head -3 src/math.js', 'export function add(a, b) {\r\n'],
  ]) {
    const call = `${sub}:call_${randomUUID().slice(0, 8)}`;
    const input = { CommandLine: cmd, WaitMsBeforeAsync: 5000, toolSummary: cmd };
    c.tool(call, {
      name: 'run_command',
      title: cmd,
      kind: 'execute',
      status: 'in_progress',
      rawInput: input,
    });
    await sleep(1500);
    c.check();
    const text = `Created At: now\nCompleted At: now\nCommand exited with code 0.\n\nCommand output:\n${out}`;
    c.toolUpdate(call, {
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
      rawOutput: { output: text, exit_code: 0 },
    });
  }
  await c.say('The subagent found main.js and math.js.');
}

/**
 * A sub-agent left working in the background, the way agy 1.5.18 does it: the agent says
 * it started one and is done, but its session/prompt stays open while the sub-agent
 * works, and is answered when the sub-agent finishes or as soon as the next prompt comes
 * in (seen with the real agy).
 */
async function background(c) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = { Prompt: 'Run sleep 6 and report back.', Role: 'Background Worker', TypeName: 'self' };
  c.tool(id, {
    name: 'invoke_subagent',
    title: 'Run invoke_subagent',
    kind: 'other',
    status: 'in_progress',
    rawInput,
  });
  c.toolUpdate(id, { name: 'invoke_subagent', status: 'completed', rawInput });
  await c.say('Started a background worker.');
  worker(c.s, 6);
}

/** A sub-agent at work in the background for `secs` seconds: one `sleep` of its own. */
function worker(s, secs) {
  job('agent', async (stopped) => {
    const call = `${randomUUID()}:call_${randomUUID().slice(0, 8)}`;
    const input = { CommandLine: `sleep ${secs}`, toolSummary: `sleep ${secs}` };
    update(s, {
      sessionUpdate: 'tool_call',
      toolCallId: call,
      title: `sleep ${secs}`,
      kind: 'execute',
      status: 'in_progress',
      rawInput: input,
    });
    const killed = await Promise.race([sleep(secs * 1000).then(() => false), stopped]);
    update(s, {
      sessionUpdate: 'tool_call_update',
      toolCallId: call,
      status: killed ? 'failed' : 'completed',
      rawOutput: { output: '', exit_code: killed ? 130 : 0 },
    });
    if (!killed)
      update(s, {
        sessionUpdate: 'agent_message_chunk',
        messageId: randomUUID(),
        content: { type: 'text', text: 'The background worker finished.' },
      });
  });
}

/** agy's manage_subagents: list them, then kill_all, which ends the worker. */
async function stopSubagents(c) {
  for (const Action of ['list', 'kill_all']) {
    const id = `call_${randomUUID().slice(0, 8)}`;
    const rawInput = { Action };
    c.tool(id, {
      name: 'manage_subagents',
      title: 'Run manage_subagents',
      kind: 'other',
      status: 'in_progress',
      rawInput,
    });
    if (Action === 'kill_all') for (const j of jobs) if (j.kind === 'agent') j.stop();
    await sleep(200);
    c.toolUpdate(id, { name: 'manage_subagents', status: 'completed', rawInput });
  }
  await c.say('Stopped the worker.');
}

// ------------------------------------------- wandr's conventions (docs/mods.md)

/** The MCP servers the session was opened with: their names, commands, and their env's names. */
async function mcpServers(c) {
  const seen = (mcpSeen.get(c.s.id) ?? []).map((m) => ({
    name: m.name,
    command: path.basename(String(m.command)),
    args: m.args?.length ?? 0,
    env: (m.env ?? []).map((e) => e.name),
  }));
  await c.say(`MCP servers: ${JSON.stringify(seen)}`);
}

/**
 * A command in a client terminal that is over before the call names its terminal: what it
 * printed comes only from the client's record of it. The call ends with no output of its own.
 */
async function fastTerminal(c) {
  if (!clientCaps.terminal) {
    await c.say('This client has no terminals.');
    return;
  }
  const id = `call_${randomUUID().slice(0, 8)}`;
  c.tool(id, { title: 'printf', kind: 'execute', status: 'in_progress', rawInput: { command: 'printf' } });
  const command = "printf 'early bird été\\n'; exit 3";
  const t = await request('terminal/create', { sessionId: c.s.id, command, cwd: c.s.cwd });
  const terminalId = t.result.terminalId;
  const exit = await request('terminal/wait_for_exit', { sessionId: c.s.id, terminalId });
  c.toolUpdate(id, { status: 'in_progress', content: [{ type: 'terminal', terminalId }] });
  await request('terminal/release', { sessionId: c.s.id, terminalId });
  c.toolUpdate(id, { status: exit.result.exitCode === 0 ? 'completed' : 'failed' });
  await c.say(`The command exited with ${exit.result.exitCode}.`);
}

/** Calls it stops alone when asked (`_wandr/stop_task`), by toolCallId. */
const stoppable = new Map();

/**
 * A watcher at work in the background whose toolCallId is a long signature (as some models
 * make them), marked `background` and `stoppable`: it runs until `_wandr/stop_task` (or 30 s).
 */
async function longCallId(c) {
  const id = `sig_${'Zx9'.repeat(100)}_${randomUUID()}`;
  const meta = { wandr: { background: true, stoppable: true } };
  c.tool(id, {
    title: 'watch the build',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { command: 'watch the build' },
    _meta: meta,
  });
  c.detach(id);
  const s = c.s;
  const j = job('command', async (stopped) => {
    const killed = await Promise.race([sleep(30_000).then(() => false), stopped]);
    stoppable.delete(id);
    c.toolUpdate(id, {
      status: killed ? 'failed' : 'completed',
      rawOutput: { output: killed ? 'Stopped on request.' : 'Build watched.' },
      _meta: meta,
    });
    update(s, {
      sessionUpdate: 'agent_message_chunk',
      messageId: randomUUID(),
      content: { type: 'text', text: killed ? 'The watcher stopped.' : 'The watcher is done.' },
    });
  });
  stoppable.set(id, j);
  await c.say('Watching the build in the background.');
}

/**
 * A helper (`_meta.wandr.role: "subagent"`) whose calls and messages say whose they are
 * (`_meta.wandr.parentToolCallId`; its message the same at the top of `_meta`). Its call ends
 * with no output: its last message is its report.
 */
async function nestedHelper(c) {
  const task = `call_${randomUUID().slice(0, 8)}`;
  c.tool(task, {
    title: 'Research the parser',
    kind: 'other',
    status: 'in_progress',
    rawInput: { description: 'Research the parser', prompt: 'Find why the parser drops rows.' },
    _meta: { wandr: { role: 'subagent' } },
  });
  const child = `call_${randomUUID().slice(0, 8)}`;
  const own = { wandr: { parentToolCallId: task } };
  c.tool(child, {
    title: 'grep timezone src',
    kind: 'search',
    status: 'in_progress',
    rawInput: { pattern: 'timezone' },
    _meta: own,
  });
  await sleep(300);
  c.toolUpdate(child, { status: 'completed', rawOutput: { output: 'src/parse.js:12' }, _meta: own });
  const messageId = randomUUID();
  for (const w of ['The parser ', 'drops rows ', 'with a timezone.'])
    update(c.s, {
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text: w },
      _meta: { parentToolCallId: task },
    });
  await sleep(200);
  c.toolUpdate(task, { status: 'completed' });
  await c.say('The helper is done.');
}

/**
 * Slow work in steps; a message steered into it (`_wandr/steer`) is taken between two
 * steps, said back, and the turn goes on.
 */
async function workSlowly(c) {
  for (let n = 1; n <= 4; n++) {
    await c.say(`Step ${n} done. `);
    await sleep(1000);
    for (const text of current?.steered?.splice(0) ?? []) await c.say(`Noted: ${text}. `);
  }
  await c.say('All steps done.');
}

/** `_wandr/steer`: a message for the turn that runs, answered once it is taken. */
async function steer(id, params) {
  if (!WANDR) return rpcError(id, -32601, 'Method not found: _wandr/steer');
  const turn = current;
  if (!turn || turn.sessionId !== params.sessionId) return rpcError(id, -32000, 'No turn is running');
  const text = (params.prompt ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('');
  turn.steered ??= [];
  turn.steered.push(text);
  // Taken at the next step: answered then (the fake answers at once).
  return result(id, {});
}

/**
 * agy waking the sub-agent of an earlier turn (`delegate`, its conversation id kept in the
 * session): one more call under its prefix.
 */
async function askHelperAgain(c) {
  const sub = c.s.lastSub;
  if (sub === undefined) {
    await c.say('There is no helper to ask.');
    return;
  }
  const call = `${sub}:call_${randomUUID().slice(0, 8)}`;
  c.tool(call, { name: 'run_command', title: 'ls test', kind: 'execute', status: 'in_progress' });
  await sleep(300);
  c.toolUpdate(call, { status: 'completed', rawOutput: { output: 'math.test.js', exit_code: 0 } });
  await c.say('The helper looked again.');
}

/**
 * Sub-agents and commands at work in the background: every turn waits for them (as agy's
 * do). As agy (since 1.5.10), session/cancel stops them all.
 */
const jobs = new Set();

/** Starts background work; `run(stopped)` works until it is done or `stopped` resolves. */
function job(kind, run) {
  const { promise: stopped, resolve } = Promise.withResolvers();
  const j = { kind, stop: () => resolve(true) };
  j.done = run(stopped).finally(() => jobs.delete(j));
  jobs.add(j);
  return j;
}

/** Resolves when all background work is over; null when there is none. */
const backgroundWork = () => (jobs.size === 0 ? null : Promise.all([...jobs].map((j) => j.done)));

/**
 * A command left running in the background, the way agy 1.5.18 runs one: `run_command`
 * with `WaitMsBeforeAsync` stays in_progress, with no output, until the command ends; the
 * agent says it started it meanwhile. The output goes to
 * brain/<session>/.system_generated/tasks/task-<n>.log as it comes.
 */
async function backgroundCommand(c) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  const cmd = 'for i in 1 2 3; do echo tick $i; sleep 2; done';
  const input = { CommandLine: cmd, WaitMsBeforeAsync: 500, toolSummary: 'Tick loop' };
  c.tool(id, { name: 'run_command', title: cmd, kind: 'execute', status: 'in_progress', rawInput: input });
  const log = path.join(brainDir(c.s), '.system_generated/tasks/task-2.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, 'tick 1\n');
  await sleep(600);
  c.detach(id);
  await c.say('Started the tick loop in the background.');
  tickLoop(c, id, log, [2500, 2500, 4000]);
}

/** A command at work in the background: a tick in its log after each wait but the last, then its report. */
function tickLoop(c, id, log, waits) {
  job('command', async (stopped) => {
    let n = 1;
    for (const [i, ms] of waits.entries()) {
      if (await Promise.race([sleep(ms).then(() => false), stopped])) {
        c.toolUpdate(id, {
          name: 'run_command',
          status: 'failed',
          rawOutput: { output: 'Command was canceled.', exit_code: 130 },
        });
        return;
      }
      if (i === waits.length - 1) break;
      n += 1;
      fs.appendFileSync(log, `tick ${n}\n`);
    }
    const ticks = Array.from({ length: n }, (_, i) => `tick ${i + 1}\r\n`).join('');
    const text = `Command exited with code 0.\n\nCommand output:\n${ticks}`;
    c.toolUpdate(id, {
      name: 'run_command',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
      rawOutput: { output: text, exit_code: 0 },
    });
  });
}

/**
 * agy with work of its own and helpers: a sub-agent and a command left running in the
 * background (~20 s each), then a step of its own (`sleep 6`, a prompt sent meanwhile waits
 * for it), then it says it is done and the turn stays open for the helpers.
 */
async function helpersAndAStep(c) {
  const sub = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = { Prompt: 'Watch the logs.', Role: 'Log Watcher', TypeName: 'self' };
  c.tool(sub, {
    name: 'invoke_subagent',
    title: 'Run invoke_subagent',
    kind: 'other',
    status: 'in_progress',
    rawInput,
  });
  c.toolUpdate(sub, { name: 'invoke_subagent', status: 'completed', rawInput });
  worker(c.s, 20);
  const id = `call_${randomUUID().slice(0, 8)}`;
  const cmd = 'npm run watch';
  const input = { CommandLine: cmd, WaitMsBeforeAsync: 500, toolSummary: 'Watch' };
  c.tool(id, { name: 'run_command', title: cmd, kind: 'execute', status: 'in_progress', rawInput: input });
  const log = path.join(brainDir(c.s), '.system_generated/tasks/task-3.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, 'tick 1\n');
  await sleep(600);
  c.detach(id);
  tickLoop(c, id, log, [3000, 3000, 3000]);
  await c.say('Started a log watcher and the watch command. Now checking the build myself.');
  const step = `call_${randomUUID().slice(0, 8)}`;
  const stepInput = { CommandLine: 'sleep 6', toolSummary: 'Build' };
  c.tool(step, {
    name: 'run_command',
    title: 'sleep 6',
    kind: 'execute',
    status: 'in_progress',
    rawInput: stepInput,
  });
  await sleep(6000);
  c.check();
  c.toolUpdate(step, {
    name: 'run_command',
    status: 'completed',
    rawOutput: { output: 'Command exited with code 0.', exit_code: 0 },
  });
  await c.say('The build is fine.');
}

/**
 * A command in a terminal the client runs (`terminal/create`), left running: the call stays
 * in_progress, the agent says it started it, and the turn waits for its exit, as any
 * background work. Killed by the client, it fails with the signal.
 */
async function terminalInBackground(c) {
  if (!clientCaps.terminal) {
    await c.say('This client has no terminals.');
    return;
  }
  const id = `call_${randomUUID().slice(0, 8)}`;
  const command = 'while true; do echo serving; sleep 1; done';
  // Marked as work that goes on in the background (wandr's `_meta.wandr.background`).
  const meta = { wandr: { background: true } };
  c.tool(id, { title: 'serve', kind: 'execute', status: 'in_progress', rawInput: { command }, _meta: meta });
  const t = await request('terminal/create', { sessionId: c.s.id, command, cwd: c.s.cwd });
  const terminalId = t.result.terminalId;
  c.toolUpdate(id, { status: 'in_progress', content: [{ type: 'terminal', terminalId }], _meta: meta });
  c.detach(id);
  await c.say('Started the server in a terminal.');
  const s = c.s;
  job('command', async () => {
    const exit = await request('terminal/wait_for_exit', { sessionId: s.id, terminalId });
    await request('terminal/release', { sessionId: s.id, terminalId });
    const code = exit.result?.exitCode;
    c.toolUpdate(id, {
      status: code === 0 ? 'completed' : 'failed',
      rawOutput: { exitCode: code ?? null, signal: exit.result?.signal ?? null },
    });
    update(s, {
      sessionUpdate: 'agent_message_chunk',
      messageId: randomUUID(),
      content: { type: 'text', text: `The server stopped (${exit.result?.signal ?? `exit ${code}`}).` },
    });
  });
}

/**
 * An agent that wakes itself (agy 1.5.18 with a `sleep` left in the background): it says it
 * will check back, starts the wait, and when the wait ends checks again, for ~20 s, all in
 * one session/prompt. A prompt that comes in between two steps is taken up; one that comes in
 * during a wait breaks the turn it starts (see EXECUTOR_ERROR).
 */
async function keepChecking(c) {
  const me = current;
  for (let n = 1; n <= 10; n++) {
    await c.say(`Check ${n}: all good. I will check back in 2 seconds.`);
    // agy reports how full the context is after each model call, turn or not.
    update(c.s, { sessionUpdate: 'usage_update', used: 20000 * n, size: 100000 }, { keep: false });
    const id = `call_${randomUUID().slice(0, 8)}`;
    const rawInput = { CommandLine: 'sleep 2', WaitMsBeforeAsync: 500, toolSummary: 'Wait' };
    c.tool(id, { name: 'run_command', title: 'sleep 2', kind: 'execute', status: 'in_progress', rawInput });
    await sleep(2000);
    const text = 'Command exited with code 0.\n\nCommand output:\n';
    c.toolUpdate(id, { name: 'run_command', status: 'completed', rawOutput: { output: text, exit_code: 0 } });
    // A new message: the agent turns to it.
    if (current !== me) return;
    c.check();
  }
  await c.say('Done checking.');
}

/** agy's transcript of the conversation (what "All chats" searches). */
function logTranscript(s, type, content) {
  if (!AGY) return;
  const target = path.join(brainDir(s), '.system_generated/logs/transcript.jsonl');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const line = {
    type,
    source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
    created_at: new Date().toISOString(),
    content,
  };
  fs.appendFileSync(target, `${JSON.stringify(line)}\n`);
}

let said = [];

async function runTests(c, text = '') {
  await c.say('I will run the test suite. ');
  const id = `call_${randomUUID().slice(0, 8)}`;
  const toolCall = {
    toolCallId: id,
    title: 'npm test',
    kind: 'execute',
    status: 'pending',
    rawInput: { command: 'npm test', description: 'Run the tests' },
  };
  c.tool(id, toolCall);
  // "…asking anyway": an agent that asks whatever mode it is in (as a Grok that ignores
  // _meta.yoloMode would).
  const auto = !/asking anyway/i.test(text) && (yolo(c.s) || alwaysAllowed.has('execute'));
  const answer = await c.permission(toolCall, auto);
  c.check();
  if (answer === 'cancelled') throw new Aborted();
  if (answer === 'deny') {
    c.toolUpdate(id, {
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'Rejected by the user' } }],
    });
    await c.say('Okay, I will not run the tests.');
    return;
  }
  if (answer === 'always') alwaysAllowed.add('execute');
  c.toolUpdate(id, { status: 'in_progress' });
  await sleep(300);
  c.check();
  const out =
    '> fake@1.0.0 test\n> node --test\n\n✔ adds numbers (1.2ms)\n✔ parses input (0.8ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0\n';
  c.toolUpdate(id, {
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: out } }],
    rawOutput: { output: out, exitCode: 0 },
  });
  await c.say('All tests pass:\n\n| suite | passed | failed |\n| --- | --- | --- |\n| unit | 2 | 0 |\n');
}

async function failing(c) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  c.tool(id, {
    title: 'ls ./does-not-exist',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { command: 'ls ./does-not-exist' },
  });
  await sleep(200);
  const out = "ls: cannot access './does-not-exist': No such file or directory\n";
  c.toolUpdate(id, {
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: out } }],
    rawOutput: { output: out, exitCode: 2 },
  });
  await c.say('That folder does not exist.');
}

async function editFile(c) {
  const target = path.join(c.s.cwd, 'notes.md');
  let oldText = null;
  if (clientCaps.fs?.readTextFile) {
    const r = await request('fs/read_text_file', { sessionId: c.s.id, path: target });
    if (r.result) oldText = r.result.content;
  } else if (fs.existsSync(target)) oldText = fs.readFileSync(target, 'utf8');
  const newText =
    oldText === null
      ? '# Notes\n\nhello world\n'
      : `${oldText.replace('hello world', 'hello wandr')}one more line\n`;
  const id = `call_${randomUUID().slice(0, 8)}`;
  const toolCall = {
    toolCallId: id,
    title: oldText === null ? 'Write notes.md' : 'Edit notes.md',
    kind: 'edit',
    status: 'pending',
    locations: [{ path: target }],
    content: [{ type: 'diff', path: target, oldText, newText }],
    rawInput: { file_path: target },
  };
  c.tool(id, toolCall);
  const auto = yolo(c.s) || c.s.mode === 'autoEdit' || alwaysAllowed.has('edit');
  const answer = await c.permission(toolCall, auto);
  c.check();
  if (answer === 'cancelled') throw new Aborted();
  if (answer === 'deny') {
    c.toolUpdate(id, { status: 'failed' });
    await c.say('Okay, I left the file alone.');
    return;
  }
  if (answer === 'always') alwaysAllowed.add('edit');
  c.toolUpdate(id, { status: 'in_progress' });
  if (clientCaps.fs?.writeTextFile) {
    const w = await request('fs/write_text_file', { sessionId: c.s.id, path: target, content: newText });
    if (w.error) {
      c.toolUpdate(id, {
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: w.error.message } }],
      });
      await c.say(`The write failed: ${w.error.message}`);
      return;
    }
  } else fs.writeFileSync(target, newText);
  c.toolUpdate(id, { status: 'completed' });
  await c.say(oldText === null ? 'Created `notes.md`.' : 'Updated `notes.md`.');
}

async function readOutside(c) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  c.tool(id, {
    title: 'Read /etc/hostname',
    kind: 'read',
    status: 'in_progress',
    locations: [{ path: '/etc/hostname' }],
  });
  const r = await request('fs/read_text_file', { sessionId: c.s.id, path: '/etc/hostname' });
  const text = r.error ? `Error: ${r.error.message}` : r.result.content;
  c.toolUpdate(id, {
    status: r.error ? 'failed' : 'completed',
    content: [{ type: 'content', content: { type: 'text', text } }],
  });
  await c.say(r.error ? 'The client refused to read that file.' : 'Read it.');
}

async function terminal(c) {
  if (!clientCaps.terminal) {
    await c.say('This client has no terminals.');
    return;
  }
  const id = `call_${randomUUID().slice(0, 8)}`;
  const toolCall = {
    toolCallId: id,
    title: 'echo hello && ls',
    kind: 'execute',
    status: 'pending',
    rawInput: { command: 'echo hello from a terminal && ls' },
  };
  c.tool(id, toolCall);
  const answer = await c.permission(toolCall, yolo(c.s) || alwaysAllowed.has('execute'));
  c.check();
  if (answer === 'cancelled') throw new Aborted();
  if (answer === 'deny') {
    c.toolUpdate(id, { status: 'failed' });
    return;
  }
  const t = await request('terminal/create', {
    sessionId: c.s.id,
    command: 'echo hello from a terminal && sleep 0.3 && ls',
    cwd: c.s.cwd,
  });
  const terminalId = t.result.terminalId;
  c.toolUpdate(id, { status: 'in_progress', content: [{ type: 'terminal', terminalId }] });
  const exit = await request('terminal/wait_for_exit', { sessionId: c.s.id, terminalId });
  const out = await request('terminal/output', { sessionId: c.s.id, terminalId });
  await request('terminal/release', { sessionId: c.s.id, terminalId });
  c.toolUpdate(id, {
    status: exit.result.exitCode === 0 ? 'completed' : 'failed',
    rawOutput: { output: out.result.output, exitCode: exit.result.exitCode },
  });
  await c.say(`The command exited with ${exit.result.exitCode}.`);
}

async function plan(c) {
  const steps = ['Read the code', 'Make the change', 'Run the tests'];
  for (let i = 0; i <= steps.length; i++) {
    c.check();
    update(c.s, {
      sessionUpdate: 'plan',
      entries: steps.map((content, j) => ({
        content,
        priority: 'medium',
        status: j < i ? 'completed' : j === i ? 'in_progress' : 'pending',
      })),
    });
    await sleep(500);
  }
  await c.say('Done with the plan.');
}

async function search(c) {
  const a = `call_${randomUUID().slice(0, 8)}`;
  c.tool(a, {
    title: "grep 'TODO'",
    kind: 'search',
    status: 'in_progress',
    rawInput: { pattern: 'TODO', path: c.s.cwd },
  });
  await sleep(150);
  c.toolUpdate(a, {
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'src/app.ts:3: // TODO' } }],
  });
  const b = `call_${randomUUID().slice(0, 8)}`;
  c.tool(b, {
    title: 'https://example.com/docs',
    kind: 'fetch',
    status: 'in_progress',
    rawInput: { url: 'https://example.com/docs' },
  });
  await sleep(150);
  c.toolUpdate(b, {
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'Example docs' } }],
  });
  const t = `call_${randomUUID().slice(0, 8)}`;
  c.tool(t, { title: 'Weighing options', kind: 'think', status: 'completed' });
  await c.say('Found one TODO.');
}

// The process stops reading stdin after this prompt but keeps running (a wedged agent).
let closeInputAfterTurn = false;
// A permission request that arrives after the prompt ended.
let lateAskAfterTurn = false;
let lateDecision = 'none';

async function lateAsk(s) {
  const res = await request('session/request_permission', {
    sessionId: s.id,
    toolCall: {
      toolCallId: `call_${randomUUID().slice(0, 8)}`,
      title: 'git fetch',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'git fetch' },
    },
    options: [
      { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const o = res?.result?.outcome;
  lateDecision = o?.outcome === 'selected' ? o.optionId : (o?.outcome ?? 'error');
}

/** Antigravity-style question: a generic tool call plus a form elicitation that names it. */
async function askMe(c) {
  if (!clientCaps.elicitation?.form) {
    await c.say('Which color should I use, blue or red?');
    return;
  }
  const id = `call_${randomUUID().slice(0, 8)}`;
  c.tool(id, { title: 'Run ask_question', kind: 'other', status: 'in_progress', rawInput: {} });
  const answer = await request('elicitation/create', {
    sessionId: c.s.id,
    toolCallId: id,
    mode: 'form',
    message: 'The agent has a question.',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: 'Which color?',
          oneOf: [
            { const: '1', title: '(Recommended) Blue' },
            { const: '2', title: 'Red' },
          ],
        },
        q1_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: Which color?',
        },
        q2: {
          type: 'array',
          title: 'Which platforms?',
          items: {
            anyOf: [
              { const: 'ios', title: 'iOS' },
              { const: 'android', title: 'Android' },
              { const: 'web', title: 'Web' },
            ],
          },
        },
        q3: {
          type: 'string',
          title: 'Which license?',
          oneOf: [
            { const: 'mit', title: 'MIT' },
            { const: 'apache', title: 'Apache-2.0' },
          ],
        },
        q3_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: Which license?',
        },
      },
    },
  });
  const r = answer.result ?? {};
  c.toolUpdate(id, {
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(r) } }],
  });
  if (r.action !== 'accept') {
    await c.say(`No answer (${r.action ?? 'error'}).`);
    return;
  }
  await c.say(`Received: ${JSON.stringify(r.content)}`);
}

// ------------------------------------------------- unified Grok Build 2.0.x
// What a run of the real 2.0.7 showed (see packages/daemon/src/agents/acp/grok.ts): tool calls
// without a top-level `name` (it is in `_meta["x.ai/tool"]` or `rawInput._toolName`), sub-agents
// that work in sessions of their own after the turn that started them ended, questions and plans
// as requests of its own, background shells announced with `x.ai/task_*`, turns it starts by
// itself, `_meta.yoloMode` / `autoMode` on a session. The payloads of its own requests and
// notifications were not captured: these are the shapes wandr reads (guesses, see the README).

/** Work going on after its turn ended (sub-agents, shells, reminders): a cancel stops it. */
const grokWork = new Set();

/** Runs `run(stopped)` in the background, outside any turn. */
function grokJob(run) {
  const { promise: stopped, resolve } = Promise.withResolvers();
  const j = { stop: () => resolve(true) };
  grokWork.add(j);
  void run(stopped).finally(() => grokWork.delete(j));
}

const note = (method, params) => send({ method, params });
/** An update of a sub-agent's session; kept in the parent's history, for session/load to replay. */
/**
 * @param {string} sid
 * @param {object} upd
 * @param {string} [via]
 * @param {{ history: object[] }} [parent] the session whose history keeps it
 */
function childUpdate(sid, upd, via, parent) {
  note(via ?? 'session/update', { sessionId: sid, update: upd });
  if (parent) {
    parent.history.push({ ...upd, childSessionId: sid });
    save(parent);
  }
}
const grokOptions3 = [
  { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
];
const grokYolo = (s) => s.mode === 'always-approve';

/**
 * A sub-agent in the background, the way unified Grok runs one: a call with only `rawInput`
 * (`prompt`, `description`, `run_in_background`, `model`) that completes at once with its
 * subagent_id, then the sub-agent's own session at work after the turn ended. It asks about a
 * command in its session, and about another under the parent's session id (that call is never
 * reported again); then it is done, and the parent wakes on that news with a turn of its own.
 */
async function grokSubagent(c, text = '') {
  const s = c.s;
  // A sub-agent whose news of its end carries no result: its last message is its report.
  const quiet = /quiet/i.test(text);
  const id = `call_${randomUUID().slice(0, 8)}`;
  const subId = randomUUID();
  const childSid = `child_${randomUUID().slice(0, 8)}`;
  const rawInput = {
    prompt: 'List the files in src and read the README.',
    description: 'Explore the repo',
    run_in_background: true,
    model: 'grok-4.6',
  };
  c.tool(id, { title: 'task', kind: 'other', status: 'pending', rawInput });
  c.toolUpdate(id, {
    status: 'completed',
    content: [
      {
        type: 'content',
        content: { type: 'text', text: `Subagent started in background.\nsubagent_id: ${subId}` },
      },
    ],
  });
  await c.say('I started a subagent to explore the repo.');
  grokJob(async (stopped) => {
    const halt = () => Promise.race([stopped, sleep(0).then(() => false)]);
    await sleep(400);
    note('x.ai/session_notification', {
      sessionId: s.id,
      notification: {
        type: 'subagent_started',
        subagentId: subId,
        childSessionId: childSid,
        parentToolCallId: id,
      },
    });
    // Its brief, as the first message of its session.
    childUpdate(
      childSid,
      {
        sessionUpdate: 'user_message_chunk',
        messageId: randomUUID(),
        content: { type: 'text', text: rawInput.prompt },
      },
      'session/update',
      s,
    );
    // A command in its own session, asked about there.
    const a = `call_${randomUUID().slice(0, 8)}`;
    const callA = {
      toolCallId: a,
      title: 'ls src',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'ls src' },
    };
    childUpdate(childSid, { sessionUpdate: 'tool_call', ...callA }, 'x.ai/session/update', s);
    const okA = grokYolo(s)
      ? true
      : (
          await request('session/request_permission', {
            sessionId: childSid,
            toolCall: callA,
            options: grokOptions3,
          })
        )?.result?.outcome?.optionId?.startsWith('allow');
    if (await halt()) return;
    childUpdate(
      childSid,
      { sessionUpdate: 'tool_call_update', toolCallId: a, status: 'in_progress' },
      undefined,
      s,
    );
    await sleep(300);
    childUpdate(
      childSid,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: a,
        status: okA ? 'completed' : 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: okA ? 'main.js\nmath.js\n' : 'Rejected' } },
        ],
      },
      undefined,
      s,
    );
    // One asked about under the parent's id, for a call nobody reports: nothing ends it.
    if (!grokYolo(s)) {
      const b = `call_${randomUUID().slice(0, 8)}`;
      await request('session/request_permission', {
        sessionId: s.id,
        toolCall: {
          toolCallId: b,
          title: 'cat README.md',
          kind: 'execute',
          status: 'pending',
          rawInput: { command: 'cat README.md' },
        },
        options: grokOptions3,
      });
      if (await halt()) return;
    }
    const messageId = randomUUID();
    for (const w of ['Found ', 'main.js ', 'and ', 'math.js.'])
      childUpdate(
        childSid,
        { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: w } },
        undefined,
        s,
      );
    if (await Promise.race([stopped, sleep(1500).then(() => false)])) return;
    note('x.ai/session_notification', {
      sessionId: s.id,
      notification: {
        type: 'subagent_completed',
        subagentId: subId,
        status: 'completed',
        ...(quiet ? {} : { result: 'src has main.js and math.js.' }),
      },
    });
    await grokWake(
      s,
      `<system-reminder>Subagent ${subId} completed.</system-reminder>`,
      'The subagent found main.js and math.js.',
    );
  });
}

/** A turn it starts by itself: the news it woke on (hidden from the scrollback), then its answer. */
async function grokWake(s, news, answer, extra) {
  await sleep(200);
  update(s, {
    sessionUpdate: 'user_message_chunk',
    messageId: randomUUID(),
    content: { type: 'text', text: news },
    _meta: { hideFromScrollback: true },
  });
  if (extra) await extra();
  const messageId = randomUUID();
  for (const w of answer.split(/(?<= )/)) {
    update(s, { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: w } });
    await sleep(40);
  }
  s.updatedAt = new Date().toISOString();
  save(s);
}

/** A question: `x.ai/ask_user_question` to a client that says it shows them, else (or `cursor`) `cursor/ask_question`. */
async function grokAsk(c, how) {
  const id = `call_${randomUUID().slice(0, 8)}`;
  c.tool(id, {
    title: 'Ask a question',
    kind: 'other',
    status: 'in_progress',
    rawInput: { _toolName: 'askQuestion' },
  });
  const xai = how !== 'cursor' && clientCaps['_meta']?.askUserQuestion === true;
  // As Grok Build sends it: an ACP extension method, with the leading underscore.
  const method = xai ? '_x.ai/ask_user_question' : 'cursor/ask_question';
  const res = xai
    ? await request(method, {
        sessionId: c.s.id,
        toolCallId: id,
        questions: [
          {
            question: 'Which color?',
            header: 'Color',
            options: [{ label: 'Blue', description: 'Calm' }, { label: 'Red' }],
            multiSelect: null,
          },
          {
            question: 'Which platforms?',
            header: 'Platforms',
            options: [{ label: 'iOS' }, { label: 'Android' }, { label: 'Web' }],
            multiSelect: true,
          },
        ],
      })
    : await request(method, {
        sessionId: c.s.id,
        toolCallId: id,
        title: 'A few questions',
        questions: [
          {
            id: 'color',
            prompt: 'Which color?',
            options: [
              { id: 'blue', label: 'Blue' },
              { id: 'red', label: 'Red' },
            ],
            allowMultiple: false,
          },
          {
            id: 'platforms',
            prompt: 'Which platforms?',
            options: [
              { id: 'ios', label: 'iOS' },
              { id: 'android', label: 'Android' },
              { id: 'web', label: 'Web' },
            ],
            allowMultiple: true,
          },
        ],
      });
  c.toolUpdate(id, { status: 'completed' });
  if (res.error) {
    await c.say(`Failed to reach the client for user question: ${res.error.message}`);
    return;
  }
  // Grok reads only these outcomes, and answers that are a label or a list of labels; it
  // takes anything else as declined.
  const r = res.result ?? {};
  const answers = Object.values(r.answers ?? {});
  const takes =
    !xai ||
    (r.outcome === 'cancelled' && r.answers === undefined) ||
    (['accepted', 'chat_about_this', 'skip_interview'].includes(r.outcome) &&
      answers.every(
        (v) => typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string')),
      ));
  if (!takes) {
    await c.say('User declined to answer the questions.');
    return;
  }
  await c.say(`Received (${method}): ${JSON.stringify(res.result)}`);
}

/** A plan to approve: `x.ai/exit_plan_mode`, or (`cursor`) `cursor/create_plan`. */
async function grokPlan(c, how) {
  await c.say('Here is my plan. ');
  const id = `call_${randomUUID().slice(0, 8)}`;
  c.tool(id, {
    title: 'Create plan',
    kind: 'other',
    status: 'in_progress',
    rawInput: { _toolName: 'createPlan' },
  });
  const text = '# Fix add\n\n1. Return `a + b` instead of `a - b`.\n2. Run the tests.';
  const cursor = how === 'cursor';
  const res = cursor
    ? await request('cursor/create_plan', {
        sessionId: c.s.id,
        toolCallId: id,
        name: 'Fix add',
        overview: 'Fix the subtraction bug in add().',
        plan: text,
        todos: [
          { id: '1', content: 'Return a + b' },
          { id: '2', content: 'Run the tests' },
        ],
      })
    : await request('x.ai/exit_plan_mode', { sessionId: c.s.id, toolCallId: id, plan: text });
  c.toolUpdate(id, { status: 'completed' });
  const r = res.result ?? {};
  const approved = cursor ? r.outcome?.outcome === 'accepted' : r.approved === true;
  const feedback = cursor ? r.outcome?.reason : r.feedback;
  await c.say(
    res.error
      ? `No answer: ${res.error.message}`
      : approved
        ? 'Plan approved; starting.'
        : `Revising the plan${feedback ? `: ${feedback}` : ''}.`,
  );
}

/** updateTodos three times: the whole list, then two updates of some of it (`merge`, no text). */
async function grokTodos(c) {
  const lists = [
    {
      todos: [
        { id: '1', content: 'Read the code', status: 'TODO_STATUS_IN_PROGRESS' },
        { id: '2', content: 'Fix add', status: 'TODO_STATUS_PENDING' },
        { id: '3', content: 'Run the tests', status: 'TODO_STATUS_PENDING' },
      ],
    },
    {
      merge: true,
      todos: [
        { id: '1', status: 'TODO_STATUS_COMPLETED' },
        { id: '2', status: 'TODO_STATUS_IN_PROGRESS' },
      ],
    },
    {
      merge: true,
      todos: [
        { id: '2', status: 'TODO_STATUS_COMPLETED' },
        { id: '3', status: 'TODO_STATUS_COMPLETED' },
      ],
    },
  ];
  for (const l of lists) {
    const id = `call_${randomUUID().slice(0, 8)}`;
    c.tool(id, {
      title: 'Update todos',
      kind: 'other',
      status: 'completed',
      rawInput: { _toolName: 'updateTodos', ...l },
      _meta: { 'x.ai/tool': { name: 'updateTodos' } },
    });
    await sleep(400);
  }
  await c.say('All done.');
}

/** A folder listing (ListDir) and a Grep whose pattern has a `*`: `variant` says it is a Grep. */
async function grokLookAround(c) {
  const a = `call_${randomUUID().slice(0, 8)}`;
  c.tool(a, {
    title: 'List src',
    kind: 'read',
    status: 'in_progress',
    rawInput: { _toolName: 'ListDir', target_directory: path.join(c.s.cwd, 'src') },
  });
  c.toolUpdate(a, {
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'main.js\nmath.js' } }],
  });
  const b = `call_${randomUUID().slice(0, 8)}`;
  const rawInput = { variant: 'Grep', pattern: 'TODO*', path: c.s.cwd };
  c.tool(b, { title: 'Grep', kind: 'search', status: 'in_progress', rawInput });
  await sleep(300);
  c.toolUpdate(b, {
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'src/app.ts:3: // TODO later' } }],
  });
  await c.say('Looked around.');
}

/**
 * A shell left in the background: its call completes at once, `x.ai/task_backgrounded` names
 * its task, `x.ai/task_output` brings what it prints, and `x.ai/task_completed` its end; the
 * agent wakes on that with a turn of its own.
 */
async function grokDevServer(c) {
  const s = c.s;
  const id = `call_${randomUUID().slice(0, 8)}`;
  const taskId = `shell_${randomUUID().slice(0, 8)}`;
  c.tool(id, {
    title: 'npm run dev',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { command: 'npm run dev', is_background: true },
    _meta: { 'x.ai/tool': { name: 'Shell' } },
  });
  c.toolUpdate(id, {
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: `Running in background (task id ${taskId}).` } },
    ],
  });
  note('x.ai/task_backgrounded', { sessionId: s.id, taskId, toolCallId: id, command: 'npm run dev' });
  await c.say('Started the dev server in the background.');
  grokJob(async (stopped) => {
    for (const chunk of ['ready on http://localhost:5173\n', 'compiled in 120ms\n']) {
      if (await Promise.race([stopped, sleep(700).then(() => false)])) return;
      note('x.ai/task_output', { sessionId: s.id, taskId, chunk });
    }
    const killed = await Promise.race([stopped, sleep(4000).then(() => false)]);
    note('x.ai/task_completed', {
      sessionId: s.id,
      taskId,
      status: killed ? 'cancelled' : 'completed',
      exitCode: killed ? 130 : 0,
      output: 'ready on http://localhost:5173\ncompiled in 120ms\nserver closed\n',
    });
    if (!killed)
      await grokWake(
        s,
        `<system-reminder>Background task ${taskId} exited with code 0.</system-reminder>`,
        'The dev server exited.',
      );
  });
}

/** A reminder: the turn ends, then the agent wakes by itself, runs a command and says so. */
async function grokRemind(c) {
  const s = c.s;
  await c.say('I will remind you in a moment.');
  grokJob(async (stopped) => {
    if (await Promise.race([stopped, sleep(800).then(() => false)])) return;
    await grokWake(
      s,
      '<system-reminder>The timer fired.</system-reminder>',
      'Reminder: stretch your legs.',
      async () => {
        const id = `call_${randomUUID().slice(0, 8)}`;
        update(s, {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'date',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'date' },
        });
        await sleep(300);
        update(s, {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Thu Dec  3 12:00:00 UTC 2026' } }],
        });
      },
    );
  });
}

const GROK_SCENARIOS = [
  [
    /permission mode/i,
    (c) => c.say(`Permission mode: **${c.s.mode}**; _meta: ${JSON.stringify(c.s.meta ?? {})}`),
  ],
  [/how were you started/i, (c) => c.say(`Started with: ${argv.join(' ')}`)],
  [/spawn a (?:quiet )?subagent/i, grokSubagent],
  [/ask the cursor way/i, (c) => grokAsk(c, 'cursor')],
  [/ask me/i, (c) => grokAsk(c, 'xai')],
  [/plan the cursor way/i, (c) => grokPlan(c, 'cursor')],
  [/make a plan/i, (c) => grokPlan(c, 'xai')],
  [/track todos/i, grokTodos],
  [/look around/i, grokLookAround],
  [/dev server/i, grokDevServer],
  [/remind me/i, grokRemind],
];

const COMMANDS = [
  { name: 'init', description: 'Create AGENTS.md' },
  { name: 'help', description: 'List the commands', input: null },
  { name: 'review', description: 'Review the changes', input: { hint: 'what to focus on' } },
];

const SCENARIOS = [
  [/mcp servers/i, mcpServers],
  [/fast terminal/i, fastTerminal],
  [/long call id/i, longCallId],
  [/nested helper/i, nestedHelper],
  [/work slowly/i, workSlowly],
  [/ask the helper again/i, askHelperAgain],
  [
    /^\/help\b/,
    async (c) => {
      await c.say(`Commands: ${COMMANDS.map((x) => `/${x.name}`).join(', ')}`);
    },
  ],
  [
    /close (?:your )?input/i,
    async (c) => {
      await c.say('Closing my input now.');
      closeInputAfterTurn = true;
    },
  ],
  [
    /late ask/i,
    async (c) => {
      await c.say("I'll fetch in the background.");
      lateAskAfterTurn = true;
    },
  ],
  [/background decision/i, (c) => c.say(`Background request: ${lateDecision}`)],
  // How Antigravity reports a failed model call: as an ordinary reply that ends the turn.
  [/model error/i, (c) => c.say('⚠ agent executor error: model unavailable (RESOURCE_EXHAUSTED)')],
  [/ask me/i, askMe],
  [
    /crash/i,
    async (c) => {
      await c.say('Starting to work on it ');
      process.stderr.write('fake-acp: simulated crash\n');
      process.exit(3);
    },
  ],
  [/thinking level/i, (c) => c.say(`Thinking level: **${c.s.thought ?? (GROK ? 'none' : 'medium')}**.`)],
  [/context window/i, (c) => c.say(`Context window: **${grokWindow(c.s)}** tokens on ${c.s.model}.`)],
  [/fast mode/i, (c) => c.say(`Fast mode: **${grokFast(c.s) ? 'on' : 'off'}** on ${c.s.model}.`)],
  [/hello/i, (c) => c.say('Hello! I am a **fake ACP agent**.\n\n- I stream text\n- I run tools\n')],
  [/keep checking/i, keepChecking],
  [
    /think/i,
    async (c) => {
      await c.say('Let me think about this carefully. ', 'agent_thought_chunk');
      await c.say('The answer is 42.');
    },
  ],
  [/run tests/i, runTests],
  [/failing/i, failing],
  [/edit file/i, editFile],
  [/read outside/i, readOutside],
  [/helpers and a step/i, helpersAndAStep],
  [/terminal in the background/i, terminalInBackground],
  [/terminal/i, terminal],
  [/delegate/i, delegate],
  [/tick loop/i, backgroundCommand],
  [/in the background/i, background],
  [/stop the workers/i, stopSubagents],
  [/write a plan/i, writePlan],
  [/update the task list/i, updateTasks],
  [/list files/i, listFiles],
  [/todo|plan/i, plan],
  [/search/i, search],
  [
    /notice/i,
    async (c) => {
      if (clientCaps.session?.notices)
        update(
          c.s,
          {
            sessionUpdate: 'notice',
            severity: 'warning',
            title: 'Rate limited',
            description: 'Retrying in 1s',
          },
          { keep: false },
        );
      await c.say('Sent a notice.');
    },
  ],
  [
    /long/i,
    async (c) => {
      const words = Array.from({ length: 100 }, (_, i) => `word${i + 1}`);
      await c.say(`Here is a long answer: ${words.join(' ')}.`, 'agent_message_chunk', 100);
    },
  ],
  [
    // What the session held before this prompt: shows that a loaded session is the same conversation.
    /what came before/i,
    async (c) => {
      const earlier = c.s.history
        .filter((u) => u.sessionUpdate === 'user_message_chunk')
        .map((u) => `"${u.content.text}"`)
        .slice(0, -1);
      await c.say(earlier.length ? `Before this you said: ${earlier.join(', ')}` : 'Nothing came before.');
    },
  ],
];

/**
 * What a prompt gets that came in while a tool call of the agent's own was open: the
 * prompt closed that step, and the step's result then finds it done. The text is the real
 * agy's (1.5.18); that this is what sets it off is a reading of the chat it was seen in,
 * and the fake is stricter than agy was seen to be (see the README).
 */
const EXECUTOR_ERROR =
  '⚠ agent executor error: expected pending tool step at index 3, got status CORTEX_STEP_STATUS_DONE';
/** The same for a prompt that came in while a command it left running in the background ran (agy, seen for real). */
const EXECUTOR_ERROR_RUNNING =
  '⚠ agent executor error: expected pending tool step at index 3, got status CORTEX_STEP_STATUS_RUNNING';

async function prompt(id, params) {
  const s = sessions.get(params.sessionId);
  if (!s) return rpcError(id, -32002, 'Session not found');
  // What the agent is still doing when this prompt comes in (agy): this one waits for it.
  let busy = Promise.resolve();
  let midStep = false;
  let running = false;
  if (current?.handOver) {
    // agy answers the open prompt first, then starts on this one: at once when it has said
    // its piece, else once the step it is on is done (agy 1.5.18 takes a prompt at any time).
    midStep = AGY && current.steps.size > 0;
    // The open step is a command it left running in the background.
    running = midStep && [...current.steps].every((t) => current.detached.has(t));
    busy = current.work ?? busy;
    current.handOver();
    await sleep(20);
  } else if (current) return rpcError(id, -32600, 'A prompt is already running');
  const text = (params.prompt ?? [])
    .map((b) => (b.type === 'text' ? b.text : b.type === 'resource' ? (b.resource?.text ?? '') : ''))
    .join('');
  s.history.push({
    sessionUpdate: 'user_message_chunk',
    messageId: randomUUID(),
    content: { type: 'text', text },
  });
  if (s.title === '') s.title = text.slice(0, 60);
  const mine = { sessionId: s.id, aborted: false, steps: new Set(), detached: new Set() };
  current = mine;
  const handedOver = new Promise((resolve) => (mine.handOver = resolve));
  // Before its work is over, only agy takes the next prompt.
  if (!AGY) delete mine.handOver;
  said = [];
  logTranscript(
    s,
    'USER_INPUT',
    `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>`,
  );
  const c = ctx(s);
  let stopReason = 'end_turn';
  try {
    const work = (async () => {
      await busy;
      const found =
        (GROK ? GROK_SCENARIOS.find(([re]) => re.test(text)) : undefined) ??
        SCENARIOS.find(([re]) => re.test(text));
      if (midStep) await c.say(running ? EXECUTOR_ERROR_RUNNING : EXECUTOR_ERROR);
      else if (found) await found[1](c, text);
      else {
        const images = (params.prompt ?? []).filter((b) => b.type === 'image').map((b) => b.mimeType);
        await c.say(
          `You said: ${text}${images.length ? ` [with ${images.length} image(s): ${images.join(', ')}]` : ''}`,
        );
      }
    })();
    mine.work = work.catch(() => undefined);
    // Handed over in the middle of it (agy): this prompt is answered now, the work goes on.
    const ended = await Promise.race([work.then(() => 'done'), handedOver.then(() => 'handed')]);
    if (ended === 'done') {
      mine.handOver = () => undefined;
      const bg = backgroundWork();
      if (bg) await Promise.race([bg, new Promise((resolve) => (mine.handOver = resolve))]);
    }
    if (mine.aborted) stopReason = 'cancelled';
    // An agent may call a turn the next prompt ended "cancelled" (agy says end_turn).
    else if (ended === 'handed' && fs.existsSync(path.join(home, 'cancel-on-handover')))
      stopReason = 'cancelled';
  } catch (e) {
    if (e instanceof Aborted) stopReason = 'cancelled';
    else {
      if (current === mine) current = null;
      return rpcError(id, -32603, `Internal error: ${e?.message ?? e}`);
    }
  }
  if (current === mine) current = null;
  if (said.length > 0) logTranscript(s, 'PLANNER_RESPONSE', said.join(''));
  s.updatedAt = new Date().toISOString();
  save(s);
  result(id, { stopReason, usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 } });
  // Grok Build reports no usage_update.
  if (!GROK)
    update(
      s,
      {
        sessionUpdate: 'usage_update',
        used: 1000,
        size: 100000,
        cost: { amount: 0.01 * s.history.length, currency: 'USD' },
      },
      { keep: false },
    );
  if (lateAskAfterTurn) {
    lateAskAfterTurn = false;
    await sleep(300);
    void lateAsk(s);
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
    setInterval(() => {}, 60_000); // keep running without input
  }
  return undefined;
}

function sessionState(s) {
  if (GROK) return { models: grokModels(s), modes: modesState(s), configOptions: configOptions(s) };
  return { modes: modesState(s), configOptions: configOptions(s) };
}

async function onMessage(msg) {
  if (msg.id !== undefined && !msg.method) {
    const w = serverWaiters.get(msg.id);
    if (w) {
      serverWaiters.delete(msg.id);
      w(msg);
    }
    return;
  }
  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize':
      clientCaps = params.clientCapabilities ?? {};
      return result(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: !noResume,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: noResume ? {} : { list: {}, resume: {}, close: {} },
          ...(WANDR ? { _meta: { wandr: { shortName: 'Conv', stopTask: true, steer: true } } } : {}),
        },
        authMethods: GROK
          ? [{ id: 'grok.com', name: 'Grok.com', description: 'Sign in with Grok.com' }]
          : [
              {
                id: 'fake-login',
                name: 'Log in with Fake',
                description: 'Run `fake-acp login` in a terminal',
              },
              {
                id: 'fake-api-key',
                name: 'Fake API key',
                description: 'Use the FAKE_ACP_API_KEY environment variable',
              },
              { id: 'fake-terminal', name: 'Terminal login', type: 'terminal', args: ['login'] },
            ],
        agentInfo: { name: 'fake-acp', title: 'Fake ACP', version: '1.0.0' },
      });
    case 'authenticate':
      if (params.methodId === 'fake-api-key' && process.env.FAKE_ACP_API_KEY) authenticated = true;
      return authenticated ? result(id, {}) : rpcError(id, -32000, 'Authentication required');
    case 'session/new': {
      if (!authenticated) return rpcError(id, -32000, 'Authentication required: run `fake-acp login`');
      // An agent that cannot start, for as long as a test keeps this file there.
      if (fs.existsSync(path.join(home, 'fail-new')))
        return rpcError(id, -32603, 'Internal error: no session');
      const s = {
        id: `fake_${randomUUID()}`,
        cwd: params.cwd,
        mode: 'default',
        model: GROK ? GROK_MODELS[0].modelId : MODELS[0],
        ...(GROK ? { thought: grokDefaultEffort(GROK_MODELS[0]) } : {}),
        title: '',
        history: [],
        updatedAt: new Date().toISOString(),
      };
      metaMode(s, params['_meta']);
      mcpSeen.set(s.id, params.mcpServers);
      sessions.set(s.id, s);
      save(s);
      result(id, { sessionId: s.id, ...sessionState(s) });
      update(
        s,
        {
          sessionUpdate: 'available_commands_update',
          availableCommands: COMMANDS,
        },
        { keep: false },
      );
      return undefined;
    }
    case 'session/load':
    case 'session/resume': {
      if (!authenticated) return rpcError(id, -32000, 'Authentication required');
      // A session it has but cannot read, for as long as a test keeps this file there.
      if (method === 'session/load' && fs.existsSync(path.join(home, 'fail-load')))
        return rpcError(id, -32603, 'Internal error: could not read the session');
      const stored = sessions.get(params.sessionId) ?? loadStored(params.sessionId);
      // OpenCode says the same in words, under the generic code.
      if (!stored && fs.existsSync(path.join(home, 'not-found-in-words')))
        return rpcError(id, -32603, `Session not found: ${params.sessionId}`);
      if (!stored) return rpcError(id, -32002, `Session ${params.sessionId} not found`);
      stored.cwd = params.cwd ?? stored.cwd;
      metaMode(stored, params['_meta']);
      mcpSeen.set(stored.id, params.mcpServers);
      sessions.set(stored.id, stored);
      if (method === 'session/load') {
        // A sub-agent's updates are replayed in its own session (unified Grok Build).
        for (const { childSessionId, ...upd } of stored.history) {
          send({ method: 'session/update', params: { sessionId: childSessionId ?? stored.id, update: upd } });
          await sleep(2);
        }
      }
      result(id, sessionState(stored));
      update(
        stored,
        { sessionUpdate: 'available_commands_update', availableCommands: COMMANDS },
        { keep: false },
      );
      return undefined;
    }
    case 'session/list':
      return result(id, {
        sessions: listStored()
          .filter((s) => !params.cwd || s.cwd === params.cwd)
          .map((s) => ({
            sessionId: s.id,
            cwd: s.cwd,
            title: s.title || 'New session',
            updatedAt: s.updatedAt,
          })),
      });
    case 'session/close':
      sessions.delete(params.sessionId);
      return result(id, {});
    case 'x.ai/session/fork': {
      // Unified Grok Build: a copy of a conversation, on disk under a new id, which the client
      // then opens (session/load). It has no ACP session/fork, and the ACP spelling of the
      // extension (`_x.ai/session/fork`) is "Method not found", as seen with Grok Build.
      if (!GROK) return rpcError(id, -32601, `Method not found: ${method}`);
      const from = sessions.get(params.sourceSessionId) ?? loadStored(params.sourceSessionId);
      if (!from) return rpcError(id, -32603, `Internal error: session ${params.sourceSessionId} not found`);
      const s = {
        ...structuredClone(from),
        id: `fake_${randomUUID()}`,
        cwd: params.newCwd ?? from.cwd,
        title: '',
        updatedAt: new Date().toISOString(),
      };
      save(s);
      return result(id, {
        newSessionId: s.id,
        chatMessagesCopied: s.messages?.length ?? 0,
        updatesCopied: 0,
        planStateCopied: false,
        newCwd: s.cwd,
        parentSessionId: from.id,
      });
    }
    case 'session/set_mode': {
      const s = sessions.get(params.sessionId);
      if (!s || !modesOf().some((m) => m.id === params.modeId)) return rpcError(id, -32602, 'Invalid mode');
      // As unified Grok Build appears to: always-approve only as a session opens (_meta.yoloMode).
      if (GROK && params.modeId === 'always-approve' && s.mode !== 'always-approve')
        return rpcError(id, -32602, 'always-approve can only be set when a session starts');
      s.mode = params.modeId;
      result(id, {});
      update(s, { sessionUpdate: 'current_mode_update', currentModeId: s.mode }, { keep: false });
      return undefined;
    }
    case 'session/set_config_option':
    case 'session/set_model': {
      const s = sessions.get(params.sessionId);
      if (GROK) return grokSet(id, method, params, s);
      const value = method === 'session/set_model' ? params.modelId : params.value;
      if (s && method === 'session/set_config_option' && params.configId === 'thought') {
        if (!THOUGHT_LEVELS.some((t) => t.value === value))
          return rpcError(id, -32602, 'Invalid thought level');
        s.thought = value;
        return result(id, { configOptions: configOptions(s) });
      }
      if (
        !s ||
        (method === 'session/set_config_option' && params.configId !== 'model') ||
        !MODELS.includes(value)
      )
        return rpcError(id, -32602, 'Invalid config option');
      s.model = value;
      return result(id, method === 'session/set_model' ? {} : { configOptions: configOptions(s) });
    }
    case 'session/prompt':
      return prompt(id, params);
    case '_wandr/stop_task': {
      // Stops one call it marked `stoppable` alone; its own update says how it ended.
      const j = WANDR ? stoppable.get(params.toolCallId) : undefined;
      if (!j) return rpcError(id, -32602, `No such task: ${params.toolCallId}`);
      j.stop();
      return result(id, {});
    }
    case '_wandr/steer':
      return steer(id, params);
    case 'session/cancel':
      if (current && current.sessionId === params.sessionId) current.aborted = true;
      // agy 1.5.10: "canceling or closing now stops" the session's sub-agents and background tasks.
      if (AGY) for (const j of jobs) j.stop();
      // Unified Grok Build: so do its sub-agents and background shells.
      if (GROK) for (const j of grokWork) j.stop();
      return undefined;
    default:
      if (id !== undefined) return rpcError(id, -32601, `Method not found: ${method}`);
      return undefined; // unknown notification
  }
}

/** Grok Build's set_config_option and set_model: errors as -32602 with the reason in `data`. */
function grokSet(id, method, params, s) {
  const invalid = (why) => rpcError(id, -32602, 'Invalid params', why);
  if (!s) return invalid('unknown session id');
  if (method === 'session/set_model') {
    // Settings named in the id, `grok-4.6[fast=true]`; the plain id keeps the session's.
    const asked = String(params.modelId);
    const open = asked.endsWith(']') ? asked.indexOf('[') : -1;
    const m = GROK_MODELS.find((x) => x.modelId === (open < 0 ? asked : asked.slice(0, open)));
    if (!m) return invalid(`unknown model: ${asked}`);
    const picks = (open < 0 ? '' : asked.slice(open + 1, -1))
      .split(',')
      .filter(Boolean)
      .map((p) => p.split('='));
    for (const [key, value] of picks)
      if (!(m.fast && key === 'fast' && (value === 'true' || value === 'false')))
        return invalid(`model '${m.modelId}' has no setting ${key}=${value}`);
    const window = params['_meta']?.contextWindow;
    if (window !== undefined && !(m.windows.includes(window) || m.window === window))
      return invalid(`model '${m.modelId}' does not support context window ${window}`);
    grokSwitch(s, m.modelId);
    if (window !== undefined) s.window = window;
    for (const [, value] of picks) s.fast = value === 'true';
    result(id, {});
  } else if (params.configId === 'model') {
    if (!GROK_MODELS.some((x) => x.modelId === params.value))
      return invalid(`unknown model: ${params.value}`);
    grokSwitch(s, params.value);
    result(id, { configOptions: configOptions(s) });
  } else if (params.configId === 'reasoning_effort') {
    // The CLI refuses a level the model does not advertise.
    if (!grokModel(s).efforts.some((e) => e.id === params.value))
      return invalid('unknown reasoning_effort value');
    s.thought = params.value;
    result(id, { configOptions: configOptions(s) });
  } else return invalid(`unknown config option: ${params.configId}`);
  save(s);
  update(s, { sessionUpdate: 'config_option_update', configOptions: configOptions(s) }, { keep: false });
  return undefined;
}

// ----------------------------------------------------------------- input
let buf = '';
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
    void onMessage(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(143));
