#!/usr/bin/env bun
// Scripted stand-in for `pi --mode rpc` (pi 1.1.0, docs/rpc.md, rpc-commands.md and json.md
// of @earendil-works/pi-coding-agent): JSON records over stdio, commands with an `id`
// answered by a `response`, session events, extension UI requests. It keeps a session
// file like pi's (~/.pi/agent/sessions/--<cwd>--/<time>_<id>.jsonl) so reopening and
// "All chats" work. Dependency-free; bun or node.
/* oxlint-disable no-await-in-loop -- a scripted agent streams sequentially on purpose */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot } from './boot.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('1.1.0\n');
  process.exit(0);
}
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (flag('--mode') !== 'rpc') {
  process.stderr.write('fake-pi only implements --mode rpc\n');
  process.exit(2);
}
boot('fake-pi');

const speed = Number(process.env.FAKE_SPEED ?? 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));
const cwd = process.cwd();

const MODELS = [
  {
    id: 'fake-sonnet',
    name: 'Fake Sonnet',
    provider: 'anthropic',
    api: 'anthropic-messages',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200000,
    maxTokens: 16384,
    thinkingLevelMap: { off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' },
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    id: 'fake/mini',
    name: 'Fake Mini',
    provider: 'openrouter',
    api: 'openai-completions',
    reasoning: false,
    input: ['text'],
    contextWindow: 128000,
    maxTokens: 8192,
    cost: { input: 0.1, output: 0.4, cacheRead: 0, cacheWrite: 0 },
  },
];
const levelsOf = (m) => (m.reasoning ? Object.keys(m.thinkingLevelMap) : ['off']);
const byKey = (key) => MODELS.find((m) => `${m.provider}/${m.id}` === key);
let model = byKey(flag('--model') ?? '') ?? MODELS[0];
let thinking = flag('--thinking') ?? (model.reasoning ? 'medium' : 'off');

// ---------------------------------------------------------------- session file
const noSession = argv.includes('--no-session');
const sessionId = flag('--session-id') ?? randomUUID();
const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
const sessionsDir = path.join(
  agentDir,
  'sessions',
  `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`,
);
function findFile() {
  try {
    const name = fs.readdirSync(sessionsDir).find((n) => n.endsWith(`_${sessionId}.jsonl`));
    return name ? path.join(sessionsDir, name) : undefined;
  } catch {
    return undefined;
  }
}
let sessionFile = noSession ? undefined : findFile();
let lastEntry = null;
/** What the user said in this session, oldest first (for `what came before`). */
const prompts = [];
if (sessionFile) {
  const entries = fs.readFileSync(sessionFile, 'utf8').trim().split('\n').map(JSON.parse);
  lastEntry = entries.at(-1).id ?? null;
  for (const e of entries) if (e.message?.role === 'user') prompts.push(e.message.content[0].text);
}
function persist(entry) {
  if (noSession) return;
  if (!sessionFile) {
    fs.mkdirSync(sessionsDir, { recursive: true });
    sessionFile = path.join(
      sessionsDir,
      `${new Date().toISOString().replace(/[:.]/g, '-')}_${sessionId}.jsonl`,
    );
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
    );
  }
  const id = randomUUID().slice(0, 8);
  fs.appendFileSync(
    sessionFile,
    `${JSON.stringify({ ...entry, id, parentId: lastEntry, timestamp: new Date().toISOString() })}\n`,
  );
  lastEntry = id;
}

// ---------------------------------------------------------------- output
const out = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const respond = (id, command, data) =>
  out({ id, type: 'response', command, success: true, ...(data === undefined ? {} : { data }) });
const fail = (id, command, error) => out({ id, type: 'response', command, success: false, error });

const usage = (input, output) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: {
    input: input * 3e-6,
    output: output * 15e-6,
    cacheRead: 0,
    cacheWrite: 0,
    total: input * 3e-6 + output * 15e-6,
  },
});

let running = null; // { aborted }
const uiWaiters = new Map();

/** One assistant message: thinking, text, tool calls; its message events and a persisted entry. */
async function assistant(blocks, { stopReason = 'stop', errorMessage } = {}) {
  const base = {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
  };
  out({
    type: 'message_start',
    message: { ...base, content: [], usage: usage(0, 0), stopReason: 'pending' },
  });
  const content = [];
  for (const [i, b] of blocks.entries()) {
    if (running?.aborted) break;
    if (b.type === 'text' || b.type === 'thinking') {
      const key = b.type === 'text' ? 'text' : 'thinking';
      out({
        type: 'message_update',
        usage: usage(0, 0),
        assistantMessageEvent: { type: `${key}_start`, contentIndex: i },
      });
      let acc = '';
      for (const w of b[key].split(/(?<= )/)) {
        if (running?.aborted) break;
        acc += w;
        out({
          type: 'message_update',
          usage: usage(0, 0),
          assistantMessageEvent: { type: `${key}_delta`, contentIndex: i, delta: w },
        });
        await sleep(b.delay ?? 30);
      }
      out({
        type: 'message_update',
        usage: usage(0, 0),
        assistantMessageEvent: { type: `${key}_end`, contentIndex: i, content: acc },
      });
      content.push({ type: b.type, [key]: acc });
    } else if (b.type === 'toolCall') {
      out({
        type: 'message_update',
        usage: usage(0, 0),
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: i, id: b.id, toolName: b.name },
      });
      out({
        type: 'message_update',
        usage: usage(0, 0),
        assistantMessageEvent: {
          type: 'toolcall_end',
          contentIndex: i,
          toolCall: { type: 'toolCall', id: b.id, name: b.name, arguments: b.arguments },
        },
      });
      content.push({ type: 'toolCall', id: b.id, name: b.name, arguments: b.arguments });
    }
  }
  const aborted = running?.aborted === true;
  const message = {
    ...base,
    content,
    usage: usage(1200, 85),
    stopReason: aborted ? 'aborted' : stopReason,
    ...(errorMessage ? { errorMessage } : {}),
  };
  out({ type: 'message_end', message });
  persist({ type: 'message', message });
  return message;
}

/** Runs one tool call: start, a partial result or two, the end, and its toolResult entry. */
async function tool(id, name, args, result, { isError = false, partials = [] } = {}) {
  out({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });
  for (const p of partials) {
    await sleep(300);
    out({
      type: 'tool_execution_update',
      toolCallId: id,
      toolName: name,
      args,
      partialResult: { content: [{ type: 'text', text: p }], details: {} },
    });
  }
  await sleep(200);
  out({ type: 'tool_execution_end', toolCallId: id, toolName: name, result, isError, durationMs: 200 });
  const message = {
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    content: result.content,
    details: result.details,
    isError,
    timestamp: Date.now(),
  };
  out({ type: 'message_start', message });
  out({ type: 'message_end', message });
  persist({ type: 'message', message });
}

const callId = () => `call_${randomUUID().slice(0, 8)}`;

function ask(method, fields) {
  const id = randomUUID();
  out({ type: 'extension_ui_request', id, method, ...fields });
  return new Promise((resolve) => uiWaiters.set(id, resolve));
}

/** Says `stderr` and exits with `code` in the middle of the turn. */
function die(stderr, code) {
  process.stderr.write(stderr, () => process.exit(code));
  return new Promise(() => {});
}

/** The MCP servers the extensions given with `-e` register (as pi.registerMcpServer). */
async function mcpServers() {
  const names = [];
  const api = { registerMcpServer: (name) => names.push(name) };
  for (const [i, a] of argv.entries()) {
    if (a !== '-e' && a !== '--extension') continue;
    const mod = await import(argv[i + 1]);
    await mod.default(api);
  }
  return names;
}

const SCENARIOS = [
  [
    /list your mcp servers/i,
    async () => {
      const names = await mcpServers();
      await assistant([{ type: 'text', text: `MCP servers: ${names.join(', ') || 'none'}.` }]);
    },
  ],
  [
    // An error of pi's own (a settings file it cannot parse), on a Node that is new enough.
    /crash/i,
    async () => {
      await assistant([{ type: 'text', text: 'Starting, this will go badly: one two three.', delay: 300 }]);
      await die('SyntaxError: Unexpected token } in JSON at position 12\n\nNode.js v24.1.0\n', 3);
    },
  ],
  [
    // What pi 1.7.0 prints on a Node that is too old for it (23.3).
    /old node/i,
    async () => {
      await die(
        "TypeError: Cannot read properties of undefined (reading 'bind')\n    at node_modules/undici/lib/interceptor/decompress.js\n\nNode.js v23.3.0\n",
        1,
      );
    },
  ],
  [
    /run tests|edit/i,
    async () => {
      await assistant([{ type: 'text', text: 'I will run the tests and fix add. ' }]);
      const b = callId();
      await assistant([{ type: 'toolCall', id: b, name: 'bash', arguments: { command: 'npm test' } }], {
        stopReason: 'toolUse',
      });
      const outText = '> fake@1.0.0 test\n✔ adds numbers\n✖ parses config';
      await tool(
        b,
        'bash',
        { command: 'npm test' },
        {
          content: [{ type: 'text', text: `${outText}\n\nCommand exited with code 1` }],
          structuredContent: { output: outText, exit_code: 1, truncated: false, wall_time_seconds: 0.4 },
        },
        { isError: true, partials: ['> fake@1.0.0 test\n✔ adds numbers'] },
      );
      const e = callId();
      const patch =
        '===================================================================\n--- src/math.js\n+++ src/math.js\n@@ -1,3 +1,3 @@\n export function add(a, b) {\n-  return a - b;\n+  return a + b;\n }\n';
      await assistant(
        [
          {
            type: 'toolCall',
            id: e,
            name: 'edit',
            arguments: {
              path: 'src/math.js',
              edits: [{ oldText: '  return a - b;', newText: '  return a + b;' }],
            },
          },
        ],
        { stopReason: 'toolUse' },
      );
      await tool(
        e,
        'edit',
        { path: 'src/math.js', edits: [{ oldText: '  return a - b;', newText: '  return a + b;' }] },
        {
          content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/math.js.' }],
          details: { patch, diff: '' },
        },
      );
      const r = callId();
      await assistant([{ type: 'toolCall', id: r, name: 'read', arguments: { path: 'src/math.js' } }], {
        stopReason: 'toolUse',
      });
      await tool(
        r,
        'read',
        { path: 'src/math.js' },
        { content: [{ type: 'text', text: 'export function add(a, b) {\n  return a + b;\n}\n' }] },
      );
      await assistant([{ type: 'text', text: 'Fixed **add**: it subtracted.' }]);
    },
  ],
  [
    /ask me/i,
    async () => {
      await assistant([{ type: 'text', text: 'One question first.' }]);
      const r = await ask('select', { title: 'Which database?', options: ['Postgres', 'SQLite'] });
      await assistant([
        { type: 'text', text: r.cancelled ? 'You did not choose.' : `You picked ${r.value}.` },
      ]);
    },
  ],
  [
    /long/i,
    async () => {
      const words = Array.from({ length: 100 }, (_, i) => `word${i + 1}`).join(' ');
      await assistant([{ type: 'text', text: `Here is a long answer: ${words}.`, delay: 100 }]);
    },
  ],
  [/thinking level/i, () => assistant([{ type: 'text', text: `Thinking level: **${thinking}**.` }])],
  [
    // What the session held before this prompt: shows that a reopened session is the same conversation.
    /what came before/i,
    async () => {
      const earlier = prompts.slice(0, -1).map((p) => `"${p}"`);
      await assistant([
        {
          type: 'text',
          text: earlier.length ? `Before this you said: ${earlier.join(', ')}` : 'Nothing came before.',
        },
      ]);
    },
  ],
  [
    /fail|broken/i,
    async () => {
      await assistant([], {
        stopReason: 'error',
        errorMessage:
          '402 {"error":{"message":"{\\n  \\"error\\": {\\n    \\"code\\": 402,\\n    \\"message\\": \\"Your prepayment credits are depleted.\\"\\n  }\\n}\\n","code":402}}',
      });
    },
  ],
];

async function runPrompt(id, text, images) {
  running = { aborted: false };
  respond(id, 'prompt', { disposition: 'started' });
  out({ type: 'agent_start' });
  const user = {
    role: 'user',
    content: [{ type: 'text', text }, ...(images ?? [])],
    timestamp: Date.now(),
  };
  out({ type: 'message_start', message: user });
  out({ type: 'message_end', message: user });
  persist({ type: 'message', message: user });
  prompts.push(text);
  const found = SCENARIOS.find(([re]) => re.test(text));
  if (found) await found[1]();
  else
    await assistant([
      ...(thinking !== 'off' ? [{ type: 'thinking', thinking: 'A short answer will do.' }] : []),
      { type: 'text', text: `You said: ${text}${images?.length ? ` [with ${images.length} image(s)]` : ''}` },
    ]);
  const aborted = running.aborted;
  running = null;
  out({ type: 'agent_end', messages: [], willRetry: false });
  out({ type: 'agent_settled', aborted });
}

// ---------------------------------------------------------------- input
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).replace(/\r$/, '');
    buf = buf.slice(nl + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));

async function handle(c) {
  const { id, type } = c;
  switch (type) {
    case 'get_state':
      return respond(id, type, {
        model,
        thinkingLevel: thinking,
        isStreaming: running !== null,
        isCompacting: false,
        sessionFile,
        sessionId,
        messageCount: 0,
        pendingMessageCount: 0,
        autoCompactionEnabled: true,
      });
    case 'get_available_models':
      return respond(id, type, { models: MODELS });
    case 'get_available_thinking_levels':
      return respond(id, type, { levels: levelsOf(model) });
    case 'get_commands':
      return respond(id, type, {
        commands: [
          {
            name: 'fix-tests',
            description: 'Fix failing tests',
            source: 'prompt',
            sourceInfo: { scope: 'project' },
          },
          {
            name: 'mcp',
            description: 'Manage MCP servers',
            source: 'extension',
            sourceInfo: { scope: 'temporary' },
          },
        ],
      });
    case 'set_model': {
      const m = MODELS.find((x) => x.provider === c.provider && x.id === c.modelId);
      if (!m) return fail(id, type, `Model not found: ${c.provider}/${c.modelId}`);
      model = m;
      if (!levelsOf(m).includes(thinking)) thinking = levelsOf(m)[0];
      return respond(id, type, m);
    }
    case 'set_thinking_level':
      thinking = c.level;
      out({ type: 'thinking_level_changed', level: c.level });
      return respond(id, type);
    case 'get_session_stats':
      return respond(id, type, {
        sessionId,
        contextUsage: { tokens: 1285, contextWindow: model.contextWindow, percent: 1 },
      });
    case 'prompt':
      if (running) return fail(id, type, 'Agent is already streaming; specify streamingBehavior');
      return runPrompt(id, c.message, c.images);
    case 'abort':
      if (running) running.aborted = true;
      for (const [uid, resolve] of uiWaiters) {
        uiWaiters.delete(uid);
        resolve({ cancelled: true });
      }
      await sleep(50);
      return respond(id, type);
    case 'extension_ui_response': {
      const resolve = uiWaiters.get(id);
      uiWaiters.delete(id);
      resolve?.(c);
      return undefined;
    }
    default:
      return fail(id, type, `Unknown command: ${type}`);
  }
}
