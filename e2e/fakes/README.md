# Fake agents for the e2e suite

Executable, dependency-free scripts that stand in for the real CLIs. The
adapters in `packages/daemon/src/agents/` cannot tell them from the real
binaries. Point the daemon at them with:

```sh
WANDR_CLAUDE_BIN=$PWD/e2e/fakes/fake-claude.mjs \
WANDR_CODEX_BIN=$PWD/e2e/fakes/fake-codex.mjs \
WANDR_GEMINI_BIN=$PWD/e2e/fakes/fake-acp.mjs \
CLAUDE_CONFIG_DIR=/tmp/fake-claude-home \
CODEX_HOME=/tmp/fake-codex-home \
bun packages/daemon/src/cli.ts
```

All scripts start with `#!/usr/bin/env bun` and also run under node.
`FAKE_SPEED=4` makes every delay 4x shorter.

## Every fake

The conformance suite (`tests/conformance.spec.ts`) runs the same scenarios
against every agent's fake, so each one plays these, whatever its protocol:

| prompt contains    | what happens                                                                     |
| ------------------ | -------------------------------------------------------------------------------- |
| `hello`            | a short answer, streamed                                                         |
| `run tests`        | a command, which it asks about first if the agent has approvals                  |
| `long`             | an answer of about 10 s (the ACP fake as Antigravity: `keep checking`, in steps) |
| `crash`            | says a few words, then its process exits in the middle of the turn               |
| `what came before` | `Before this you said: "…", "…"`: what the user said earlier in the conversation |
| `thinking level`   | `Thinking level: **<level>**.`                                                   |
| anything else      | `You said: …`                                                                    |

`what came before` is how a test sees that a conversation was continued, not
started again: the fake answers from what it stored itself, which it reads when
the adapter resumes that conversation.

Started for a chat, each fake first runs `boot.mjs`:

- A chat folder that holds a file named `fail-start`: the fake prints
  `<name>: cannot start (scripted)` to stderr and exits with code 1, for as
  long as the file is there (an agent that cannot start).
- `FAKE_PIDS=<folder>`: the fake leaves a file named after its pid there,
  holding the folder it runs in, so a test can tell whether a chat's agent
  process still runs (`Daemon.agentsIn` in `e2e/lib/daemon.ts`).
- `FAKE_ARGV=<folder>`: the fake leaves `<pid>.json` there, the folder it runs
  in and its arguments, so a test can see how an agent was started
  (`Daemon.agentArgs`).

## fake-claude.mjs

It speaks Claude Code's stream-json protocol, which is also what
`@anthropic-ai/claude-agent-sdk` speaks:

```
claude --output-format stream-json --verbose --input-format stream-json \
       --include-partial-messages --permission-prompt-tool stdio \
       [--model m] [--permission-mode m] [--session-id id | --resume id]
       [--resume id --fork-session [--session-id new]]
```

The framing comes from a capture of the real exchange between the Agent SDK
0.3.330 and Claude Code 2.1.330, recorded with a logging wrapper used as
`pathToClaudeCodeExecutable`. The capture covered a plain reply, a
permission-gated `Bash` call (allow with suggestions, and deny), an interrupt in
the middle of a stream, `set_permission_mode` and `set_model`. The capture
itself is not checked in, because it contains machine-specific data. The fake
copies these parts of it:

- control requests from the host: `initialize` (the response includes
  `models`), `interrupt` (`{still_queued: []}`), `set_permission_mode`
  (followed by `system/status` carrying `permissionMode`), `set_model` and
  `set_max_thinking_tokens` (only its `thinking_display` is used: as in the
  real CLI in print mode, thinking blocks arrive empty unless the host asks
  for `summarized`).
- background tasks as Claude Code 2.1.334 runs them: `task_started`
  (`is_backgrounded`), `background_tasks_changed` with the live list, and a
  `task_notification` (`completed` or `stopped`) when one ends. `stop_task
  {task_id}` stops one alone (`No task found with ID: …` for an unknown one).
  An `interrupt` stops them all, unless the host declared
  `perTaskStopAffordance: true` in `initialize`: then it ends the turn alone,
  as the real CLI does for a host that can stop each task by itself.
- `can_use_tool` control requests carrying `permission_suggestions` and
  `tool_use_id`. The host answers with `{behavior:'allow', updatedInput,
  updatedPermissions?}` or `{behavior:'deny', message}`. When the host
  interrupts, the fake sends `control_cancel_request`.
- the order of a turn: `session_state_changed: running`, `system/init`, then
  the `stream_event` frames (`message_start`, `content_block_start`,
  `content_block_delta`, `content_block_stop`, `message_delta`,
  `message_stop`). The fake sends one `assistant` message per content block,
  after that block's deltas and before its `content_block_stop`. Next come
  `user` tool results with `tool_use_result` and `tool_result_meta`, then
  `result` (`total_cost_usd` is cumulative for the process), then
  `session_state_changed: idle`.
- interrupts: the fake sends the partial `assistant` block, then
  `[Request interrupted by user]`, then `result` with subtype
  `error_during_execution`.
- the session transcript: the fake writes
  `$CLAUDE_CONFIG_DIR/projects/<cwd-slug>/<session>.jsonl`, so `--resume`,
  the replay of past turns and `listResumable` all work. Sub-agents go where
  2.1.330 puts them: `<session>/subagents/agent-<id>.jsonl` (`isSidechain`,
  `agentId`) with an `agent-<id>.meta.json` holding the starting `toolUseId`;
  the Task result's `toolUseResult` carries the `agentId`.
- `--fork-session` with `--resume`: a new session (the `--session-id`, or a
  random one) that starts from the resumed one's transcript. As in the real
  CLI, its file is written with its first message, and the original stays as
  it was.

A rule saved with "always allow" (an `addRules` suggestion) lasts for the life
of the process. A `setMode` update changes the mode, as in the real CLI.

| prompt contains                              | what happens                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `say verbatim:` (at the start)               | says exactly what follows, from the next line on, streamed word by word (12 ms a word): any Markdown a test needs, without another scenario picking up a word in it                                                                                                                                                                        |
| `write page` (at the start)                  | writes `page.html` in its folder with `Write` (no permission asked): a page whose script changes its text. The file really changes                                                                                                                                                                                                         |
| `/cost`, `/usage`, `/context` (at the start) | a local slash command as 2.1.330 runs one: a single synthetic assistant message (model `<synthetic>`), no model call                                                                                                                                                                                                                       |
| `screenshot`                                 | a `Read` of `shot.png` whose tool result is an image block (a 1x1 PNG)                                                                                                                                                                                                                                                                     |
| `close input`                                | answers, then closes its stdin and keeps running (the host's next long enough write fails with EPIPE)                                                                                                                                                                                                                                      |
| `late ask`                                   | answers and ends the turn, then asks for permission to run `Bash git fetch` outside any turn                                                                                                                                                                                                                                               |
| `background decision`                        | reports what the host answered to that late request (`Background request: deny (interrupt)`, …)                                                                                                                                                                                                                                            |
| `cannot be stopped`                          | a short answer (about 4 s) during which an `interrupt` request is answered with an error; the turn runs to its end                                                                                                                                                                                                                         |
| `crash`                                      | streams a few words, writes to stderr, exits with code 3 in the middle of the turn                                                                                                                                                                                                                                                         |
| `hello`                                      | streams a short markdown answer word by word                                                                                                                                                                                                                                                                                               |
| `think`                                      | streams a thinking block, then the answer                                                                                                                                                                                                                                                                                                  |
| `run tests`                                  | sends text, then `Bash npm test` and asks for permission (unless always-allowed or the mode is `bypassPermissions`). If allowed: test output, then a markdown table. If denied: an acknowledgement                                                                                                                                         |
| `serve the app on <port>`                    | runs `bun server.mjs` in its folder with `PORT=<port>` as a child that keeps running (until the fake exits), shown as a `Bash` call. With `listen myself on <port>` the fake's own process listens there too, as an agent's language server would                                                                                          |
| `failing`                                    | runs `Bash ls ./does-not-exist`, which fails with `Exit code 2` (no permission needed)                                                                                                                                                                                                                                                     |
| `edit file`                                  | creates `notes.md` in cwd with `Write`, or changes it with `Edit` if it exists (`hello world` becomes `hello wandr` plus one line). Asks for permission unless the mode is `acceptEdits` or `bypassPermissions`. The file really changes                                                                                                   |
| `ask me`                                     | an `AskUserQuestion` with 2 options. The answer comes back in `updatedInput.answers`                                                                                                                                                                                                                                                       |
| `todo`                                       | `TodoWrite` 4 times as 3 items move from pending to in_progress to completed (about 0.5 s apart)                                                                                                                                                                                                                                           |
| `helpers at work`                            | an `Agent` call (`Watch the logs`) and a `Bash` call (`npm run watch`), both with `run_in_background`: the sub-agent runs `tail -f app.log` and the command appends `change N` to its output file every second, each for up to a minute or until stopped; then a slow answer (about 6 s) that starts "Both are running in the background." |
| `helper in the background`                   | an `Agent` call with `run_in_background` answered at once ("Async agent launched … agentId"), the turn ends, the sub-agent runs `ls                                                                                                                                                                                                        | wc -l`for 5 s, then`task_notification`, an empty `background_tasks_changed` and a turn the CLI starts itself (`init` alone) |
| `agent` / `task`                             | a `Task` tool whose sub-agent runs `Bash ls`. Those messages carry `parent_tool_use_id`                                                                                                                                                                                                                                                    |
| `plan`                                       | `ExitPlanMode` with a markdown plan. Allowing it applies the host's `setMode`                                                                                                                                                                                                                                                              |
| `structured report`                          | a long Markdown answer (30 headed parts with lists, tables and code) streamed word by word over about 15 s                                                                                                                                                                                                                                 |
| `long`                                       | streams 100 words over about 10 s (for testing interrupt)                                                                                                                                                                                                                                                                                  |
| `compact`                                    | `status: compacting`, then a `compact_boundary`                                                                                                                                                                                                                                                                                            |
| `rate limit`                                 | an `allowed_warning` `rate_limit_event` and an `api_retry`                                                                                                                                                                                                                                                                                 |
| `talk while working`                         | two `Read`s, a line of text ("Halfway there…"), two more `Read`s, then the answer                                                                                                                                                                                                                                                          |
| `what came before`                           | lists what the user said earlier in the conversation (in a fork, the original's too)                                                                                                                                                                                                                                                       |
| anything else                                | `You said: …`                                                                                                                                                                                                                                                                                                                              |

The first pattern that matches wins, in the order of the table. The `initialize`
response lists slash commands shaped like 2.1.330's (`builtin` flags, "(user)" /
"(project)" description tags, a hidden `__internal`). The echo reply ends with
`[with N image(s): image/png, …]` when the message carried image blocks.
`claude auth status` prints `{"loggedIn": …}` (`FAKE_CLAUDE_LOGGED_OUT=1`: false, exit 1).

## fake-codex.mjs

It speaks `codex app-server`: JSON-RPC 2.0 over stdio, one object per line,
without the `"jsonrpc"` field. Notifications carry `emittedAtMs` and errors
look like `{error:{code,message}, id}`. The shapes follow
`codex app-server generate-ts` from codex-cli 0.171.0. The framing of
`initialize`, `thread/start`, `turn/start`, `turn/interrupt`, `thread/resume`
and `thread/turns/list` was checked against the real binary. The adapter itself
has run real model turns against codex-cli 0.153.4
(`tests/codex-real.spec.ts`); the fake's turns were not compared with them
record by record.

Implemented methods: `initialize`, `initialized`, `thread/start`,
`thread/resume`, `thread/turns/list`, `model/list`, `turn/start`,
`turn/interrupt` and `thread/list` (which returns an empty list). The fake
sends these requests to the client:
`item/commandExecution/requestApproval` and `item/fileChange/requestApproval`
(decisions `accept`, `acceptForSession` or `decline`), and
`item/tool/requestUserInput`. After each answer, or on interrupt, it sends
`serverRequest/resolved`. Rollouts go to
`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`, using the real
`session_meta` and `response_item` records. Turns are kept in extra
`wandr_fake_turn` lines so that resume can replay them. As with the real
app-server (seen with codex-cli 0.153.4), the rollout is written with the
thread's first turn: `thread/resume` of a thread that never had one fails with
`no rollout found for thread id …`.

A `turn/start` while a turn runs is refused (`a turn is already running`). The
real 0.153.4 takes it into the running turn instead and answers with that
turn's id. `turn/interrupt` needs the running turn's id. `thread/start` in a
folder that holds a file named `fail-thread-start` fails once (the fake removes
the file).

Approval rules: with `never`, the fake never asks. Commands are asked about
under `untrusted` and `on-request`. File edits are asked about under
`untrusted`, and under `on-request` only when the sandbox is read-only.
`acceptForSession` lasts until the process exits.

| prompt contains       | what happens                                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `close input`         | answers, then closes its stdin and keeps running                                                                       |
| `late ask`            | answers, then after `turn/completed` sends a `git fetch` command approval request                                      |
| `background decision` | reports the decision the host sent for that late request                                                               |
| `slow start`          | `turn/start` is answered (with the turn's id) 3 s later and the turn starts then; the rest of the prompt picks it      |
| `cannot be stopped`   | a short answer (about 4 s) during which `turn/interrupt` is answered with an error; the turn runs to its end           |
| `crash`               | streams a message, then exits with code 3                                                                              |
| `hello`               | streams an `agentMessage`                                                                                              |
| `think`               | reasoning summary deltas, then the answer                                                                              |
| `run tests`           | a `commandExecution` (`/bin/bash -lc 'npm test'`) with an approval request, streamed `outputDelta`, exit code 0        |
| `failing`             | a command that exits with code 2, with no approval                                                                     |
| `edit file`           | a `fileChange` (an add of `notes.md`, or an update with a unified diff) with an approval request, then writes the file |
| `sql comment`         | a `fileChange` on `query.sql` that rewrites its `-- …` comment: the removed line reads `--- …` in the diff             |
| `ask me`              | `item/tool/requestUserInput` with 2 options                                                                            |
| `todo` / `plan`       | `turn/plan/updated` 4 times as the steps progress                                                                      |
| `search`              | a `webSearch` item and an `mcpToolCall` item                                                                           |
| `long`                | streams for about 10 s                                                                                                 |
| `what came before`    | lists what the user said earlier in the thread, read from the rollout on `thread/resume`                               |
| anything else         | `You said: …`                                                                                                          |

Every turn ends with `thread/tokenUsage/updated` and then `turn/completed`.

Also: `skills/list` (one user skill, `release-notes`), `thread/compact/start` (a
turn with one `contextCompaction` item), `codex login status`
(`FAKE_CODEX_LOGGED_OUT=1`: "Not logged in", exit 1). The echo reply lists the
images it got (`localImage png 1234b` when the file exists, or `image png`).
`skills/list` and `thread/compact/start` shapes were not checked against a real binary.

## fake-pi.mjs

It speaks `pi --mode rpc` (pi 1.1.0): JSON records over stdio, commands with an
`id` answered by `{type:"response", command, success, data}`, session events
(`agent_start`, `message_start/update/end` with text and thinking deltas,
`tool_execution_start/update/end`, `agent_settled`) and extension UI requests.
The shapes follow pi's docs (`rpc.md`, `rpc-commands.md`, `json.md`) and its
tools' code; the real Pi 1.1.0 was run up to the model call (no working
provider key).

Commands: `get_state`, `get_available_models` (`anthropic/fake-sonnet` with
thinking levels, `openrouter/fake/mini` without), `get_available_thinking_levels`,
`get_commands`, `set_model`, `set_thinking_level`, `get_session_stats`,
`prompt` (refused while a run goes on, as pi does without `streamingBehavior`),
`abort` and `extension_ui_response`. With `--session-id` it keeps a session file
like pi's under `$PI_CODING_AGENT_DIR` or `~/.pi/agent/sessions/`.

| prompt contains      | what happens                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `crash`              | says a few words, prints a `SyntaxError` of its own and `Node.js v24.1.0` to stderr, exits with code 3 mid-turn                |
| `old node`           | what pi 1.7.0 prints on Node 23.3, which is too old for it (`… (reading 'bind')`, `Node.js v23.3.0`), and exits with code 1    |
| `run tests` / `edit` | `bash npm test` (a partial result, then exit code 1), `edit src/math.js` with its unified patch, `read src/math.js`, a summary |
| `ask me`             | an extension's `select` (Postgres or SQLite), then says what was picked                                                        |
| `long`               | a 100-word answer, slowly (for stop and for a message sent meanwhile)                                                          |
| `thinking level`     | says the thinking level it runs at                                                                                             |
| `what came before`   | lists what the user said earlier in the session, read from its session file                                                    |
| `fail` / `broken`    | an assistant message with `stopReason: "error"` and a provider's 402, JSON inside JSON                                         |
| anything else        | thinking (unless the level is `off`), then `You said: <prompt>`                                                                |

## fake-acp.mjs

It speaks the Agent Client Protocol (ACP v1): JSON-RPC 2.0 over stdio, one
object per line, with `"jsonrpc":"2.0"`, so it stands in for any ACP agent
(`gemini --acp`, `opencode acp`, …). Message shapes follow the stable v1 schema
shipped in `@agentclientprotocol/sdk` 2.8.0 (`schema/v1/schema.json`). Modes are
sent the way Gemini CLI 0.70.0 sends them (`modes` with `default`, `autoEdit`,
`yolo`, `plan`; changed with `session/set_mode`, confirmed with a
`current_mode_update`), and the model the way OpenCode 1.19.6 does (a
`configOptions` entry with `category: "model"`, changed with
`session/set_config_option`; `session/set_model` works too).

Two ways to select it:

- `WANDR_GEMINI_BIN=…/fake-acp.mjs` makes the built-in Gemini CLI preset
  launch the fake (`fake-acp.mjs --acp`). Any preset works the same way with
  `WANDR_<ID>_BIN`.
- an entry in `$WANDR_HOME/agents.json`, read when the daemon starts:
  `{"agents":[{"id":"my-agent","name":"My Agent","command":"/abs/path/fake-acp.mjs"}]}`.

Implemented methods: `initialize` (capabilities `loadSession`,
`sessionCapabilities.list/resume/close`, image and embedded-context prompts;
auth methods `fake-login`, `fake-api-key` and a `terminal` one), `authenticate`,
`session/new`, `session/load` (replays the stored history as `session/update`),
`session/resume`, `session/list`, `session/close`, `session/set_mode`,
`session/set_config_option`, `session/set_model`, `session/prompt` and the
`session/cancel` notification. Sessions are stored as JSON in
`$FAKE_ACP_HOME/sessions/` (default: a `fake-acp-home` folder in the temp dir).
The fake calls back into the client: `session/request_permission` (options
`allow_once`, `allow_always`, `reject_once`), `fs/read_text_file`,
`fs/write_text_file`, the `terminal/*` methods and `elicitation/create`
(form mode, shaped like Antigravity CLI 1.5.13's), each only when the client
advertised the capability. A prompt answers with `stopReason` `end_turn` or
`cancelled` plus `usage`, followed by a `usage_update` with a cost in USD.

"Always allow" lasts for the life of the process. Mode `yolo` never asks;
`autoEdit` does not ask for edits.

Environment: `FAKE_ACP_REQUIRE_AUTH=1` makes `session/new`, `load` and `resume`
fail with `-32000` (auth required) until `authenticate` succeeds, which it does
only for `fake-api-key` when `FAKE_ACP_API_KEY` is set (the adapter tries that
method by itself when an `*_API_KEY` variable is present). `FAKE_ACP_NO_RESUME=1` leaves out
`loadSession` and the session capabilities (an agent that cannot continue a
conversation after a restart). While a file `$FAKE_ACP_HOME/fail-new` exists,
`session/new` fails with `-32603` (an agent that cannot start). While a file
`$FAKE_ACP_HOME/fail-load` exists, `session/load` fails with `-32603` (a session
the agent has but cannot read just now). A session it does not have is `-32002`
(resource not found), which is also what `agy acp` 1.5.x answers; while
`$FAKE_ACP_HOME/not-found-in-words` exists it is `-32603` "Session not found: <id>"
instead, as OpenCode answers. While `$FAKE_ACP_HOME/cancel-on-handover` exists, a
turn that a prompt sent during it ended answers `cancelled` instead of `end_turn`.
`FAKE_ACP_WANDR=1` makes it an agent that speaks wandr's ACP conventions (docs/mods.md):
`initialize` says `agentCapabilities._meta.wandr` `{shortName: "Conv", stopTask: true,
steer: true}`, and it takes `_wandr/stop_task` `{sessionId, toolCallId}` (stops a call of
`long call id`; `-32602` for any other) and `_wandr/steer` `{sessionId, prompt}` (answered
at once while a turn runs, which says `Noted: <text>.` at its next step in `work slowly`;
`-32000` when none runs). Without it both are "Method not found".
It keeps the `mcpServers` each session was opened with (in memory only).

| prompt contains              | what happens                                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `close input`                | answers, then closes its stdin and keeps running                                                                                                                                                                                                                                                                                  |
| `late ask`                   | answers, then after the prompt's response asks `session/request_permission` for `git fetch`                                                                                                                                                                                                                                       |
| `background decision`        | reports the outcome the host sent for that late request                                                                                                                                                                                                                                                                           |
| `model error`                | answers `⚠ agent executor error: model unavailable (RESOURCE_EXHAUSTED)` and ends with `end_turn`, the way Antigravity reports a failed model call                                                                                                                                                                                |
| `ask me`                     | a `Run ask_question` tool call, then `elicitation/create` naming it (`toolCallId`): a single choice with a `q1_other` free-text field, a multi-select array and a choice with `q3_other`. Answers `Received: <content>`                                                                                                           |
| `crash`                      | streams a few words, writes to stderr, exits with code 3 in the middle of the turn                                                                                                                                                                                                                                                |
| `hello`                      | streams a short markdown answer word by word                                                                                                                                                                                                                                                                                      |
| `think`                      | `agent_thought_chunk`s, then the answer                                                                                                                                                                                                                                                                                           |
| `run tests`                  | an `execute` tool call (`npm test`) with a permission request; if allowed, the output and a markdown table, if rejected the tool fails and the agent acknowledges                                                                                                                                                                 |
| `failing`                    | an `execute` tool call `ls ./does-not-exist` that fails with exit code 2, no permission needed                                                                                                                                                                                                                                    |
| `edit file`                  | reads `notes.md` in cwd through `fs/read_text_file`, sends an `edit` tool call with `diff` content (new file, or `hello world` → `hello wandr` plus a line), asks, then writes it through `fs/write_text_file`                                                                                                                    |
| `read outside`               | asks the client to read `/etc/hostname` (the adapter refuses: outside the session folder)                                                                                                                                                                                                                                         |
| `mcp servers`                | `MCP servers: <JSON>`: the name, command (its file name), number of args and env names of each MCP server the session was opened with                                                                                                                                                                                             |
| `fast terminal`              | an `execute` call, then `terminal/create` of `printf 'early bird été\n'; exit 3`, waits for its exit, and only then names the terminal in the call; releases it and fails the call with no output of its own; says "The command exited with 3."                                                                                   |
| `long call id`               | a call with a 300-character toolCallId and `_meta.wandr` `{background: true, stoppable: true}` (`watch the build`) that runs for 30 s unless `_wandr/stop_task` stops it (it then fails with "Stopped on request." and the agent says "The watcher stopped."); the turn waits for it                                              |
| `nested helper`              | a call with `_meta.wandr.role: "subagent"` (`Research the parser`), a `search` call and a message with its `parentToolCallId` (in `_meta.wandr`, and at the top of the message's `_meta`), then the helper's call completes with no output and the agent says "The helper is done."                                               |
| `work slowly`                | `Step <n> done.` four times, a second apart, saying `Noted: <text>.` after a step for each message steered in meanwhile (`_wandr/steer`), then `All steps done.`                                                                                                                                                                  |
| `ask the helper again`       | one more `execute` call (`ls test`) under the prefix of the sub-agent the session's last `delegate` started (kept with the session), then "The helper looked again."                                                                                                                                                              |
| `helpers and a step`         | an Antigravity sub-agent `invoke_subagent` (`Log Watcher`, `TypeName` `self`) working for 20 s and a `run_command` `npm run watch` left running for 9 s (it writes `task-3.log`); the agent says it started both, then runs a step of its own (`sleep 6`, 6 s) and says "The build is fine."                                      |
| `terminal in the background` | runs a server loop through `terminal/create` and leaves it running, its call marked `_meta.wandr.background`: the agent says it started it and the turn ends; when the client kills the terminal (or it exits), the call fails or completes and the agent says "The server stopped (<signal or exit code>)." in a turn of its own |
| `terminal`                   | asks, then runs `echo … && ls` through `terminal/create`, embeds the terminal in the tool call, waits for exit and releases it                                                                                                                                                                                                    |
| `delegate`                   | an Antigravity sub-agent: `invoke_subagent` (`Prompt`, `Role`, `TypeName`) completes at once, then two `execute` calls with ids `<sub-agent id>:call_…`, 1.5 s each, then the report                                                                                                                                              |
| `tick loop`                  | a command left running in the background: `run_command` (`WaitMsBeforeAsync`) stays in_progress with no output for ~9 s while it writes `brain/<session>/.system_generated/tasks/task-2.log`; the agent says it started it; then the report without its dates                                                                     |
| `in the background`          | a sub-agent left working (`TypeName` `self`): the agent says it started it, every `session/prompt` stays open while its `sleep 6` runs, answered when it ends or when the next prompt arrives, as agy 1.5.18 does                                                                                                                 |
| `keep checking`              | an agent that wakes itself: says it will check back, then a `run_command` `sleep 2` (`WaitMsBeforeAsync`), 10 times in one `session/prompt`, with a `usage_update` (20% more each time) after each check; a prompt sent between two checks is taken up, one sent during a wait gets the executor error                            |
| `stop the workers`           | agy's `manage_subagents`: `Action` `list`, then `kill_all`, which ends the `in the background` worker early (its call fails)                                                                                                                                                                                                      |
| `write a plan`               | started as `acp` (Antigravity): an `implementation_plan.md` artifact written with `write_file` and `ArtifactMetadata` (summary, `RequestFeedback`) into `~/.gemini/antigravity-cli/brain/<session>/`, then an answer linking to it with a `file://` link                                                                          |
| `update the task list`       | a `task.md` artifact, then an in-place edit of it whose call carries only the changed line (the file on disk has the whole text)                                                                                                                                                                                                  |
| `list files`                 | an `execute` tool call whose output comes in agy's report: `Created At` / `Completed At` / `Command exited with code 0.` / `Command output:` header, CRLF line ends                                                                                                                                                               |
| `todo` / `plan`              | a `plan` update 4 times as 3 entries move from pending to in_progress to completed                                                                                                                                                                                                                                                |
| `search`                     | a `search` tool call, a `fetch` tool call and a `think` tool call                                                                                                                                                                                                                                                                 |
| `notice`                     | a `notice` session update (only when the client advertised `session.notices`)                                                                                                                                                                                                                                                     |
| `long`                       | streams 100 words over about 10 s (for testing cancel)                                                                                                                                                                                                                                                                            |
| `what came before`           | lists what the user said earlier in the session (its stored history, also after `session/load`)                                                                                                                                                                                                                                   |
| anything else                | `You said: …`                                                                                                                                                                                                                                                                                                                     |

The first pattern that matches wins, in the order of the table.

Started as `acp`, it also appends each prompt and answer to
`~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript.jsonl`,
in agy 1.5.18's shape, for the "All chats" search.
Started as `acp`, it also takes a `session/prompt` while another runs, as agy
1.5.18 does: the open one is answered at once (`end_turn`), and the new one is
taken up once the agent is done with what it was saying. A prompt that comes in
while a tool call of the agent's own is open (not a sub-agent's) is answered with
agy's `⚠ agent executor error: expected pending tool step …` instead, which ends
that turn: `… got status CORTEX_STEP_STATUS_RUNNING` when the open call is a command
it left running in the background (as seen in real chats), else `… got status
CORTEX_STEP_STATUS_DONE`. The second is stricter than agy 1.5.18 was seen to be: the
error is real, what sets it off is not known for sure, and wandr no longer sends a
prompt in the middle of a step. Started any other way, a second prompt is refused.
Started as `acp`, `session/cancel` also stops every sub-agent and background
command of the session (their calls fail), as agy does since 1.5.10 ("canceling
or closing now stops them"). Other agents' cancel ends the turn alone.

`available_commands_update` (`init`, `help`, `review` with an input hint) follows
`session/new`, `load` and `resume`; a prompt starting with `/help` answers with the
list. The echo reply lists the image content blocks it got.

### As Grok Build

Started as `agent stdio` (the Grok Build preset: `WANDR_GROK_BIN=…/fake-acp.mjs`) it plays
Grok Build 2.0.x, as the user guide bundled in the 2.0.9 build (agent mode, `/model`,
`/context-window`), the model settings in that build (`modelOptions`) and the 1.x source
(github.com/xai-org/grok-build, `agent/session_config.rs`, `handlers/config_option.rs`,
`handlers/model_switch.rs`, `acp_model_meta` in `agent/config.rs`) describe it. Never checked
against the real CLI.

- `initialize`: auth method `grok.com`, image and embedded-context prompts.
- `session/new`, `load`, `resume`: `models` with three models, each with its efforts and
  context windows in `_meta` (`supportsReasoningEffort`, `reasoningEffort`, `reasoningEfforts`
  as `{id, value, label, description, default}`, `totalContextTokens`, and `contextWindows`
  only when there are several): Grok 4.6 (Low, Medium, High by default, X-High; 256K by
  default or 500K), Grok 4.5 (Low, Medium by default, High; 256K) and Grok Code Fast (no
  efforts; 128K). Grok 4.6 and Grok 4.5 have a fast mode, listed in `_meta.modelOptions` as
  `{id: "fast", label: "Fast", kind: "boolean", values: [{value: "false", label: "Off"},
  {value: "true", label: "On"}], currentValue}` (the session's setting); Grok Code Fast has
  none. `configOptions`: `model` (category `model`) and `reasoning_effort` (category
  `thought_level`, the current model's levels only, and left out for a model without any). No
  `usage_update`.
- `session/set_config_option`: answers the full option list and sends `config_option_update`.
  A level the model does not list is refused with `-32602` and data `unknown reasoning_effort
  value`. A model switch keeps the level, listed by the new model or not (wandr then picks the
  model's default); a model without efforts drops it.
- `session/set_model` with `_meta.contextWindow` (tokens) sets the window; one the model does
  not list is refused with `-32602` and data `model '<id>' does not support context window <n>`.
  The window is kept across switches and applies to each model that lists it.
- `session/set_model` with settings in the id, `grok-4.6[fast=true]` or `[fast=false]` (the
  2.0.9 `/model` guide), turns fast mode on or off; a setting the model does not list is refused
  with `-32602` and data `model '<id>' has no setting <key>=<value>`. The plain id keeps the
  session's setting, which applies to each model with a fast mode.

| prompt contains  | what happens                                                    |
| ---------------- | --------------------------------------------------------------- |
| `thinking level` | `Thinking level: **<level>**.`                                  |
| `context window` | `Context window: **<tokens>** tokens on <model>.`, the one used |
| `fast mode`      | `Fast mode: **on**` (or `off`) `on <model>.`                    |

#### Unified Grok Build

The same fake also plays what is new in unified Grok Build 2.0.x (Cursor's CLI folded in), as a
run of 2.0.7 showed it: tool calls with no top-level `name`, sub-agents at work in sessions of
their own after their turn, questions and plans as requests of its own, shells left in the
background and turns it starts by itself. The payloads of its own requests and notifications
were not captured: the ones below are the shapes wandr reads, guessed from names in the build
(`packages/daemon/src/agents/acp/grok.ts` reads each tolerantly).

- Started with `agent --leader stdio` first (joining Grok's shared host); with
  `FAKE_ACP_LEADER_FAIL=1` that exits at once, and wandr starts `agent stdio` instead.
- `modes`: `default`, `plan`, `auto` (Auto-review) and `always-approve`, switched with
  `session/set_mode`. `_meta: {yoloMode: true}` on `session/new`, `load` or `resume` opens the
  session in `always-approve` (no asking at all), `_meta: {autoMode: true}` in `auto`.
  A prompt with "asking anyway" in it (`run tests asking anyway`) asks permission whatever
  the mode, as a Grok that ignored `_meta.yoloMode` would.
- `x.ai/session/fork` (`sourceSessionId`, `sourceCwd`, `newCwd`): a copy of a conversation under
  a new id (`newSessionId`), which the client then opens with `session/load`. No ACP
  `session/fork`, as in Grok Build, and the ACP spelling `_x.ai/session/fork` is "Method not
  found", as Grok Build answered it.
- A sub-agent's updates in its own session are kept with the conversation and replayed by
  `session/load` under that session's id; its first one is its brief (`user_message_chunk`).
- `session/cancel` also stops its sub-agents, background shells and reminders.

| prompt contains        | what happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permission mode`      | `Permission mode: **<mode>**; _meta: <the session's _meta as JSON>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `how were you started` | `Started with: <its arguments>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `spawn a subagent`     | (`spawn a quiet subagent`: the same, with no `result` in `subagent_completed`.) A call titled `task` with only `rawInput` (`prompt`, `description: "Explore the repo"`, `run_in_background`, `model`) that completes at once with `subagent_id: <uuid>`, then `I started a subagent to explore the repo.` and the turn ends. Then `x.ai/session_notification` `{type: "subagent_started", subagentId, childSessionId, parentToolCallId}`; in the child session (`x.ai/session/update`, then `session/update`) `ls src`, asked about there; `cat README.md` asked about under the parent's session id and never reported; the child's `Found main.js and math.js.`; `{type: "subagent_completed", subagentId, status, result}`; then a turn of its own (below) saying `The subagent found main.js and math.js.` |
| `ask me`               | `_x.ai/ask_user_question` (when `clientCapabilities._meta.askUserQuestion` is set, else as `ask the cursor way`) `{sessionId, toolCallId, questions: [{question, header, options: [{label, description}], multiSelect}]}` with `Which color?` (Blue, Red) and `Which platforms?` (iOS, Android, Web; several); answers `Received (<method>): <the result as JSON>`, or, as Grok does for a result it cannot read (an outcome other than accepted, chat_about_this, skip_interview or cancelled, or an answer that is not a label or a list of labels), `User declined to answer the questions.`                                                                                                                                                                                                                |
| `ask the cursor way`   | The same as `cursor/ask_question` `{sessionId, toolCallId, title, questions: [{id, prompt, options: [{id, label}], allowMultiple}]}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `make a plan`          | `Here is my plan. `, then `x.ai/exit_plan_mode` `{sessionId, toolCallId, plan}`: `Plan approved; starting.`, or `Revising the plan: <feedback>.`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `plan the cursor way`  | The same as `cursor/create_plan` `{sessionId, toolCallId, name, overview, plan, todos}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `track todos`          | `updateTodos` three times (`rawInput._toolName`): the whole list (`{id, content, status: "TODO_STATUS_*"}`), then two updates of some items by id, with `merge: true` and no `content`; `All done.`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `look around`          | `ListDir` of `src` (`target_directory`) and a search whose `rawInput.variant` is `Grep` (pattern `TODO*`); `Looked around.`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `dev server`           | `npm run dev` completes at once (`Running in background (task id shell_…)`), `x.ai/task_backgrounded` `{sessionId, taskId, toolCallId, command}`, `Started the dev server in the background.`; then `x.ai/task_output` `{taskId, chunk}` twice (`ready on http://localhost:5173`, `compiled in 120ms`), about 4 s later `x.ai/task_completed` `{taskId, toolCallId, exitCode: 0, output}` and a turn of its own: `The dev server exited.`                                                                                                                                                                                                                                                                                                                                                                      |
| `remind me`            | `I will remind you in a moment.`; 800 ms later a turn of its own: the news, a `date` call, `Reminder: stretch your legs.`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

A turn it starts by itself is a `user_message_chunk` with `_meta.hideFromScrollback` (the
`<system-reminder>` it woke on; it stays in the stored history, so a replay has it too), then
its answer, with no `session/prompt` and nothing that says the turn ended.

## fake-tailscale.mjs

Plays one state of the `tailscale` CLI, chosen with `FAKE_TAILSCALE_STATE`:
`ready` (default), `stopped`, `needs-login`, `starting`, `no-daemon`, `hang`
(`status` never answers), `no-magicdns`, `no-https`, `serve-disabled`. It
implements `version`, `status --json`, `serve status --json` (prints
`FAKE_TAILSCALE_SERVE_STATUS`, else `{}`) and `serve [--https=<port>] <target>`
(stays up until SIGINT). With `FAKE_TAILSCALE_STATE_FILE` the state is read from that file on
every call, so a test can change it while the daemon runs (Tailscale that
answers late), and `serve` leaves its pid in `<file>.serve-pid` (with
`--https=<port>`: `<file>.serve-pid-<port>`), for a serve that dies. Put it on PATH as `tailscale`, or point `WANDR_TAILSCALE_APP` at it
to play the macOS app's bundled CLI. Shapes follow Tailscale's documentation;
the real CLI was not available to check them.

## bin/gh

A stand-in for GitHub's `gh`, for pull requests (`tests/git-pr.spec.ts`): put `e2e/fakes/bin`
first on the daemon's `PATH` and set `FAKE_GH_DIR`. Its one pull request is
`$FAKE_GH_DIR/pr.json`, in the shape of `gh pr view --json`; a test edits it to make checks
fail, comments arrive or the pull request merge. `gh pr create` writes it (#7, a check
running); with no file, `gh pr view` says the branch has none. A repository whose folder is
named `<name>` reads `$FAKE_GH_DIR/<name>.json` instead when it exists, and each `gh pr view`
appends that name to `$FAKE_GH_DIR/views.log`, so a test can see which pull requests are still
read. `gh api user` says it is signed in as `wandr-tester`: comments by that author are the
agent's own.
