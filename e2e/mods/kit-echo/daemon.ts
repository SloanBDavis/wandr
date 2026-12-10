/**
 * An agent made with the harness kit (`wandr.harness`), no ACP and no process
 * of its own: it answers in-process. What it does, by what the message says:
 *
 *   "what came before"  what the user said earlier (kept in its data folder: survives restarts)
 *   "subagent"          a sub-agent that thinks, runs a command and reports (API 1.2)
 *   "rich"              tool calls with details: a diff, a to-do list, a document, a failed
 *                       command, an image, and a Lint call (drawn by e2e/mods/inspector)
 *   "big output"        a command with 60,000 characters of output, an error at its end
 *   "hang"              a command that is never finished: the turn returns once stopped
 *   "stubborn"          the same, but the turn does not return when stopped either
 *   "serve"             starts a server in the background (stoppable, in `pids`), then answers
 *   "wait for more"     waits for a message sent in the middle of the turn (`steer`)
 *   "mode?" "effort?"   the permission mode and thinking level in effect
 *   "meta please"       renames the chat, says how full its context is, offers /kit-hello,
 *                       and ends the turn with what it used
 *   "tool"              thinks, runs a tool call (start, output, finish), then answers
 *   "permission"        asks to run a command first ("safe" in it: `echo safe`, else `rm -rf build`)
 *   "question"          asks which color, and says which was picked
 *   "tools please"      names the tool servers (MCP) it was given
 *   "weather <city>"    calls a tool named Weather (a mod draws it: e2e/mods/weather)
 *   "long"              a long answer, word by word (to be stopped)
 *   "fail"              fails the turn
 *   anything else       "You said: …"
 *
 * Its past conversations are its `history`; a side chat continues one (`fork`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessContext, HarnessSession, PermissionMode, TurnResult, Wandr } from '@wandr/mod-api';

/** What the Weather tool says, by city. */
const WEATHER: Record<string, { temp: number; high: number; low: number; sky: string }> = {
  Lisbon: { temp: 21, high: 24, low: 16, sky: 'Clear' },
  Oslo: { temp: 3, high: 5, low: -1, sky: 'Snow' },
  Atlantis: { temp: 12, high: 13, low: 11, sky: 'Underwater' },
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A 1x1 PNG. */
const DOT =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** A server that prints its port: what "serve" leaves running. */
const SERVER = `const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('kit server') });
process.stdout.write(String(s.port) + '\\n');`;

function parseSaid(text: string): string[] {
  try {
    const kept: unknown = JSON.parse(text);
    return Array.isArray(kept) ? kept.map(String) : [];
  } catch {
    return [];
  }
}

export function activate(wandr: Wandr): void {
  wandr.harness({
    id: 'kit',
    name: 'Kit Echo',
    monogram: 'Ki',
    models: [
      { id: 'echo-1', name: 'Echo 1', default: true },
      { id: 'echo-2', name: 'Echo 2', description: 'The same, louder' },
    ],
    permissionModes: ['default', 'plan'],
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    fork: true,
    detect: () => ({ available: true, version: '1.2.0' }),
    history: async (limit) => {
      const files = (await readdir(wandr.dataDir)).filter((f) => f.endsWith('.json'));
      const all = await Promise.all(
        files.map(async (f) => {
          const path = join(wandr.dataDir, f);
          const said = parseSaid(await readFile(path, 'utf8'));
          return {
            resumeId: f.slice(0, -'.json'.length),
            title: said[0] ?? 'Nothing yet',
            cwd: wandr.dataDir,
            updatedAt: (await stat(path)).mtimeMs,
            messageCount: said.length,
          };
        }),
      );
      return all.toSorted((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    },
    start: (context) => startSession(wandr, context),
  });
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await sleep(20);
}

async function startSession(wandr: Wandr, ctx: HarnessContext): Promise<HarnessSession> {
  const id = ctx.resumeId ?? `kit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const file = join(wandr.dataDir, `${id}.json`);
  // Continued, or a side chat's copy of the conversation it forks.
  const from = ctx.resumeId ?? ctx.forkFrom;
  const said =
    from === undefined
      ? []
      : parseSaid(await readFile(join(wandr.dataDir, `${from}.json`), 'utf8').catch(() => '[]'));
  ctx.emit.sessionId(id);
  let model = ctx.model ?? 'echo-1';
  let mode: PermissionMode = ctx.permissionMode;
  let effort = ctx.effort ?? 'low';
  let stopped = false;
  /** Messages steered in, and the turn that waits for one. */
  const steered: string[] = [];
  let wake: (() => void) | undefined;
  /** Resolved when the chat is closed. */
  let gone: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => {
    gone = resolve;
  });
  const servers = new Set<ChildProcess>();

  const say = async (text: string): Promise<void> => {
    for (const word of text.split(/(?<= )/)) {
      if (stopped) return;
      ctx.emit.text(model === 'echo-2' ? word.toUpperCase() : word);
      await sleep(15);
    }
  };

  /** Rich tool details (API 1.2), each call finished at once. */
  const rich = async (): Promise<void> => {
    ctx.emit
      .tool({
        name: 'Edit',
        detail: { type: 'diff', path: 'src/app.ts', before: 'one\ntwo\n', after: 'one\nthree\nfour\n' },
      })
      .finish();
    ctx.emit
      .tool({
        name: 'Todo',
        title: 'Plan',
        detail: {
          type: 'todos',
          todos: [
            { text: 'Read the code', status: 'completed' },
            { text: 'Write the fix', status: 'in_progress' },
          ],
        },
      })
      .finish();
    ctx.emit
      .tool({
        name: 'Document',
        detail: { type: 'document', path: join(ctx.cwd, 'plan.md'), text: '# Release plan\n\nShip it.' },
      })
      .finish();
    ctx.emit
      .tool({ name: 'Bash', detail: { type: 'command', command: 'npm test' } })
      .finish({ output: '1 failed\n', exitCode: 1 });
    ctx.emit.tool({ name: 'Screenshot', images: [{ data: DOT, name: 'dot.png' }] }).finish();
    ctx.emit
      .tool({
        name: 'Lint',
        title: 'src/app.ts',
        input: { config: '{ "semi": true }' },
        detail: { type: 'diff', path: 'src/app.ts', patch: '@@ -1 +1 @@\n-let a = 1\n+const a = 1;\n' },
        images: [{ data: DOT, name: 'lint.png' }],
      })
      .finish({ output: '\u001b[31m1 problem\u001b[0m fixed' });
    await say('Done with the rich tools.');
  };

  /** A server left running: Stop (or closing the chat) ends it. */
  const serve = async (): Promise<void> => {
    const child = spawn(process.execPath, ['-e', SERVER], { stdio: ['ignore', 'pipe', 'ignore'] });
    servers.add(child);
    const port = await new Promise<string>((resolve) => {
      child.stdout.once('data', (b: Buffer) => resolve(b.toString().trim()));
    });
    const call = ctx.emit.tool({
      name: 'Serve',
      title: 'kit serve',
      detail: { type: 'command', command: 'kit serve', background: true },
      stop: () => {
        child.kill();
      },
    });
    call.update({ output: `listening on ${port}\n` });
    child.once('exit', () => {
      servers.delete(child);
      call.finish({ output: `listening on ${port}\nstopped\n`, exitCode: 0 });
    });
    await say(`Serving on ${port}.`);
  };

  const answer = async (text: string): Promise<TurnResult | undefined> => {
    if (/what came before/i.test(text)) {
      await say(`Before this you said: ${said.map((s) => `"${s}"`).join(', ')}`);
    } else if (/subagent/i.test(text)) {
      const agent = ctx.emit.subagent({ title: 'Look around', prompt: 'List the files in src' });
      agent.emit.thinking('Listing src.');
      const ls = agent.emit.tool({ name: 'Bash', detail: { type: 'command', command: 'ls src' } });
      await sleep(40);
      ls.finish({ output: 'index.ts\n', exitCode: 0 });
      agent.emit.text('src has index.ts.');
      agent.finish({ output: 'src has index.ts.' });
      await say('The agent looked around.');
    } else if (/rich/i.test(text)) {
      await rich();
    } else if (/big output/i.test(text)) {
      ctx.emit
        .tool({ name: 'Bash', detail: { type: 'command', command: 'cat build.log' } })
        .finish({ output: `${'x'.repeat(60_000)}\nERROR at the very end`, exitCode: 1 });
      await say('That log was long.');
    } else if (/hang/i.test(text)) {
      ctx.emit
        .tool({ name: 'Bash', detail: { type: 'command', command: 'sleep 600' } })
        .update({ output: 'zzz\n' });
      await until(() => stopped);
    } else if (/stubborn/i.test(text)) {
      ctx.emit.tool({ name: 'Bash', detail: { type: 'command', command: 'sleep 900' } });
      await closed;
    } else if (/serve/i.test(text)) {
      await serve();
    } else if (/wait for more/i.test(text)) {
      await say('Waiting for more.');
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (steered.length > 0 || stopped) resolve();
      });
      wake = undefined;
      const more = steered.splice(0);
      await say(more.length === 0 ? 'Stopped waiting.' : `You also said: ${more.join(', ')}`);
    } else if (/mode\?/i.test(text)) {
      await say(`Mode: ${mode}`);
    } else if (/effort\?/i.test(text)) {
      await say(`Effort: ${effort}`);
    } else if (/meta please/i.test(text)) {
      ctx.emit.meta({
        title: 'Kit renamed this',
        context: { tokens: 1200, window: 200_000 },
        commands: [{ name: 'kit-hello', description: 'Says hello' }],
      });
      await say('Updated.');
      return {
        costUsd: 0.25,
        inputTokens: 100,
        outputTokens: 20,
        contextTokens: 1500,
        contextWindow: 200_000,
      };
    } else if (/^weather /i.test(text)) {
      const city = text.slice('weather '.length).trim();
      const tool = ctx.emit.tool({ name: 'Weather', title: city, input: { city, units: 'celsius' } });
      await sleep(80);
      const known = WEATHER[city];
      if (known === undefined) tool.finish({ output: 'No such place', status: 'error' });
      else tool.finish({ output: JSON.stringify(known) });
      await say(
        known === undefined ? `I could not find ${city}.` : `It is ${known.temp} degrees in ${city}.`,
      );
    } else if (/tools please/i.test(text)) {
      await say(`My tools: ${ctx.tools.map((t) => `${t.name} (${t.command})`).join(', ')}`);
    } else if (/tool/i.test(text)) {
      ctx.emit.thinking('Looking at the files first.');
      const tool = ctx.emit.tool({ name: 'Bash', title: 'ls src', input: { command: 'ls src' } });
      await sleep(60);
      tool.update({ output: 'index.ts\n' });
      await sleep(60);
      tool.finish({ output: 'index.ts\nmain.ts\n' });
      await say('There are two files in src.');
    } else if (/permission/i.test(text)) {
      const command = /safe/i.test(text) ? 'echo safe' : 'rm -rf build';
      const decision = await ctx.emit.permission({ tool: 'Bash', title: command, input: { command } });
      if (decision === 'allow') {
        const tool = ctx.emit.tool({ name: 'Bash', input: { command } });
        tool.finish({ output: command === 'echo safe' ? 'safe\n' : '' });
      }
      await say(decision === 'allow' ? `Ran ${command}.` : `Did not run ${command}.`);
    } else if (/question/i.test(text)) {
      const answers = await ctx.emit.question([
        {
          question: 'Which color?',
          header: 'Color',
          options: [{ label: 'Red' }, { label: 'Blue', description: 'Like the sky' }],
        },
      ]);
      await say(answers === undefined ? 'No answer.' : `You picked ${answers['Which color?'] ?? 'nothing'}.`);
    } else if (/long/i.test(text)) {
      await say(Array.from({ length: 400 }, (_, i) => `word${i} `).join(''));
    } else if (/fail/i.test(text)) {
      throw new Error('the kit harness failed on purpose');
    } else {
      await say(`You said: ${text}`);
    }
    return undefined;
  };

  return {
    async send(text) {
      stopped = false;
      const result = await answer(text);
      said.push(text);
      await writeFile(file, JSON.stringify(said));
      return result;
    },
    steer(text) {
      steered.push(text);
      wake?.();
    },
    interrupt() {
      stopped = true;
      wake?.();
    },
    setModel(next) {
      model = next;
    },
    setPermissionMode(next) {
      mode = next;
    },
    setEffort(next) {
      effort = next;
    },
    pids: () => [...servers].flatMap((c) => (c.pid === undefined ? [] : [c.pid])),
    dispose() {
      stopped = true;
      wake?.();
      gone?.();
      for (const c of servers) c.kill();
    },
  };
}
