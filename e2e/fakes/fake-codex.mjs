#!/usr/bin/env bun
// Scripted stand-in for `codex app-server` (see README.md): JSON-RPC 2.0 over
// stdio, one object per line, no "jsonrpc" field, notifications carry
// `emittedAtMs`. Shapes follow `codex app-server generate-ts` of codex-cli
// 0.171.0 and the framing of the real binary. Dependency-free; bun or node.
/* oxlint-disable no-await-in-loop -- a scripted agent streams sequentially on purpose */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot } from './boot.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('codex-cli 0.171.0\n');
  process.exit(0);
}
// `codex login status` (FAKE_CODEX_LOGGED_OUT=1: "Not logged in", exit 1).
if (argv[0] === 'login' && argv[1] === 'status') {
  const out = process.env.FAKE_CODEX_LOGGED_OUT === '1';
  process.stdout.write(out ? 'Not logged in\n' : 'Logged in using ChatGPT\n');
  process.exit(out ? 1 : 0);
}
if (argv[0] !== 'app-server') {
  process.stderr.write('fake-codex only implements `app-server`\n');
  process.exit(2);
}
boot('fake-codex');

const speed = Number(process.env.FAKE_SPEED ?? 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const MODELS = ['gpt-fake-codex', 'gpt-fake-mini'];
const nowS = () => Math.floor(Date.now() / 1000);
const pad = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------- output
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}
const notify = (method, params) => send({ method, params, emittedAtMs: Date.now() });
const result = (id, res) => send({ id, result: res });
const rpcError = (id, message, code = -32600) => send({ error: { code, message }, id });

// ---------------------------------------------------------------- state
/** @type {{id: string, cwd: string, model: string, approvalPolicy: string, sandbox: string, file: string, turns: any[], createdAt: number, preview: string} | null} */
let thread = null;
let current = null; // { turn, aborted, onAbort: Set }
let nextServerId = 1;
const serverWaiters = new Map();
const sessionGrants = new Set();
let tokens = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
};

function threadObj() {
  return {
    id: thread.id,
    sessionId: thread.id,
    forkedFromId: null,
    parentThreadId: null,
    preview: thread.preview,
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'paginated',
    modelProvider: 'openai',
    model: thread.model,
    reasoningEffort: thread.effort ?? null,
    createdAt: thread.createdAt,
    updatedAt: nowS(),
    recencyAt: nowS(),
    status: { type: current ? 'active' : 'idle', ...(current ? { activeFlags: [] } : {}) },
    path: thread.file,
    cwd: thread.cwd,
    cliVersion: '0.171.0',
    originator: 'wandr',
    source: 'vscode',
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  };
}

function threadResponse() {
  return {
    thread: threadObj(),
    model: thread.model,
    modelProvider: 'openai',
    serviceTier: null,
    disabledPluginIds: [],
    cwd: thread.cwd,
    instructionSources: [],
    approvalPolicy: thread.approvalPolicy,
    approvalsReviewer: 'user',
    sandbox: {
      type:
        thread.sandbox === 'read-only'
          ? 'readOnly'
          : thread.sandbox === 'danger-full-access'
            ? 'dangerFullAccess'
            : 'workspaceWrite',
    },
    reasoningEffort: thread.effort ?? null,
  };
}

function appendRollout(entry) {
  try {
    fs.mkdirSync(path.dirname(thread.file), { recursive: true });
    fs.appendFileSync(thread.file, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // ignore
  }
}

function findRollout(id) {
  const root = path.join(codexHome, 'sessions');
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const hit = walk(p);
        if (hit) return hit;
      } else if (e.name.endsWith(`${id}.jsonl`)) return p;
    }
    return undefined;
  };
  return walk(root);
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
    onMessage(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(143));

function onMessage(msg) {
  if (msg.method === undefined && msg.id !== undefined) {
    const w = serverWaiters.get(msg.id);
    if (w) {
      serverWaiters.delete(msg.id);
      w(msg.result ?? { error: msg.error });
    }
    return;
  }
  const p = msg.params ?? {};
  switch (msg.method) {
    case 'initialize':
      return result(msg.id, {
        userAgent: `${p.clientInfo?.name ?? 'client'}/0.171.0 (fake)`,
        codexHome,
        platformFamily: 'unix',
        platformOs: process.platform === 'darwin' ? 'macos' : 'linux',
      });
    case 'initialized':
      return undefined;
    case 'thread/start': {
      // A folder holding this file: starting a thread there fails, once.
      const failOnce = path.join(p.cwd ?? process.cwd(), 'fail-thread-start');
      if (fs.existsSync(failOnce)) {
        fs.rmSync(failOnce);
        return rpcError(msg.id, 'failed to start the thread (scripted)');
      }
      const id = randomUUID();
      const d = new Date();
      const dir = path.join(
        codexHome,
        'sessions',
        String(d.getFullYear()),
        pad(d.getMonth() + 1),
        pad(d.getDate()),
      );
      const stamp = d.toISOString().replace(/:/g, '-').slice(0, 19);
      thread = {
        id,
        cwd: p.cwd ?? process.cwd(),
        model: p.model ?? MODELS[0],
        // thread/start takes no effort (turn/start does); "medium" stands for config.toml.
        effort: 'medium',
        approvalPolicy: p.approvalPolicy ?? 'on-request',
        sandbox: p.sandbox ?? 'workspace-write',
        file: path.join(dir, `rollout-${stamp}-${id}.jsonl`),
        turns: [],
        subTurns: new Map(),
        config: p.config ?? {},
        prompts: [],
        createdAt: nowS(),
        preview: '',
      };
      result(msg.id, threadResponse());
      return notify('thread/started', { thread: threadObj() });
    }
    case 'thread/resume': {
      const file = findRollout(p.threadId);
      if (!file) return rpcError(msg.id, `no rollout found for thread id ${p.threadId}`);
      const lines = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const meta = lines.find((l) => l.type === 'session_meta')?.payload ?? {};
      const turns = lines.filter((l) => l.type === 'wandr_fake_turn').map((l) => l.payload);
      // The turns of its sub-agents' threads (kept in their own rollouts by the real app-server).
      const subTurns = new Map();
      for (const l of lines.filter((x) => x.type === 'wandr_fake_subturn'))
        subTurns.set(l.payload.threadId, [...(subTurns.get(l.payload.threadId) ?? []), l.payload.turn]);
      const firstUser = turns[0]?.items?.find((i) => i.type === 'userMessage')?.content?.[0]?.text ?? '';
      thread = {
        id: p.threadId,
        cwd: p.cwd ?? meta.cwd ?? process.cwd(),
        model: p.model ?? MODELS[0],
        effort: 'medium',
        approvalPolicy: p.approvalPolicy ?? 'on-request',
        sandbox: p.sandbox ?? 'workspace-write',
        file,
        turns,
        subTurns,
        config: p.config ?? {},
        // What the user said, also in a turn that never ended (for `what came before`).
        prompts: lines
          .filter((l) => l.type === 'response_item' && l.payload?.role === 'user')
          .map((l) => l.payload.content?.[0]?.text ?? ''),
        createdAt: nowS(),
        preview: firstUser,
      };
      result(msg.id, {
        ...threadResponse(),
        collaborationMode: null,
        turnsBackwardsCursor: null,
        itemsBackwardsCursor: null,
      });
      return notify('thread/status/changed', { threadId: thread.id, status: { type: 'idle' } });
    }
    case 'thread/turns/list': {
      const own = thread?.id === p.threadId ? thread.turns : thread?.subTurns.get(p.threadId);
      if (own === undefined) return rpcError(msg.id, 'thread not loaded');
      const list = p.sortDirection === 'desc' ? own.toReversed() : own;
      const limit = p.limit ?? 50;
      const from = p.cursor ? Number(p.cursor) : 0;
      const next = from + limit < list.length ? String(from + limit) : null;
      return result(msg.id, {
        data: list.slice(from, from + limit),
        nextCursor: next,
        backwardsCursor: null,
      });
    }
    case 'model/list':
      return result(msg.id, {
        data: MODELS.map((m, i) => ({
          id: m,
          model: m,
          displayName: m,
          description: 'fake',
          hidden: false,
          isDefault: i === 0,
          // Like gpt-5.x: low..xhigh, with descriptions; the last fake model has no reasoning levels.
          supportedReasoningEfforts:
            i === MODELS.length - 1
              ? []
              : [
                  { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
                  { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth' },
                  { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
                  { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth' },
                ],
          defaultReasoningEffort: 'medium',
          inputModalities: ['text', 'image'],
        })),
        nextCursor: null,
      });
    case 'turn/start': {
      if (!thread || thread.id !== p.threadId) return rpcError(msg.id, 'thread not found');
      if (current) return rpcError(msg.id, 'a turn is already running');
      if (p.approvalPolicy) thread.approvalPolicy = p.approvalPolicy;
      if (p.model) thread.model = p.model;
      if (p.effort) thread.effort = p.effort;
      if (p.sandboxPolicy?.type)
        thread.sandbox =
          { readOnly: 'read-only', dangerFullAccess: 'danger-full-access' }[p.sandboxPolicy.type] ??
          'workspace-write';
      const turn = {
        id: randomUUID(),
        rootTurnId: null,
        items: [],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      };
      turn.rootTurnId = turn.id;
      // `slow start`: the answer, and with it the turn's id, comes a moment later.
      const input = p.input ?? [];
      const start = () => {
        result(msg.id, { turn: { ...turn, itemsView: 'notLoaded' } });
        void runTurn(turn, input);
      };
      if (input.some((i) => /slow start/i.test(i.text ?? ''))) void sleep(3000).then(start);
      else start();
      return undefined;
    }
    case 'turn/interrupt': {
      if (!current || current.turn.id !== p.turnId) return rpcError(msg.id, 'no active turn to interrupt');
      if (current.unstoppable) return rpcError(msg.id, 'this turn cannot be interrupted');
      current.aborted = true;
      for (const fn of current.onAbort) fn();
      return result(msg.id, {});
    }
    case 'thread/list':
      return result(msg.id, { data: [], nextCursor: null, backwardsCursor: null });
    case 'skills/list':
      return result(msg.id, {
        data: (p.cwds ?? []).map((cwd) => ({
          cwd,
          skills: [
            {
              name: 'release-notes',
              description: 'Write release notes for the next version',
              shortDescription: 'Write release notes',
              path: path.join(codexHome, 'skills', 'release-notes', 'SKILL.md'),
              scope: 'user',
              enabled: true,
            },
          ],
          errors: [],
        })),
      });
    case 'thread/compact/start': {
      if (!thread || thread.id !== p.threadId) return rpcError(msg.id, 'thread not found');
      if (current) return rpcError(msg.id, 'a turn is already running');
      result(msg.id, {});
      void compactTurn();
      return undefined;
    }
    default:
      if (msg.id !== undefined) return rpcError(msg.id, `unknown method ${msg.method}`, -32601);
      return undefined;
  }
}

/** Server -> client request; resolves with the client's result (or {cancelled:true} on interrupt). */
function ask(method, params) {
  const id = nextServerId++;
  send({ id, method, params });
  return new Promise((resolve) => {
    const cancel = () => {
      serverWaiters.delete(id);
      notify('serverRequest/resolved', { threadId: thread.id, requestId: id });
      resolve({ cancelled: true });
    };
    current.onAbort.add(cancel);
    serverWaiters.set(id, (res) => {
      current.onAbort.delete(cancel);
      notify('serverRequest/resolved', { threadId: thread.id, requestId: id });
      resolve(res);
    });
  });
}

// ---------------------------------------------------------------- turns
class Interrupted extends Error {}

function ctx(turn) {
  const base = { threadId: thread.id, turnId: turn.id };
  const c = {
    check() {
      if (current.aborted) throw new Interrupted();
    },
    started(item) {
      notify('item/started', {
        item: { ...item, startedAtMs: Date.now(), completedAtMs: null },
        ...base,
        startedAtMs: Date.now(),
      });
    },
    completed(item) {
      const full = { ...item, startedAtMs: item.startedAtMs ?? Date.now(), completedAtMs: Date.now() };
      turn.items.push(full);
      notify('item/completed', { item: full, ...base, completedAtMs: Date.now() });
    },
    async message(text, delay = 30) {
      const id = `msg_${randomUUID()}`;
      const item = {
        type: 'agentMessage',
        id,
        text: '',
        phase: null,
        moderation: null,
        memoryCitation: null,
        delivery: null,
        questions: null,
      };
      c.started(item);
      let sent = '';
      try {
        for (const w of text.match(/\S+\s*|\s+/g) ?? []) {
          c.check();
          await sleep(delay);
          c.check();
          sent += w;
          notify('item/agentMessage/delta', { ...base, itemId: id, delta: w });
        }
      } finally {
        c.completed({ ...item, text: sent });
      }
    },
    async reasoning(text) {
      const id = `rs_${randomUUID()}`;
      c.started({ type: 'reasoning', id, summary: [], content: [] });
      notify('item/reasoning/summaryPartAdded', { ...base, itemId: id, summaryIndex: 0 });
      for (const w of text.match(/\S+\s*/g) ?? []) {
        c.check();
        await sleep(15);
        notify('item/reasoning/summaryTextDelta', { ...base, itemId: id, delta: w, summaryIndex: 0 });
      }
      c.completed({ type: 'reasoning', id, summary: [text], content: [] });
    },
    usage(input, output) {
      const last = {
        inputTokens: input,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: output,
        reasoningOutputTokens: 0,
        totalTokens: input + output,
      };
      tokens = {
        inputTokens: tokens.inputTokens + input,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: tokens.outputTokens + output,
        reasoningOutputTokens: 0,
        totalTokens: tokens.totalTokens + input + output,
      };
      notify('thread/tokenUsage/updated', {
        ...base,
        tokenUsage: { total: tokens, last, modelContextWindow: 272000 },
      });
    },
  };
  return c;
}

const needsApproval = (kind) => {
  if (thread.approvalPolicy === 'never') return false;
  if (sessionGrants.has(kind)) return false;
  if (kind === 'edit' && thread.approvalPolicy === 'on-request' && thread.sandbox !== 'read-only')
    return false;
  return true;
};

async function command(c, turn, cmd, { output, exitCode = 0, approval = true }) {
  const id = `call_${randomUUID()}`;
  const item = {
    type: 'commandExecution',
    id,
    pluginId: null,
    scriptPath: null,
    command: `/bin/bash -lc '${cmd}'`,
    cwd: thread.cwd,
    processId: null,
    source: 'agent',
    status: 'inProgress',
    commandActions: [{ type: 'unknown', command: cmd }],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
  };
  c.started(item);
  if (approval && needsApproval('exec')) {
    const res = await ask('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: thread.id,
      turnId: turn.id,
      itemId: id,
      startedAtMs: Date.now(),
      environmentId: null,
      reason: 'This command needs to run outside the read-only sandbox',
      command: item.command,
      cwd: thread.cwd,
      commandActions: item.commandActions,
    });
    if (res.cancelled) throw new Interrupted();
    if (res.decision === 'acceptForSession') sessionGrants.add('exec');
    if (res.decision !== 'accept' && res.decision !== 'acceptForSession') {
      c.completed({ ...item, status: 'declined' });
      return false;
    }
  }
  let agg = '';
  for (const chunk of output.match(/[^\n]*\n?/g)?.filter(Boolean) ?? []) {
    c.check();
    await sleep(80);
    agg += chunk;
    notify('item/commandExecution/outputDelta', {
      threadId: thread.id,
      turnId: turn.id,
      itemId: id,
      delta: chunk,
    });
  }
  c.completed({
    ...item,
    status: exitCode === 0 ? 'completed' : 'failed',
    aggregatedOutput: agg,
    exitCode,
    durationMs: 420,
  });
  return true;
}

const scenarios = [];
const scenario = (re, fn) => scenarios.push({ re, fn });

// The process stops reading stdin after this turn but keeps running (a wedged app-server).
let closeInputAfterTurn = false;
scenario(/close (?:your )?input/i, async (c) => {
  await c.message('Closing my input now.');
  closeInputAfterTurn = true;
});

// Names the MCP servers it was given (thread/start's config overrides).
scenario(/list your mcp servers/i, async (c) => {
  const names = Object.keys(thread.config ?? {})
    .filter((k) => k.startsWith('mcp_servers.'))
    .map((k) => k.slice('mcp_servers.'.length));
  await c.message(`MCP servers: ${names.join(', ') || 'none'}.`);
});

// Says how full the context is early in the turn, then works on for a while.
scenario(/report usage as you go/i, async (c) => {
  c.usage(64000, 200);
  await c.message('Still working on it, one word at a time, for a little while longer.', 150);
});

// A command whose output is far longer than a card keeps, streamed in large pieces; its
// completed item carries no aggregated output.
scenario(/print a huge log/i, async (c, turn) => {
  const id = `call_${randomUUID()}`;
  const item = {
    type: 'commandExecution',
    id,
    command: "/bin/bash -lc 'cat build.log'",
    cwd: thread.cwd,
    status: 'inProgress',
    aggregatedOutput: null,
    exitCode: null,
  };
  c.started(item);
  for (let n = 0; n < 10; n++) {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${n * 50 + i + 1} ${'x'.repeat(90)}\n`).join('');
    notify('item/commandExecution/outputDelta', {
      threadId: thread.id,
      turnId: turn.id,
      itemId: id,
      delta: lines,
    });
    await sleep(30);
  }
  c.completed({ ...item, status: 'completed', exitCode: 0, durationMs: 300 });
  await c.message('That was a long log.');
});

// An approval request that arrives after the turn completed.
let lateAskAfterTurn = false;
let lateDecision = 'none';
scenario(/late ask/i, async (c) => {
  await c.message("I'll fetch in the background.");
  lateAskAfterTurn = true;
});
scenario(/background decision/i, async (c) => {
  await c.message(`Background request: ${lateDecision}`);
});

function lateAsk(turn) {
  const id = nextServerId++;
  send({
    id,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: thread.id,
      turnId: turn.id,
      itemId: `call_${randomUUID()}`,
      command: 'git fetch',
      cwd: thread.cwd,
      reason: 'Fetch in the background',
    },
  });
  serverWaiters.set(id, (res) => {
    lateDecision = typeof res.decision === 'string' ? res.decision : JSON.stringify(res);
  });
}

scenario(/thinking level/i, async (c) => {
  await c.message(`Thinking level: **${thread.effort}**.`);
});

// A turn that refuses to be interrupted: `turn/interrupt` is answered with an error and the turn runs on.
scenario(/cannot be stopped/i, async (c) => {
  current.unstoppable = true;
  await c.message('This answer cannot be stopped: one two three four five six seven eight nine ten.', 300);
});

scenario(/crash/i, async (c) => {
  await c.message('Starting, this will go badly');
  process.stderr.write('fake-codex: simulated crash\n');
  process.exit(3);
});

scenario(/hello/i, async (c) => {
  await c.message(
    "Hello! I'm a **fake Codex** used by the wandr test suite.\n\n- I stream markdown\n- I run commands with approval\n- I edit files with `apply_patch`",
  );
});

scenario(/think/i, async (c) => {
  await c.reasoning('**Considering the question** I should weigh the options before answering.');
  await c.message('The answer is **42**.');
});

// Collab calls that start no sub-agent: listing them, and waiting on one this chat
// never saw start (from before a restart).
scenario(/list (?:the )?agents/i, async (c) => {
  for (const [tool, receivers] of [
    ['listAgents', []],
    ['wait', [`thread_old_${randomUUID()}`]],
  ]) {
    const call = {
      type: 'collabAgentToolCall',
      id: `collab_${randomUUID()}`,
      tool,
      status: 'inProgress',
      senderThreadId: thread.id,
      receiverThreadIds: receivers,
      prompt: null,
      agentsStates: {},
    };
    c.started(call);
    await sleep(80);
    c.completed({ ...call, status: 'completed' });
  }
  await c.message('No sub-agents are running.');
});

/**
 * A sub-agent's thread: its turn's start and end, its items (other threadId), and its
 * turn kept for thread/turns/list of that thread.
 */
function subAgentThread(subThreadId) {
  const turn = {
    id: `turn_sub_${randomUUID()}`,
    items: [],
    status: 'inProgress',
    error: null,
    startedAt: nowS(),
  };
  const base = { threadId: subThreadId, turnId: turn.id };
  return {
    start() {
      notify('turn/started', { ...base, turn: { ...turn, items: [] } });
    },
    started(item) {
      notify('item/started', { item: { ...item, startedAtMs: Date.now(), completedAtMs: null }, ...base });
    },
    completed(item) {
      const full = { ...item, startedAtMs: item.startedAtMs ?? Date.now(), completedAtMs: Date.now() };
      turn.items.push(full);
      notify('item/completed', { item: full, ...base });
    },
    /** A message streamed word by word, as the main thread's are. */
    async message(text, delay = 40) {
      const item = { type: 'agentMessage', id: `msg_${randomUUID()}`, text: '' };
      this.started(item);
      for (const w of text.match(/\S+\s*|\s+/g) ?? []) {
        await sleep(delay);
        notify('item/agentMessage/delta', { ...base, itemId: item.id, delta: w });
      }
      this.completed({ ...item, text });
    },
    end() {
      turn.status = 'completed';
      turn.completedAt = nowS();
      thread.subTurns.set(subThreadId, [...(thread.subTurns.get(subThreadId) ?? []), turn]);
      appendRollout({ type: 'wandr_fake_subturn', payload: { threadId: subThreadId, turn } });
      notify('turn/completed', { ...base, turn: { ...turn, items: [] } });
    },
  };
}

/** The spawnAgent call that starts a sub-agent: its thread id. */
async function spawnHelper(c, prompt) {
  const subThreadId = `thread_sub_${randomUUID()}`;
  const call = {
    type: 'collabAgentToolCall',
    id: `collab_${randomUUID()}`,
    tool: 'spawnAgent',
    status: 'inProgress',
    senderThreadId: thread.id,
    receiverThreadIds: [],
    prompt,
    agentsStates: {},
  };
  c.started(call);
  await sleep(80);
  c.completed({
    ...call,
    status: 'completed',
    receiverThreadIds: [subThreadId],
    agentsStates: { [subThreadId]: { status: 'running', message: null } },
  });
  return subThreadId;
}

// A sub-agent the conversation does not wait for: the turn ends while it works, and its
// thread says when it is done.
scenario(/hand off to a helper and move on/i, async (c) => {
  const id = await spawnHelper(c, 'Summarize the README.');
  const sub = subAgentThread(id);
  sub.start();
  void (async () => {
    await sleep(500);
    await sub.message('The README explains how to install and run the app.');
    sub.end();
  })();
  await c.message('A helper is on it.');
});

// A sub-agent: the call that starts it, its own thread's items (other threadId),
// then a wait call that reports how it ended.
scenario(/sub-?agent/i, async (c) => {
  await c.message("I'll hand that to a sub-agent.");
  const subThread = `thread_sub_${randomUUID()}`;
  const spawn = {
    type: 'collabAgentToolCall',
    id: `collab_${randomUUID()}`,
    tool: 'spawnAgent',
    status: 'inProgress',
    senderThreadId: thread.id,
    receiverThreadIds: [],
    prompt: 'List the files and report back.',
    agentsStates: {},
  };
  c.started(spawn);
  await sleep(80);
  c.completed({
    ...spawn,
    status: 'completed',
    receiverThreadIds: [subThread],
    agentsStates: { [subThread]: { status: 'running', message: null } },
  });
  const sub = subAgentThread(subThread);
  sub.start();
  const cmd = {
    type: 'commandExecution',
    id: `cmd_${randomUUID()}`,
    command: "/bin/bash -lc 'ls'",
    cwd: thread.cwd,
    status: 'inProgress',
    aggregatedOutput: null,
    exitCode: null,
  };
  sub.started(cmd);
  await sleep(150);
  sub.completed({ ...cmd, status: 'completed', aggregatedOutput: 'README.md\nsrc\n', exitCode: 0 });
  await sub.message('Two entries: README.md and src.');
  sub.end();
  const wait = {
    type: 'collabAgentToolCall',
    id: `collab_${randomUUID()}`,
    tool: 'wait',
    status: 'inProgress',
    senderThreadId: thread.id,
    receiverThreadIds: [subThread],
    prompt: null,
    agentsStates: { [subThread]: { status: 'running', message: null } },
  };
  c.started(wait);
  await sleep(80);
  c.completed({
    ...wait,
    status: 'completed',
    agentsStates: { [subThread]: { status: 'completed', message: 'Two entries: README.md and src.' } },
  });
  await c.message('The sub-agent found **2 entries**.');
});

scenario(/run tests?/i, async (c, turn) => {
  await c.message("I'll run the tests.");
  const ok = await command(c, turn, 'npm test', {
    output: '> fake@1.0.0 test\n> node --test\n\n✔ adds numbers\n✔ parses config\nℹ pass 2\nℹ fail 0\n',
  });
  await c.message(ok ? 'Both tests passed.' : "OK, I won't run the tests.");
});

scenario(/failing/i, async (c, turn) => {
  await command(c, turn, 'ls ./does-not-exist', {
    output: "ls: cannot access './does-not-exist': No such file or directory\n",
    exitCode: 2,
    approval: false,
  });
  await c.message('That directory does not exist.');
});

scenario(/edit file/i, async (c, turn) => {
  const file = path.join(thread.cwd, 'notes.md');
  let original = null;
  try {
    original = fs.readFileSync(file, 'utf8');
  } catch {
    // add
  }
  const next =
    original === null
      ? '# Notes\n\nhello world\n'
      : original.replace(/hello world/, 'hello from codex') === original
        ? `${original}edited by codex\n`
        : original.replace(/hello world/, 'hello from codex');
  await edit(c, turn, file, original, next);
});

// An SQL file whose comment changes: in the diff, the removed `-- …` line reads `--- …`.
scenario(/sql comment/i, async (c, turn) => {
  const file = path.join(thread.cwd, 'query.sql');
  const original = '-- drop the old index\nDROP INDEX by_name;\n';
  fs.writeFileSync(file, original);
  await edit(c, turn, file, original, original.replace('drop the old', 'keep the new'));
});

/** A `fileChange` that makes `file` read `next` (`original` null: it is new), with its approval. */
async function edit(c, turn, file, original, next) {
  const name = path.basename(file);
  const diff = original === null ? next : unified(original, next);
  const id = `call_${randomUUID()}`;
  const changes = [
    { path: file, kind: original === null ? { type: 'add' } : { type: 'update', move_path: null }, diff },
  ];
  const item = { type: 'fileChange', id, changes, status: 'inProgress' };
  await c.message(original === null ? `I'll create \`${name}\`.` : `I'll update \`${name}\`.`);
  c.started(item);
  if (needsApproval('edit')) {
    const res = await ask('item/fileChange/requestApproval', {
      threadId: thread.id,
      turnId: turn.id,
      itemId: id,
      startedAtMs: Date.now(),
      reason: null,
      grantRoot: null,
    });
    if (res.cancelled) throw new Interrupted();
    if (res.decision === 'acceptForSession') sessionGrants.add('edit');
    if (res.decision !== 'accept' && res.decision !== 'acceptForSession') {
      c.completed({ ...item, status: 'declined' });
      await c.message('Left the file alone.');
      return;
    }
  }
  fs.writeFileSync(file, next);
  c.completed({ ...item, status: 'completed' });
  notify('turn/diff/updated', { threadId: thread.id, turnId: turn.id, diff });
  await c.message('Done.');
}

function unified(a, b) {
  // Minimal single-hunk diff (whole file as context) for the fake.
  const A = a.split('\n');
  const B = b.split('\n');
  if (A.at(-1) === '') A.pop();
  if (B.at(-1) === '') B.pop();
  const lines = [];
  let i = 0;
  let j = 0;
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) {
      lines.push(` ${A[i]}`);
      i++;
      j++;
    } else {
      if (i < A.length) lines.push(`-${A[i++]}`);
      if (j < B.length) lines.push(`+${B[j++]}`);
    }
  }
  return `@@ -1,${A.length} +1,${B.length} @@\n${lines.join('\n')}\n`;
}

scenario(/ask me/i, async (c, turn) => {
  const res = await ask('item/tool/requestUserInput', {
    threadId: thread.id,
    turnId: turn.id,
    itemId: `call_${randomUUID()}`,
    isBlocking: true,
    autoResolutionMs: null,
    questions: [
      {
        id: 'pm',
        header: 'Tooling',
        question: 'Which package manager should I use?',
        isOther: false,
        isSecret: false,
        options: [
          { label: 'bun', description: 'Fast' },
          { label: 'npm', description: 'Default' },
        ],
      },
    ],
  });
  if (res.cancelled) throw new Interrupted();
  const choice = res.answers?.pm?.answers?.[0] ?? 'nothing';
  await c.message(`Great, I'll use **${choice}**.`);
});

scenario(/todo|plan/i, async (c, turn) => {
  const steps = ['Read the code', 'Write the fix', 'Run the tests'];
  for (let s = 0; s <= steps.length; s++) {
    c.check();
    notify('turn/plan/updated', {
      threadId: thread.id,
      turnId: turn.id,
      explanation: s === 0 ? 'Three steps' : null,
      plan: steps.map((step, i) => ({
        step,
        status: i < s ? 'completed' : i === s ? 'inProgress' : 'pending',
      })),
    });
    await sleep(400);
  }
  await c.message('All steps done.');
});

scenario(/search/i, async (c) => {
  const id = `ws_${randomUUID()}`;
  c.started({ type: 'webSearch', id, query: '', action: null, results: null });
  await sleep(300);
  c.completed({
    type: 'webSearch',
    id,
    query: 'bun spawn detached',
    action: { type: 'search', query: 'bun spawn detached', queries: null },
    results: null,
  });
  const mid = `mcp_${randomUUID()}`;
  const mcp = {
    type: 'mcpToolCall',
    id: mid,
    server: 'docs',
    environmentId: null,
    tool: 'lookup',
    status: 'inProgress',
    arguments: { q: 'spawn' },
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: true,
    result: null,
    error: null,
    durationMs: null,
  };
  c.started(mcp);
  await sleep(200);
  c.completed({
    ...mcp,
    status: 'completed',
    result: {
      content: [{ type: 'text', text: 'Bun.spawn supports detached via node:child_process' }],
      structuredContent: null,
      _meta: null,
    },
    durationMs: 200,
  });
  await c.message('Found it.');
});

scenario(/long/i, async (c) => {
  const words = Array.from({ length: 100 }, (_, i) => `word${i + 1}`);
  await c.message(`Here is a long answer: ${words.join(' ')}.`, 100);
});

// What the thread held before this message: shows that a resumed thread is the same conversation.
scenario(/what came before/i, async (c) => {
  const earlier = thread.prompts.slice(0, -1);
  await c.message(
    earlier.length
      ? `Before this you said: ${earlier.map((p) => `"${p}"`).join(', ')}`
      : 'Nothing came before.',
  );
});

scenario(/./s, async (c, _turn, text) => {
  const images = turnImages.length ? ` [with ${turnImages.length} image(s): ${turnImages.join(', ')}]` : '';
  await c.message(`You said: ${text.slice(0, 200)}${images}`);
});

/** `thread/compact/start`: a turn holding one contextCompaction item. */
async function compactTurn() {
  const turn = {
    id: randomUUID(),
    items: [],
    itemsView: 'full',
    status: 'inProgress',
    error: null,
    startedAt: nowS(),
    completedAt: null,
    durationMs: null,
  };
  current = { turn, aborted: false, onAbort: new Set() };
  notify('turn/started', { threadId: thread.id, turn });
  const c = ctx(turn);
  const item = { type: 'contextCompaction', id: `cc_${randomUUID()}` };
  c.started(item);
  await sleep(100);
  c.completed(item);
  turn.status = 'completed';
  turn.completedAt = nowS();
  turn.durationMs = 100;
  thread.turns.push(turn);
  current = null;
  notify('turn/completed', { threadId: thread.id, turn: { ...turn, items: [], itemsView: 'notLoaded' } });
}

/** What the images in the input were: "localImage png 70b" (the file must exist), "image png". */
let turnImages = [];

async function runTurn(turn, input) {
  turnImages = input
    .filter((i) => i.type === 'localImage' || i.type === 'image')
    .map((i) => {
      if (i.type === 'image') return `image ${/^data:image\/(\w+)/.exec(i.url ?? '')?.[1] ?? '?'}`;
      let size = 'missing';
      try {
        size = `${fs.statSync(i.path).size}b`;
      } catch {
        // missing
      }
      return `localImage ${path.extname(i.path).slice(1)} ${size}`;
    });
  const text = input
    .filter((i) => i.type === 'text')
    .map((i) => i.text)
    .join('\n');
  current = { turn, aborted: false, onAbort: new Set() };
  turn.startedAt = nowS();
  const started = Date.now();
  if (!thread.preview) thread.preview = text;
  // As in the real app-server, a thread is saved with its first turn: before that, it cannot be resumed.
  if (!fs.existsSync(thread.file))
    appendRollout({
      type: 'session_meta',
      payload: {
        id: thread.id,
        session_id: thread.id,
        timestamp: new Date().toISOString(),
        cwd: thread.cwd,
        originator: 'wandr',
        cli_version: '0.171.0',
        source: 'vscode',
        model_provider: 'openai',
      },
    });
  appendRollout({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  });
  thread.prompts.push(text);
  notify('thread/status/changed', { threadId: thread.id, status: { type: 'active', activeFlags: [] } });
  notify('turn/started', { threadId: thread.id, turn: { ...turn, startedAt: turn.startedAt } });
  const c = ctx(turn);
  const userItem = { type: 'userMessage', id: randomUUID(), clientId: null, content: input };
  c.started(userItem);
  c.completed(userItem);
  const sc = scenarios.find((s) => s.re.test(text));
  try {
    await sc.fn(c, turn, text);
    turn.status = 'completed';
  } catch (e) {
    if (!(e instanceof Interrupted)) {
      turn.status = 'failed';
      turn.error = { message: String(e), codexErrorInfo: null, additionalDetails: null, misalignment: null };
    } else turn.status = 'interrupted';
  }
  c.usage(1500, 120);
  turn.completedAt = nowS();
  turn.durationMs = Date.now() - started;
  appendRollout({ type: 'wandr_fake_turn', payload: turn });
  thread.turns.push(turn);
  current = null;
  notify('thread/status/changed', { threadId: thread.id, status: { type: 'idle' } });
  notify('turn/completed', { threadId: thread.id, turn: { ...turn, items: [], itemsView: 'notLoaded' } });
  if (lateAskAfterTurn) {
    lateAskAfterTurn = false;
    await sleep(300);
    lateAsk(turn);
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
}
