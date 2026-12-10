# Mods

A mod adds to wandr without changing wandr: an agent, slash commands, tools for agents, rules for approvals, hooks on every turn, a theme, and code in the app itself: buttons, panes and its own views of tool calls. Mods keep working when wandr updates. What a mod adds shows on every device: its agents, commands, theme and web code are on your phone too.

```sh
wandr mod new my-mod                  # a working mod to start from, installed and on
wandr mod add ./my-mod                # install a folder (a copy)
wandr mod add https://github.com/you/my-mod   # or clone a repository
wandr mod list
```

This page is the reference for writing one. To use mods, see the [guide](guide.md#mods).

- [What a mod is](#what-a-mod-is)
- [mod.json](#modjson)
- [Agents without code](#agents-without-code)
- [Daemon code](#daemon-code)
- [The API, version 1](#the-api-version-1)
- [Web code](#web-code)
- [Themes](#themes)
- [Compatibility](#compatibility)
- [When something goes wrong](#when-something-goes-wrong)
- [Safety](#safety)
- [The CLI](#the-cli)

## What a mod is

A folder with a `mod.json`. Installed, it lives in `~/.wandr/mods/<id>/` (or `$WANDR_HOME/mods/<id>/`):

```
my-mod/
  mod.json          what it is, which API it needs, what it adds
  daemon.ts         code wandr runs on the computer (optional)
  web.tsx           code the app runs, on every device (optional)
  theme.css         a stylesheet for the app (optional)
```

A mod can be any of these at once: agents listed in its manifest (no code), daemon code that uses the API, web code, a theme.

## mod.json

```json
{
  "id": "acme",
  "name": "Acme",
  "version": "1.2.0",
  "description": "The Acme agent, and /ticket to start on a ticket.",
  "api": "^1.1",
  "harnesses": [{ "id": "acme", "name": "Acme Agent", "command": "acme", "args": ["--acp"] }],
  "daemon": "daemon.ts",
  "web": "web.tsx",
  "theme": "theme.css"
}
```

| Key           | Required | What                                                                                                                                                                   |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | yes      | Lowercase letters, digits, `.`, `_`, `-` (64 at most). The folder it is installed in has this name.                                                                    |
| `name`        | yes      | Shown in Settings and the CLI.                                                                                                                                         |
| `version`     | yes      | The mod's own version, like `1.2.0`.                                                                                                                                   |
| `description` | no       | One or two sentences.                                                                                                                                                  |
| `api`         | yes      | The [mod API](#compatibility) versions it works with: a semver range, almost always `^1`. A wandr that has no version in the range does not load the mod and says why. |
| `harnesses`   | no       | [Agents without code](#agents-without-code).                                                                                                                           |
| `daemon`      | no       | A `.ts`, `.mts`, `.js` or `.mjs` file in the mod's folder: its [code](#daemon-code).                                                                                   |
| `web`         | no       | A `.tsx`, `.ts`, `.jsx` or `.js` file in the mod's folder: its [code in the app](#web-code). Needs `"api": "^1.1"`.                                                    |
| `theme`       | no       | A `.css` file in the mod's folder: its [theme](#themes).                                                                                                               |

A mod must add something: harnesses, code, web code or a theme. Paths are relative to the mod's folder and must stay inside it. Keys wandr does not know are ignored.

## Agents without code

Any agent that speaks the [Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) needs no code: list it under `harnesses`, in the same shape as an `agents.json` entry.

```json
"harnesses": [
  {
    "id": "acme",
    "name": "Acme Agent",
    "command": "acme",
    "args": ["--acp"],
    "env": { "ACME_QUIET": "1" },
    "monogram": "Ac",
    "versionArgs": ["--version"]
  }
]
```

- `id` and `command` are required: the command is a program on your PATH, an absolute path, or `./something` in the mod's folder. `name` is what the picker shows (the id when absent).
- `args`, `env`: how to start it. `versionArgs`: what prints its version (default `--version`, `null` for none). `monogram`: two letters for its glyph. `shortName`: its name where space is short.
- How it behaves, where the agent cannot say so itself (below): `promptsAnytime` (a `session/prompt` sent while one runs ends that one and the agent turns to the new one, so a message typed during a turn goes out after the current step), `stopsBackground` (its cancel also stops what it runs in the background; the app warns before Stop), `loginArgs` (the arguments of its sign-in in a terminal, for the "log in first" notice when it advertises no terminal auth method), `errorReplyPrefix` (an agent message starting with this text that ends a turn is a failure: the turn ends as an error), `artifactRoots` (folders, absolute or `~/…`, it saves documents and images to: the ones it links to are shown in the chat) and `ptyTerminals` (the commands it runs through ACP's `terminal/create` get a pseudo-terminal instead of pipes).
- `WANDR_<ID>_BIN` (for `acme`: `WANDR_ACME_BIN`) runs another binary in its place, as for the agents built into wandr.
- Its id must not be the id of an agent wandr has (`claude`, `codex`, `gemini`, …), one in `agents.json`, or another mod's. If it is, the mod is not loaded and says why.

It then works like the ACP agents built into wandr: models, modes, approvals, questions, slash commands and resuming come from the agent. wandr's MCP servers (its own tools, and the ones mods add with `wandr.tools`) come in `mcpServers` of `session/new`, `session/load` and `session/resume`.

### wandr's conventions for ACP agents

ACP v1 has no words for sub-agents, work in the background or messages that join a running turn. An agent that wants these in wandr can say them in `_meta`, ACP's extension field. An agent that does none of this works as before.

**What it says of itself**, in its `initialize` answer:

```json
"agentCapabilities": {
  "_meta": {
    "wandr": {
      "shortName": "Acme",
      "promptsAnytime": false,
      "stopsBackground": false,
      "stopTask": true,
      "steer": { "duringToolCalls": false }
    }
  }
}
```

`shortName`, `promptsAnytime` and `stopsBackground` mean what they mean in the entry above (the entry wins where both say). The app shows them from the agent's last start on. `stopTask` and `steer` are below.

**A tool call's `_meta.wandr`** (in `tool_call` and `tool_call_update`; each key may also stand at the top of `_meta`):

- `role: "subagent"`: the call runs a sub-agent. It is shown as a sub-agent's card (its title from `rawInput.description`, else the call's title) until the call ends. Its last message is its report when the call itself returns no output.
- `parentToolCallId`: the call belongs to that one. It is shown inside its card. A message of the sub-agent's (`agent_message_chunk`, `agent_thought_chunk`) carries the same key in its own `_meta`, and is shown in the card too, not in the chat.
- `background: true`: the call goes on in the background. It stays open (`in_progress`) while it runs; the app shows it above the message box with its output, a turn may end while it runs, and Stop leaves it running unless the agent says `stopsBackground`. The agent ends it with an update of its own. While only such work runs, a message typed then is sent as a new `session/prompt` (an agent that refuses one while its turn is open should say `promptsAnytime: false` and not mark work it cannot take a prompt beside).
- `stoppable: true`: the call can be stopped alone, when the agent also said `stopTask`. wandr then sends the request `_wandr/stop_task` `{ sessionId, toolCallId }`; the agent stops it, answers `{}`, and ends the call with an update (`failed`, with what it printed).

**Messages for the running turn** (`steer`): a message typed while the agent works is sent at once as the request `_wandr/steer` `{ sessionId, prompt }` (`prompt` as in `session/prompt`). The agent answers `{}` once it has taken the message into the turn (between two steps, or while one of its tool calls runs too when it said `duringToolCalls: true`), and the turn goes on: the running `session/prompt` is answered when all of it is done. In the chat, the turn so far ends where the message was taken, and the rest is the message's turn. When the turn ended before the agent could take it, it answers with an error, and the message goes out as a prompt of its own.

ACP sends extension methods with a leading `_`: an agent receives `_wandr/stop_task` and `_wandr/steer` as they are written here.

**Long ids**: a `toolCallId` may be any length. wandr names its items with a short hash of one longer than 64 characters, and gives the agent its own id back.

**Commands in terminals wandr runs** (`terminal/create`): through pipes, as UTF-8 text; a command line with spaces or shell syntax and no `args` runs in the user's login shell. A tool call may name its terminal after the command started, or after it ended: what it printed is shown all the same. Stopping such a call alone stops its process group (`SIGTERM`, then `SIGKILL`), as `terminal/kill` and `terminal/release` do. A terminal that needs a TTY asks for one with `_meta.wandr.pty` in `terminal/create` (`true`, or `{ "cols": 120, "rows": 40 }`); `ptyTerminals` in the entry gives every one of the agent's a TTY.

## Daemon code

The `daemon` file runs inside wandr's process on your computer. wandr runs TypeScript itself: no build step. It must export a function named `activate`:

```ts
import type { Wandr } from './wandr-mod-api.ts';

export function activate(wandr: Wandr) {
  wandr.command({
    name: 'ticket',
    description: 'Start on a ticket',
    argumentHint: '<id>',
    run: ({ args }) => ({ send: `Read ticket ${args} in TICKETS.md and make a plan.` }),
  });

  // Optional: undo what activate started (timers, servers).
  return () => {};
}
```

- `activate` is a named export (not `export default`). It may be `async`; wandr waits up to 10 seconds for it. What it returns, if it is a function, is called when the mod stops: switched off, removed, or wandr quits.
- `wandr mod new` writes `wandr-mod-api.ts` next to `daemon.ts`: the API's types, for your editor. Import them with `import type`, so the file is never loaded. The same types are in the `@wandr/mod-api` package of wandr's repository.
- Your code can import Node and Bun modules, and files of its own folder. A `node_modules` folder in the mod works too; wandr installs nothing.
- wandr loads a mod's code once per run. After you change it, restart wandr: until then Settings and `wandr mod list` say so. Switching a mod off and on again, or a change to its `mod.json` or theme, takes effect at once.

## The API, version 1

Everything a mod can use is the `wandr` object `activate` gets. Its types: [packages/mod-api/src/index.ts](../packages/mod-api/src/index.ts). Anything else you can reach from a mod's code is not part of the API and may change in any release.

Everything a mod adds through it goes away when the mod stops.

### About the mod

| Property        | What                                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wandr.api`     | The API version given to the mod, e.g. `"1.2.0"`.                                                                                                    |
| `wandr.version` | wandr's version, for messages. Decide what to use by `api`, not by this.                                                                             |
| `wandr.mod`     | `{ id, dir }`: the mod's id and the folder it is installed in.                                                                                       |
| `wandr.dataDir` | A folder for the mod's own files: `~/.wandr/mod-data/<id>/`. Kept when wandr or the mod updates, and when the mod is removed (`--purge` deletes it). |
| `wandr.log`     | `info`, `warn`, `error`: to wandr's log, marked with the mod's id.                                                                                   |

### Slash commands

```ts
wandr.command({
  name: 'standup',
  description: 'What I did since yesterday',
  run: async ({ chatId, agent, cwd, args }) => {
    const log = await gitLog(cwd);
    return { send: `Write my standup from these commits:\n${log}` };
  },
});
```

A command is offered in the `/` menu of every chat, with every agent, under "Mods". It runs on the computer when a message starting with `/name` is sent, before the agent sees anything. `run` returns:

- `{ send: 'text' }`: the agent gets this text as the message; the chat shows what you typed.
- `{ note: 'text' }`: shown in the chat; the agent gets nothing.
- nothing: the agent gets nothing.

A command that throws, or takes longer than 30 seconds, shows its error in the chat. A mod's command with the name of an agent's own command takes its place.

### Approvals

```ts
wandr.permissions((ask) => {
  if (ask.command?.startsWith('npm test')) return 'allow';
  if (ask.command?.includes('rm -rf /')) return 'deny';
  return undefined; // ask me
});
```

Asked before you are, whenever an agent wants approval, for every agent. `ask` has `chatId`, `agent`, `cwd`, `tool` ("Bash", "Edit", …), `title`, `command` (for a shell command) and `input`. Return `'allow'` or `'deny'` to decide, or `undefined` to leave it to you. The chat shows that the mod decided: "Allowed Bash `npm test` by Acme".

With several mods, the first answer wins, in the order of the mods' ids. A policy that throws or takes longer than 5 seconds leaves it to you.

### Turn hooks

```ts
wandr.on('turnStart', ({ chatId, agent, cwd, text }) => { … });
wandr.on('turnEnd', ({ chatId, agent, cwd, outcome, error, reply, durationMs }) => { … });
```

`turnStart`: a message goes to a chat's agent (`text` is what the agent gets). `turnEnd`: the turn ended, `outcome` is `completed`, `interrupted` or `error`; `reply` is the agent's last message in it. Hooks are not awaited: they cannot hold a turn up. They are plain data: changing them changes nothing.

API 1.2: what commands, approvals and hooks get also says the chat's `status` (`idle`, `running`, `waiting`, `exited`, `error`) as of the call, and its `model` when the agent has said it.

### Tools for agents

```ts
wandr.tools({ name: 'notes', command: 'notes-mcp', args: ['--stdio'], env: { NOTES_DIR: wandr.dataDir } });
```

A stdio [MCP](https://modelcontextprotocol.io) server for the chats of every agent that takes MCP servers from wandr: Claude Code, and harnesses made with the kit below (in `context.tools`). The agent starts it. A chat whose agent already runs gets it when the agent next starts.

### Functions for the web code

```ts
wandr.rpc('stats', async (args, caller) => ({ pings: 3, fromPhone: !caller.local }));
```

API 1.1. A function the mod's [web code](#web-code) calls with `wandr.call('stats', args)`: see [Calling the computer](#calling-the-computer).

```ts
wandr.emit('build', { status: 'done', seconds: 42 });
```

API 1.2. An event for the web code, on every device where it listens (`wandr.on('build', …)`): see [Hearing from the computer](#hearing-from-the-computer).

### Agents with code: the harness kit

For an agent that does not speak ACP (an HTTP API, a library, a CLI with its own protocol), the harness kit turns your code into an agent of the picker:

```ts
wandr.harness({
  id: 'acme',
  name: 'Acme Agent',
  monogram: 'Ac',
  models: [
    { id: 'fast', name: 'Fast', default: true },
    { id: 'deep', name: 'Deep' },
  ],
  detect: async () => ({ available: await signedIn(), setupHint: 'Run: acme login' }),
  async start({ cwd, model, resumeId, tools, emit }) {
    const conversation = await acme.open({ cwd, model, resume: resumeId });
    emit.sessionId(conversation.id); // given back as resumeId after a restart
    return {
      async send(text) {
        for await (const event of conversation.ask(text)) {
          if (event.type === 'text') emit.text(event.delta);
          if (event.type === 'run') {
            if ((await emit.permission({ tool: 'Bash', title: event.command, input: event })) === 'deny')
              continue;
            const call = emit.tool({ name: 'Bash', input: { command: event.command } });
            call.finish({ output: await event.run() });
          }
        }
      }, // the turn ends when send returns (failed if it throws)
      interrupt: () => conversation.cancel(),
      setModel: (m) => conversation.setModel(m),
      dispose: () => conversation.close(),
    };
  },
});
```

`start` runs for each chat when its first message is sent (and after wandr restarts, with the `resumeId` it reported). One `send` is one turn; the next message comes after it. `emit` tells the chat what happens:

| `emit.`                                                  | Shows                                                                                                                                                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text(chunk)`                                            | The reply, streaming.                                                                                                                                                                         |
| `thinking(chunk)`                                        | Its reasoning, streaming.                                                                                                                                                                     |
| `tool({ name, title, input })`                           | A tool call. Returns a handle: `update({ output, title })`, `finish({ status, output })`. `Bash` with `input.command`, and `Read`/`Write`/`Edit` with `input.path`, show as such.             |
| `subagent({ title, prompt })`                            | API 1.2. A sub-agent's card. Its handle has an `emit` of its own (`text`, `thinking`, `tool`, `subagent`) for what it does inside; `finish({ output })` gives its report.                     |
| `permission({ tool, title, input, detail })`             | An approval (mods' policies first). Resolves `'allow'` or `'deny'`.                                                                                                                           |
| `question([{ question, options, header, multiSelect }])` | A question card. Resolves with the answers by question text, or `undefined` if the turn was stopped.                                                                                          |
| `sessionId(id)`                                          | Its id for this conversation, given back as `resumeId`.                                                                                                                                       |
| `meta({ model, models, title, context, commands, … })`   | API 1.2. What is in effect changed: the model or the models to choose from, the chat's title, how full the context is (`{ tokens, window }`), its own slash commands, and the controls below. |
| `error(message)`                                         | An error in the chat; the turn goes on.                                                                                                                                                       |
| `done(error?)`                                           | Ends the turn now. API 1.2: or `done({ error, inputTokens, outputTokens, costUsd, contextTokens, contextWindow })`, to say what the turn used.                                                |

wandr keeps the transcript: a resumed conversation need not be replayed. When a harness throws or hangs, only its own chats are affected.

A turn's tool calls are closed with it: one still running when the turn ends is shown done if the turn completed, and failed if it was stopped or failed (wandr does not wait for a harness that forgets `finish`). A command left running in the background (`detail: { type: 'command', background: true }`) stays open until it is finished. A long `output` keeps its start and its end.

#### API 1.2: more of what an agent does

Ask for `"api": "^1.2"` to use these. Each is optional: a harness written for 1.0 or 1.1 runs as before.

**Tool details.** `emit.tool({ name, title, input, detail, images, stop })` says what a call does, so the app shows it as it shows the same thing from Claude Code. `detail` is one of:

| `detail.type` | Fields                                                   | Shown as                                         |
| ------------- | -------------------------------------------------------- | ------------------------------------------------ |
| `command`     | `command`, `cwd`, `exitCode`, `background`               | A shell command and its output.                  |
| `diff`        | `path`, and `patch` (a unified diff) or `before`/`after` | An edit: its diff, with lines added and removed. |
| `file`        | `path`, `content`                                        | A file read or written.                          |
| `todos`       | `todos: [{ text, status }]`                              | A to-do list.                                    |
| `search`      | `query`, `path`                                          | A search.                                        |
| `url`         | `url`                                                    | A page fetched.                                  |
| `document`    | `path`, `title`, `summary`, `text`, `requestFeedback`    | A document card.                                 |

`images` are `{ data }` (base64 or bytes) or `{ path }` (a file on the computer). The handle's `update` and `finish` take `detail` and `images` too, and `finish` takes a command's `exitCode` (one other than 0 marks the call failed, unless `status` says otherwise). With `stop`, the app offers Stop on the call while it runs: it stops that call alone (a sub-agent, a background command), and the turn goes on.

**Messages during a turn.** With `steer(text, attachments)` on the session, a message sent while a turn runs goes to the harness at once: the turn so far ends there, and what the harness does next belongs to the new message, until `send`'s promise settles. Without `steer`, the message waits for the turn to end.

**What a turn used.** `send` may resolve with `{ inputTokens, outputTokens, costUsd, contextTokens, contextWindow }`, shown with the turn's end (`error` in it fails the turn).

**Controls.** The chat's pickers, each with a setter on the session that is called when the user changes it, and the value picked given to `start`:

| On the harness or model                                                       | Session setter            | In `start`       |
| ----------------------------------------------------------------------------- | ------------------------- | ---------------- |
| `permissionModes: ['default', 'plan', …]` (the first is a new chat's)         | `setPermissionMode(mode)` | `permissionMode` |
| `efforts: [{ id, name }]` (on the harness, or per model with `defaultEffort`) | `setEffort(id)`           | `effort`         |
| a model's `contextSizes: [200000, 1000000]` and `defaultContextSize`          | `setContextSize(tokens)`  | `contextSize`    |
| a model's `fast: true`                                                        | `setFast(on)`             | `fast`           |

When the harness changes one itself, it says so with `emit.meta({ permissionMode, effort, contextSize, fast })`.

**Processes.** `pids()` returns the processes the session runs now: numbers for commands and shells, `{ pid, agent: true }` for an agent program. What they start counts as the chat's, so a dev server one of them starts is offered as the chat's preview.

**Past conversations and side chats.** `history(limit)` on the harness lists its conversations on this computer (`{ resumeId, title, cwd, updatedAt, messageCount }`, newest first) in "All chats", where opening one continues it with `resumeId`. With `fork: true`, a side chat starts with `forkFrom`: the id of the conversation to continue as it is now, leaving it unchanged; report the new conversation's id with `emit.sessionId`.

## Web code

The `web` file runs in the app: in a browser, the Mac app and the web app on a paired phone. It draws in the app's places (a chat's header, the chips under the message box, Settings, the foot of the sidebar), adds kinds of panes, and draws tool calls its own way. Like the daemon file, it exports `activate`:

```tsx
import type { WandrWeb } from './wandr-mod-api.ts';

export function activate(wandr: WandrWeb) {
  const { ui } = wandr;

  wandr.slot('chat.actions', ({ chat }) => (
    <ui.HeaderButton
      icon="bolt"
      label="Ask the computer"
      onClick={() =>
        wandr.call<string>('hello', { title: chat.title }).then((reply) => ui.toast(reply, 'check'))
      }
    />
  ));

  // Optional: undo what activate started (timers, listeners). What it added goes by itself.
  return () => {};
}
```

- wandr bundles it for the browser: TypeScript, JSX and the files of the mod's folder it imports, with no build step. The app loads it from `/mods/<id>/web-<hash>.js`; the hash changes with the code, so no device runs a stale copy.
- JSX makes the app's own elements. Use the hooks and components of `wandr`, not a copy of Preact or React. `wandr mod new` writes a `tsconfig.json` that type-checks JSX against the API's types.
- It runs in the page, with the same trust as the daemon code: it is installed only on the computer, with your consent, and then runs on every device that opens the app, your phone too.
- `activate` may be `async`; the app waits up to 10 seconds. It runs again on each device when the mod is switched on or its code changes, and its cleanup runs when the mod is switched off, removed or changed. None of this reloads the page.
- **The native iPhone app does not run web code.** It is not the web app: it has a mod's agents and commands, but none of its places, panes or tool views. On an iPhone, open wandr in Safari, or as the web app added to the Home Screen, to see them.

A mod's web file needs API 1.1: write `"api": "^1.1"` (`"^1.2"` for what API 1.2 adds below).

### The `wandr` object in the app

| Property                                                    | What                                                                                                                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api`, `version`                                            | The API version given to the mod (`"1.2.0"`), and wandr's version, for messages.                                                                      |
| `mod`                                                       | `{ id, name }`.                                                                                                                                       |
| `device`                                                    | `type`: `"phone"` (one column) or `"desktop"` (chats beside the sidebar), as laid out now; `computer`: true on the computer itself, false on a phone. |
| `log`                                                       | `info`, `warn`, `error`: to the browser's console, marked with the mod's id.                                                                          |
| `h`, `Fragment`                                             | What JSX compiles to.                                                                                                                                 |
| `useState`, `useEffect`, `useRef`, `useMemo`, `useCallback` | The app's hooks.                                                                                                                                      |
| `ui`                                                        | The app's components (below).                                                                                                                         |
| `slot(name, Component, options?)`                           | Draws in one of the app's [places](#places).                                                                                                          |
| `pane({ id, name, icon, monogram, render })`                | A new kind of [pane](#panes).                                                                                                                         |
| `renderTool(tool, Component)`                               | Draws a [tool's calls](#tool-calls).                                                                                                                  |
| `call(name, args?)`                                         | Calls a [function of the daemon code](#calling-the-computer). Resolves with what it returns.                                                          |
| `on(name, handler)`                                         | API 1.2. Hears the daemon code's [events](#hearing-from-the-computer). Returns a function that stops it.                                              |

None of these need `this`: `const { ui, useState, call } = wandr` works.

`ui` has the app's components, so what a mod draws looks like the rest of wandr in both themes:

| Component                                                           | What                                                                                                                                                                                                                         |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`                                                            | `variant`: `primary`, `secondary` (default), `plain`, `danger`; `size`, `icon`, `block`.                                                                                                                                     |
| `HeaderButton`                                                      | A round glass button with an icon and a `label`, for `chat.actions`.                                                                                                                                                         |
| `Chip`                                                              | A chip with a `label` and an `icon`, for `composer.chips`; `on` shows it switched on.                                                                                                                                        |
| `Section`, `Row`, `SwitchRow`                                       | Grouped rows as in Settings: a `title`, a `footnote`; rows with `icon`, `subtitle`, `value`, `onClick`.                                                                                                                      |
| `Icon`, `Glyph`, `Spinner`, `Empty`                                 | An icon, a tile like the sidebar's, the activity indicator, a centered message.                                                                                                                                              |
| `sheet(Component, { title })`, `confirm({…})`, `toast(text, icon?)` | A sheet from the bottom, a confirmation, a short message at the top.                                                                                                                                                         |
| `Code`, `Diff`, `Output`, `Markdown`, `Images`                      | API 1.2. As the chat shows them: highlighted `code` (with a `language`), a unified diff (`patch`), a command's output with its ANSI colors (`text`), Markdown (`text`), and a tool call's `images`. Loaded when first drawn. |

Icons are named: `bolt`, `doc`, `flask`, `globe`, `puzzle`, … (the `IconName` type lists them all).

### Places

```tsx
wandr.slot('composer.chips', ({ insert }) => (
  <wandr.ui.Chip icon="flask" label="Add tests" onClick={() => insert('Please add tests for this change.')} />
));

wandr.slot('settings.section', () => <wandr.ui.Row icon="bolt" title="Pings" value="3" />, {
  title: 'Shortcuts',
});
```

| Place              | Where it appears                                                                                                                               | Props                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `chat.actions`     | The header of every chat, before the app's own buttons. Draw `ui.HeaderButton`s.                                                               | `chat`: `{ chatId, agent, cwd, title, status, model }`                      |
| `composer.chips`   | The row of chips under the message box, after the app's own. Draw `ui.Chip`s.                                                                  | `chat` (absent in a new chat), `insert(text)`: adds text to the message box |
| `settings.section` | Settings (This computer), after Mods: a section of its own, titled with `options.title` or the mod's name. Draw `ui.Row`s and `ui.SwitchRow`s. | none                                                                        |
| `sidebar.footer`   | The foot of the sidebar, under the chats (hidden while searching). Draw a `ui.Row` or a `ui.Button`.                                           | none                                                                        |

Several mods can fill the same place: in the order of their ids.

API 1.2: `chat` has the chat's `status` (`idle`, `running`, `waiting`, `exited`, `error`) and its `model`, kept up to date: the place is drawn again when they change.

### Panes

```tsx
wandr.pane({
  id: 'notes',
  name: 'Notes',
  icon: 'doc',
  render: ({ sessionId, title, cwd, focused }) => <NotesList />,
});
```

A pane is offered in a new chat next to Terminal and Browser. One that is opened is kept like a chat: listed in the sidebar, tiled beside other chats on a wide screen, renamed or archived from its title, and there again after a reload or a restart of wandr. It keeps its `sessionId` for as long as it is kept: use it as a key for what the pane saves (with `call`, in the mod's data folder). wandr draws the title bar; `render` draws what is under it, on the grouped background, so `ui.Section`s look as in Settings.

While its mod is off, removed or failed, a kept pane stays in the list and says so calmly where it would be ("This pane's mod is off", with a button to switch it on, on the computer). Keep a pane's `id` the same across versions of the mod: the panes opened refer to it.

### Tool calls

```tsx
wandr.renderTool('mcp__weather__forecast', ({ input, output, status }) => (
  <Forecast input={input} output={output} loading={status === 'running'} />
));
```

Draws every call of a tool, by its name (`Bash`, `Edit`, or an MCP tool's full name), in place of the app's row, in every chat. The component gets `name`, `title`, `input`, `output` (text, cut short when long), `status` (`running`, `done`, `error`, `denied`) and `chatId`. Calls in a row that are all drawn by mods show without the app's card around them: each view draws its own.

API 1.2 adds:

- `id`, and `outputTruncated`: `output` was cut short (its start and end are kept).
- `detail`: what the call does, as the agent described it (a command, a diff with its counts, a file, a to-do list, a search, a URL, a document): see [tool details](#api-12-more-of-what-an-agent-does).
- `parentId`: the sub-agent (a `Task` call) it was made by.
- `images`: draw them with `ui.Images`, or load one with `await image.url(width)`.
- `background`: a command left running, which may outlive its turn; `stoppable` and `stop()`: stops this call alone while it runs (the turn goes on).

```tsx
wandr.renderTool('Serve', (tool) => (
  <>
    <wandr.ui.Output text={tool.output ?? ''} truncated={tool.outputTruncated} />
    {tool.stoppable && <wandr.ui.Button onClick={() => void tool.stop()}>Stop</wandr.ui.Button>}
  </>
));
```

### Calling the computer

The daemon code offers functions; the web code calls them:

```ts
// daemon.ts
wandr.rpc('stats', async (args: { since?: number }, caller) => {
  return { pings: await countPings(args.since), from: caller.local ? 'computer' : 'phone' };
});
```

```tsx
// web.tsx
const stats = await wandr.call<{ pings: number }>('stats', { since: Date.now() - 86_400_000 });
```

- Only the mod's own web code can call its functions; the arguments and the answer are JSON.
- A paired phone can call them too: `caller.local` says whether the call comes from the computer itself. Check it before doing anything a phone should not.
- What a function throws rejects the call with its message (and counts as the mod's error). A function that takes longer than 30 seconds, or one that is not there, rejects too.

### Hearing from the computer

API 1.2. The daemon code can also speak first: `wandr.emit(name, data)` sends an event to the web code on every device that listens, without being asked (a build finished, a file changed).

```ts
// daemon.ts
watcher.on('change', (file) => wandr.emit('changed', { file }));
```

```tsx
// web.tsx
wandr.slot('sidebar.footer', () => {
  const [file, setFile] = wandr.useState<string | undefined>(undefined);
  // What `on` returns stops it: here, when the component goes.
  wandr.useEffect(() => wandr.on<{ file: string }>('changed', (e) => setFile(e.file)), []);
  return <wandr.ui.Row icon="doc" title="Last change" value={file ?? '–'} />;
});
```

- `name` is letters, digits, `.`, `:`, `_` or `-`, 64 at most. `data` is JSON, at most 64 KB of it; `emit` throws when either is not. Data is optional.
- An event goes to the devices connected then whose web code listens to it: the computer sends a device a mod's events only while that device listens to at least one. A device that is not connected misses it, so an event is news, not state: keep what a device must not miss where a function (`wandr.rpc`) can read it, and read it again when the web code starts.
- `on(name, handler)` returns a function that stops it. Everything the web code listens to stops by itself when the mod stops on the device (switched off, removed or changed). What a handler throws counts as the mod's error.
- Only the mod's own web code hears its events, but on every device, a paired phone included.

### What is the API in the app

The `wandr` object, the props each place, pane and tool view gets, the `ui` components and their props, and the [design tokens](#themes). Not the app's markup, its class names, its other modules or its global variables: a mod that reaches for them may break in any release. Style what you draw with the tokens (`style={{ color: 'var(--label-2)' }}`).

## Themes

A theme is a stylesheet the app loads after its own, on every device, while the mod is on. It changes wandr's design tokens:

```css
:root[data-theme='dark'] {
  --ink: #a78bfa;
  --bg: #0c0a1a;
  --cell: #17142b;
}
:root[data-theme='light'] {
  --ink: #6d28d9;
}
```

Write the selectors as above (`:root[data-theme='dark']`, `:root[data-theme='light']`, or `:root[data-theme]` for both): they are what the app's own tokens use.

These tokens are the API, in API 1:

| Token                                                          | What                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| `--bg`, `--bg-elevated`, `--bg-grouped`                        | Backgrounds: the page, raised surfaces, grouped lists.    |
| `--cell`, `--cell-pressed`, `--card`, `--card-border`          | List rows and cards.                                      |
| `--ink`, `--on-ink`                                            | The accent: primary buttons, switches, links; text on it. |
| `--label`, `--label-2`, `--label-3`                            | Text, from strongest to quietest.                         |
| `--chip`, `--chip-pressed`, `--fill`, `--fill-2`, `--fill-3`   | Quiet control fills.                                      |
| `--sep`, `--hairline`                                          | Separators and edges.                                     |
| `--attention`, `--attention-soft`, `--danger`, `--danger-soft` | Needs you; errors and destructive actions.                |
| `--bubble`, `--bubble-text`                                    | Your messages.                                            |
| `--code-bg`, `--inline-code`                                   | Code blocks and inline code.                              |
| `--font`, `--mono`                                             | The text and code fonts.                                  |

Other rules work, but the app's class names are not part of the API: they may change in any release. A theme is served at `/mods/<id>/theme.css` and is never cached. Fonts or images it uses must be data URLs or on the web.

## Compatibility

The mod API has its own version, separate from wandr's: this wandr gives API **1.2.0**. A mod says which versions it works with in `api`, a semver range: `^1` for what API 1.0 has, `^1.1` for a mod with web code or `wandr.rpc`, `^1.2` for what [API 1.2](#api-12-more-of-what-an-agent-does) adds (sub-agents, tool details, the chat's controls, messages during a turn, [events for the web code](#hearing-from-the-computer), and more in the app).

- Within a major version (1.x), the API only grows: new functions and new optional fields. A mod written for 1.0 runs on every wandr that has API 1.
- A breaking change means API 2. wandr then gives API 1 alongside it to the mods that ask for it; stopping that is announced in the release notes at least one release ahead.
- A mod asking for a version this wandr does not have (`"api": "^2"` here) is not loaded, and Settings says why: update wandr, or use a version of the mod made for it.
- What is not in [the API's types](../packages/mod-api/src/index.ts) or the [token table](#themes) is not promised: in the app, [what is the API](#what-is-the-api-in-the-app) says what that leaves out. Nor is `wandr.version`: check `wandr.api` if you must.

A mod's data folder (`~/.wandr/mod-data/<id>/`) and its switched-off state are kept across updates of wandr and of the mod.

## When something goes wrong

A mod that cannot start is switched off for this run, and wandr and the other mods carry on. Settings → Mods and `wandr mod list` show why:

- its `mod.json` is not valid (says what is wrong);
- it asks for an API version this wandr does not have;
- one of its agents' ids is taken;
- `activate` threw, or took longer than 10 seconds;
- its web file does not build (says where).

Switching it off and on again (or `wandr mod enable <id>`) tries again. While a mod runs, errors in its hooks, commands, policies and harness callbacks are caught, logged and counted: Settings shows how many and the last one. A command's error shows in the chat; a policy's error leaves the approval to you; a harness's error fails its own turn.

In the app, each thing a mod draws stands alone: the rest of the app, and the mod's other places, carry on. A component in a place that throws is left out; a pane or sheet that throws shows "This stopped working" with a Try Again button; a tool view that throws gives the call back to the app's own row. A web `activate` that throws or takes longer than 10 seconds leaves that mod's web code off on that device ("Did not start on this device" in Settings). Errors in web code are sent to the computer and counted like the daemon code's.

## Safety

A mod's code runs inside wandr on your computer, as you: it can read your files, run commands and use your accounts, like any program you install. An agent from a manifest runs as you too. Add only mods you trust, and read what `wandr mod add` says a mod adds before you confirm.

- **Only on the computer.** Mods are installed and removed with the `wandr mod` command, in a terminal on the computer. Nothing reaches the computer over the network to add or remove one: not a paired phone, not a linked computer.
- **Switched only on the computer.** A paired phone sees the list of mods, what each adds and whether it runs, but cannot switch one on or off: the switches are only in wandr opened on the computer itself (the Mac app, or `http://localhost:7777` in a browser there). A mod can run anything as you; a phone that can switch one on could get past what the phone is otherwise allowed. wandr tells the computer apart by the connection: it comes from the computer itself, to a local address, through no proxy (Tailscale, a tunnel or a reverse proxy add headers that say so).
- **Web code runs on every device.** It is installed with the mod, on the computer, and then runs in the app on each device that opens it, a paired phone included, with what the app there can do. Its functions on the computer can be called from a phone: check `caller.local` in `wandr.rpc` before doing what only the computer should. Its events (`wandr.emit`) reach a phone too.
- A theme can restyle the app but not run code: it is a stylesheet.

## The CLI

```
wandr mod list                     the installed mods, and what each adds
wandr mod add <folder | git URL>   install a mod: a copy of the folder, or a clone (git clone --depth 1)
wandr mod add --link <folder>      install a folder you work on, as it is (a link, not a copy)
wandr mod enable <id>              switch a mod on
wandr mod disable <id>             switch a mod off
wandr mod remove <id>              uninstall it; what it saved stays unless --purge
wandr mod new <id>                 make a new mod to start from, installed and on
```

`add` checks the mod, says what it adds, and asks before installing (`--yes` skips the question). Adding a mod that is installed already replaces it, and keeps what it saved. While wandr runs, each change takes effect at once; otherwise when wandr starts. After changing a mod's web code, `wandr mod enable <id>` bundles it again and every open app switches to it without a reload.

`wandr mod new` writes `mod.json`, `daemon.ts` (a slash command, a turn hook and a function for the web code), `web.tsx` (a button in every chat's header that calls it), the API's types and a `tsconfig.json`. Which mods are switched off is kept in `~/.wandr/mods.json`.
