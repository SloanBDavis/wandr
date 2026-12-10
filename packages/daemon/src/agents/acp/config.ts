/**
 * Which ACP (Agent Client Protocol) agents the host offers.
 *
 * Two sources, merged by id:
 *  1. Built-in presets for agents that speak ACP over stdio. Each launch line
 *     comes from the agent's entry in the official ACP registry
 *     (github.com/agentclientprotocol/registry, `distribution.*.args`), and the
 *     command name from the npm package's `bin` (or the registry binary's
 *     `cmd`). Gemini CLI 0.70.0, OpenCode 1.19.6 and Qwen Code 0.28.0 were
 *     also launched for real (initialize + session/new).
 *  2. `agents.json` in the state dir (`$WANDR_HOME`, default ~/.wandr):
 *       { "agents": [ { "id": "my-agent", "name": "My Agent",
 *                       "command": "my-agent", "args": ["--acp"],
 *                       "env": { "KEY": "value" }, "disabled": false } ] }
 *     An entry may also set `monogram`, `shortName`, `loginArgs`,
 *     `errorReplyPrefix`, `artifactRoots`, `promptsAnytime`, `stopsBackground`
 *     and `ptyTerminals` (see AcpAgentConfig); an agent can say some of these of
 *     itself too (agentCapabilities._meta.wandr, docs/mods.md).
 *     A bare array works too. An entry with a preset's id overrides that
 *     preset (e.g. to change its command or add env, or `disabled: true` to
 *     hide it). Read once at daemon start.
 *
 * Native adapters always win: their ids (`claude`, `codex`) are reserved, and
 * the registry's Claude/Codex ACP wrappers are not presets.
 *
 * `WANDR_<ID>_BIN` (id upper-cased, non-alphanumerics as `_`, e.g.
 * `WANDR_GEMINI_BIN`) replaces a preset's or entry's command; the e2e
 * suite points it at `e2e/fakes/fake-acp.mjs`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stateDir } from '../../config.ts';
import { log } from '../../log.ts';
import type { HarnessHistory } from '../types.ts';
import { arr, isRec, str } from '../shared/common.ts';
import { ANTIGRAVITY_BRAIN, antigravityHistory } from './antigravity.ts';

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Arguments that print the version (default `--version`); `null` skips the version probe. */
  versionArgs: string[] | null;
  source: 'builtin' | 'config' | 'mod';
  /** Two letters for its glyph when the id's first two read badly ("Oc" for OpenCode). */
  monogram?: string;
  /** A shorter name where space is tight (AgentInfo.shortName). */
  shortName?: string;
  /** Arguments of the agent's terminal sign-in, for the "log in first" notice when it advertises none. */
  loginArgs?: string[];
  /**
   * How this agent words a failure it reports as an ordinary reply instead of
   * an error: an agent message starting with this text that ends the turn is
   * shown as an error notice and the turn as failed. Preset-specific on
   * purpose: the same words from another agent are just text.
   */
  errorReplyPrefix?: string;
  /**
   * Folders it saves what it makes to (Antigravity's artifacts: plans, walkthroughs,
   * screenshots), absolute: images and documents there that it links to are shown in
   * the chat.
   */
  artifactRoots?: string[];
  /**
   * The commands it runs through ACP's terminal/create get a pseudo-terminal instead of
   * pipes (acp/client.ts): for an agent whose commands want a TTY. One terminal can also
   * ask for one with `_meta.wandr.pty`.
   */
  ptyTerminals?: boolean;
  /** Its own conversation store, for "All chats" text search (see HarnessHistory). */
  history?: () => HarnessHistory;
  /**
   * It takes a session/prompt while another runs: the running one ends at once, and
   * the agent turns to the new message. A message sent during a turn then goes out
   * between two of its steps instead of waiting for the turn to end (see
   * acceptsMessage in acp/index.ts), which matters for an agent that keeps a turn
   * open for good (waiting on its own background work and waking itself).
   * Preset-specific: ACP lets an agent refuse a second prompt.
   */
  promptsAnytime?: boolean;
  /**
   * session/cancel also stops the sub-agents and commands it runs in the background, and
   * it offers no way to stop only its own turn: the app says so before it stops a turn
   * while such work runs (AgentInfo.stopsBackground). Preset-specific: ACP v1 does not say
   * what a cancel does to background work.
   */
  stopsBackground?: boolean;
  /**
   * Ids it had before a rename: chats saved with one carry on with it, and an agents.json
   * entry with one and no command of its own still tunes it.
   */
  formerIds?: string[];
  /**
   * It speaks unified Grok Build's extensions of ACP (acp/grok.ts): tool names in `_meta`,
   * sub-agents in sessions of their own that outlive the turn, `cursor/ask_question` and
   * `x.ai/ask_user_question`, `cursor/create_plan` and `x.ai/exit_plan_mode`, background
   * shells (`x.ai/task_*`), turns it starts by itself, `_meta.yoloMode` / `autoMode` on a
   * session, and `x.ai/session/fork`. Preset-specific: no other agent gets any of it.
   */
  xai?: boolean;
  /**
   * Arguments that join the agent's shared host process instead of starting one per chat
   * (Grok Build's `--leader`); `args` when that fails (see AcpSession.boot).
   */
  leaderArgs?: string[];
}

type Preset = Omit<AcpAgentConfig, 'source' | 'env' | 'versionArgs' | 'artifactRoots'> & {
  /** Like AcpAgentConfig.artifactRoots; `~/` is the home folder. */
  artifactRoots?: string[];
  env?: Record<string, string>;
  versionArgs?: string[] | null;
  /** Where the official installer puts the binary (`~/` = home), tried when `command` is not on PATH. */
  fallbackPaths?: string[];
  /** The agent's earlier CLI, run when the current one is not installed but that one is. */
  formerly?: Launch;
};

interface Launch {
  command: string;
  args: string[];
  leaderArgs?: string[];
  loginArgs?: string[];
  fallbackPaths?: string[];
}

/** Registry-confirmed launch lines (registry ids in comments where they differ). */
export const ACP_PRESETS: readonly Preset[] = [
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'] },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], monogram: 'Oc' },
  { id: 'qwen', name: 'Qwen Code', command: 'qwen', args: ['--acp'] }, // qwen-code
  { id: 'goose', name: 'goose', command: 'goose', args: ['acp'] },
  { id: 'kimi', name: 'Kimi CLI', command: 'kimi', args: ['acp'] }, // kimi, kimi-code
  { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', args: ['--acp'] }, // github-copilot-cli
  // Grok Build 2.0.x, which Cursor's CLI became on 2026-11-30 (2.0.5). Its ACP server is still
  // `grok agent stdio`, as in 1.x: the user guide bundled in the 2.0.9 build (agent mode) and the
  // 1.x source (github.com/xai-org/grok-build); `grok acp` is only a Cursor alias for it. Sign-in
  // is `grok login`. Its installers put `grok` in ~/.grok/bin and link it from ~/.local/bin
  // (x.ai/cli/unified/install.sh). Someone with only Cursor's CLI runs `cursor-agent acp`
  // (registry entry `cursor`, 2026.12.02), which `cursor-agent update --channel grok` turns into
  // Grok Build too. The id was `cursor`, so chats saved with it are this agent's.
  // Unified 2.0.x adds its own extensions (acp/grok.ts, from a run of 2.0.7 against wandr).
  // Each `grok agent stdio` starts an agent host of its own (~300 MB) unless it joins the
  // shared one with `--leader`; work it runs in the background dies with it. A cancel stops
  // the sub-agents and shells of the session too.
  {
    id: 'grok',
    formerIds: ['cursor'],
    name: 'Grok Build',
    command: 'grok',
    args: ['agent', 'stdio'],
    leaderArgs: ['agent', '--leader', 'stdio'],
    xai: true,
    stopsBackground: true,
    loginArgs: ['login'],
    fallbackPaths: ['~/.grok/bin/grok', '~/.local/bin/grok'],
    formerly: {
      command: 'cursor-agent',
      args: ['acp'],
      loginArgs: ['login'],
      fallbackPaths: ['~/.local/bin/cursor-agent'],
    },
  },
  {
    id: 'auggie',
    name: 'Auggie CLI',
    command: 'auggie',
    args: ['--acp'],
    env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' },
  },
  { id: 'cline', name: 'Cline', command: 'cline', args: ['--acp'] },
  { id: 'qoder', name: 'Qoder CLI', command: 'qodercli', args: ['--acp'] },
  { id: 'vibe', name: 'Mistral Vibe', command: 'vibe-acp', args: [], versionArgs: null }, // mistral-vibe
  // Google Antigravity CLI: `agy acp` is its own ACP server (added in 1.5.0, per the changelog in
  // github.com/google-antigravity/antigravity-cli); checked against the 1.5.13 Linux build
  // (initialize, authenticate, session/new|load|resume|list|close, set_mode, set_config_option,
  // prompt, request_permission, elicitation/create, cancel). It advertises no terminal auth
  // method; its sign-in for headless hosts is `agy acp --login`. The installer puts `agy` in
  // ~/.local/bin, which a daemon started by a service manager may not have on PATH.
  // When its model call fails, agy does not fail the prompt (seen in testing): it sends the
  // failure as an agent message "⚠ agent executor error: …" and ends the turn with end_turn.
  // Run for real with 1.5.18 (e2e/tests/antigravity-real.spec.ts). Each conversation has a
  // folder under ~/.gemini/antigravity-cli/brain/<id>: its artifacts (implementation_plan.md,
  // task.md, walkthrough.md, screenshots) and its transcript, which "All chats" searches.
  // A prompt sent while one runs ends that one (end_turn) and is taken up after the current
  // step, also in the middle of a step (seen with 1.5.18): it never refuses one.
  // session/cancel stops the session's sub-agents and background tasks too (changelog 1.5.10:
  // "canceling or closing now stops them"); nothing in its ACP stops one of them alone.
  {
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    loginArgs: ['acp', '--login'],
    fallbackPaths: ['~/.local/bin/agy'],
    errorReplyPrefix: '⚠ agent executor error:',
    artifactRoots: [`~/${ANTIGRAVITY_BRAIN}`],
    history: antigravityHistory,
    promptsAnytime: true,
    stopsBackground: true,
  },
];

const expandHome = (f: string): string => (f.startsWith('~/') ? join(homedir(), f.slice(2)) : f);

/** The installed command: on PATH, else where its installer puts it. */
function installed(l: Launch): string | undefined {
  if (Bun.which(l.command) !== null) return l.command;
  return (l.fallbackPaths ?? []).map(expandHome).find(existsSync);
}

/** How to start a preset: its CLI, else its earlier one when only that is installed. */
function presetLaunch(p: Preset): Launch {
  const now = installed(p);
  if (now !== undefined) return { ...p, command: now };
  const before = p.formerly === undefined ? undefined : installed(p.formerly);
  if (p.formerly !== undefined && before !== undefined) return { ...p.formerly, command: before };
  return p;
}

/** The new-session sheet's terminal tile; the native harnesses' ids are added by the caller. */
const RESERVED = ['terminal'];
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function binEnvName(id: string): string {
  return `WANDR_${id.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}_BIN`;
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRec(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string') out[k] = val;
  return out;
}

/** An `agents.json` entry (or a mod's `harnesses` entry): what it sets of an agent. */
export type AgentEntry = Partial<AcpAgentConfig> & { id: string; disabled?: boolean };

/**
 * One entry of `agents.json`, or of a mod's `harnesses` (the same shape), checked:
 * the entry, or why it is not one.
 */
export function parseAgentEntry(e: unknown): AgentEntry | string {
  if (!isRec(e)) return 'not an object';
  const id = str(e['id'])?.trim().toLowerCase();
  if (id === undefined || !ID_RE.test(id)) return `invalid id ${JSON.stringify(e['id'])} (use [a-z0-9._-])`;
  const entry: AgentEntry = { id };
  const name = str(e['name'])?.trim();
  if (name) entry.name = name.slice(0, 60);
  const command = str(e['command'])?.trim();
  if (command) entry.command = command;
  if (Array.isArray(e['args'])) entry.args = arr(e['args']).filter((a): a is string => typeof a === 'string');
  if (isRec(e['env'])) entry.env = stringMap(e['env']);
  if (e['versionArgs'] === null) entry.versionArgs = null;
  else if (Array.isArray(e['versionArgs']))
    entry.versionArgs = arr(e['versionArgs']).filter((a): a is string => typeof a === 'string');
  const monogram = str(e['monogram'])?.trim();
  if (monogram !== undefined && /^\S{1,2}$/u.test(monogram)) entry.monogram = monogram;
  const shortName = str(e['shortName'])?.trim();
  if (shortName) entry.shortName = shortName.slice(0, 24);
  const loginArgs = strings(e['loginArgs']);
  if (loginArgs !== undefined) entry.loginArgs = loginArgs;
  const errorReplyPrefix = str(e['errorReplyPrefix'])?.trim();
  if (errorReplyPrefix) entry.errorReplyPrefix = errorReplyPrefix.slice(0, 200);
  const roots = strings(e['artifactRoots'])?.filter(artifactRoot);
  if (roots !== undefined && roots.length > 0) entry.artifactRoots = roots;
  for (const flag of ['promptsAnytime', 'stopsBackground', 'ptyTerminals'] as const) {
    const v = e[flag];
    if (typeof v === 'boolean') entry[flag] = v;
  }
  if (e['disabled'] === true) entry.disabled = true;
  return entry;
}

function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? arr(v).filter((a): a is string => typeof a === 'string') : undefined;
}

/** A folder it saves artifacts to: absolute or `~/...`, and not the whole disk or home. */
function artifactRoot(f: string): boolean {
  if (!f.startsWith('/') && !f.startsWith('~/')) return false;
  const full = expandHome(f).replace(/\/+$/, '');
  return full !== '' && full !== homedir().replace(/\/+$/, '');
}

/**
 * What an agents.json or mod entry sets of an agent besides its launch line, ready for
 * AcpAgentConfig; `base`'s values (a preset's) for what it leaves out.
 */
export function entryTraits(
  u: AgentEntry,
  base?: AcpAgentConfig,
): Pick<
  AcpAgentConfig,
  | 'monogram'
  | 'shortName'
  | 'loginArgs'
  | 'errorReplyPrefix'
  | 'artifactRoots'
  | 'promptsAnytime'
  | 'stopsBackground'
  | 'ptyTerminals'
> {
  const monogram = u.monogram ?? base?.monogram;
  const shortName = u.shortName ?? base?.shortName;
  const loginArgs = u.loginArgs ?? base?.loginArgs;
  const errorReplyPrefix = u.errorReplyPrefix ?? base?.errorReplyPrefix;
  const artifactRoots = u.artifactRoots?.map(expandHome) ?? base?.artifactRoots;
  const promptsAnytime = u.promptsAnytime ?? base?.promptsAnytime;
  const stopsBackground = u.stopsBackground ?? base?.stopsBackground;
  const ptyTerminals = u.ptyTerminals ?? base?.ptyTerminals;
  return {
    ...(monogram === undefined ? {} : { monogram }),
    ...(shortName === undefined ? {} : { shortName }),
    ...(loginArgs === undefined ? {} : { loginArgs: [...loginArgs] }),
    ...(errorReplyPrefix === undefined ? {} : { errorReplyPrefix }),
    ...(artifactRoots === undefined ? {} : { artifactRoots: [...artifactRoots] }),
    ...(promptsAnytime === true ? { promptsAnytime: true } : {}),
    ...(stopsBackground === true ? { stopsBackground: true } : {}),
    ...(ptyTerminals === true ? { ptyTerminals: true } : {}),
  };
}

function readUserEntries(file: string, reserved: ReadonlySet<string>): AgentEntry[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return []; // no config file: presets only
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    log.warn(`ignoring ${file}: not valid JSON`, e);
    return [];
  }
  const list = Array.isArray(data) ? data : isRec(data) ? arr(data['agents']) : [];
  const out: AgentEntry[] = [];
  for (const e of list) {
    if (!isRec(e)) continue;
    const entry = parseAgentEntry(e);
    if (typeof entry === 'string') {
      log.warn(`ignoring agents.json entry with ${entry}`);
      continue;
    }
    if (reserved.has(entry.id)) {
      log.warn(`ignoring agents.json entry "${entry.id}": that id is reserved (native adapter or terminal)`);
      continue;
    }
    out.push(entry);
  }
  return out;
}

/** Ids no agents.json entry or mod may take: the terminal tile's. The native harnesses' are added by callers. */
export const RESERVED_AGENT_IDS: readonly string[] = RESERVED;

/** Path of the user's ACP agent list. */
export function agentsFile(): string {
  return join(stateDir(), 'agents.json');
}

/**
 * Presets merged with `agents.json`, presets first (in preset order), then
 * user-only entries. `reserved`: ids taken by native harnesses (a user entry
 * with one is ignored with a warning).
 */
export function loadAcpAgents(
  reserved: Iterable<string> = [],
  env: NodeJS.ProcessEnv = process.env,
): AcpAgentConfig[] {
  const user = readUserEntries(agentsFile(), new Set([...RESERVED, ...reserved]));
  const byId = new Map<string, AcpAgentConfig>();
  for (const p of ACP_PRESETS) {
    // A command from the environment stands in for the current CLI, with its arguments.
    const launch = env[binEnvName(p.id)] ? p : presetLaunch(p);
    byId.set(p.id, {
      id: p.id,
      name: p.name,
      command: launch.command,
      args: [...launch.args],
      env: { ...p.env },
      versionArgs: p.versionArgs === undefined ? ['--version'] : p.versionArgs,
      source: 'builtin',
      ...(launch.loginArgs ? { loginArgs: [...launch.loginArgs] } : {}),
      ...(p.monogram === undefined ? {} : { monogram: p.monogram }),
      ...(p.errorReplyPrefix === undefined ? {} : { errorReplyPrefix: p.errorReplyPrefix }),
      ...(p.artifactRoots === undefined ? {} : { artifactRoots: p.artifactRoots.map(expandHome) }),
      ...(p.history === undefined ? {} : { history: p.history }),
      ...(p.promptsAnytime === true ? { promptsAnytime: true } : {}),
      ...(p.stopsBackground === true ? { stopsBackground: true } : {}),
      ...(p.formerIds === undefined ? {} : { formerIds: [...p.formerIds] }),
      ...(p.xai === true ? { xai: true } : {}),
      ...(launch.leaderArgs === undefined ? {} : { leaderArgs: [...launch.leaderArgs] }),
    });
  }
  const renames = new Map(ACP_PRESETS.flatMap((p) => (p.formerIds ?? []).map((old) => [old, p.id] as const)));
  for (const entry of user) {
    const renamed = renames.get(entry.id);
    // An entry for a renamed preset that only tunes it (env, disabled) tunes it under its new id.
    const u = renamed !== undefined && entry.command === undefined ? { ...entry, id: renamed } : entry;
    const base = byId.get(u.id);
    if (u.disabled === true) {
      byId.delete(u.id);
      continue;
    }
    if (base === undefined && u.command === undefined) {
      log.warn(`ignoring agents.json entry "${u.id}": "command" is required`);
      continue;
    }
    byId.set(u.id, {
      id: u.id,
      name: u.name ?? base?.name ?? u.id,
      command: u.command ?? base?.command ?? u.id,
      args: u.args ?? base?.args ?? [],
      env: { ...base?.env, ...u.env },
      versionArgs: u.versionArgs === undefined ? (base?.versionArgs ?? ['--version']) : u.versionArgs,
      source: 'config',
      ...entryTraits(u, base),
      ...(base?.history === undefined ? {} : { history: base.history }),
      ...(base?.formerIds === undefined ? {} : { formerIds: base.formerIds }),
      ...(base?.xai === true ? { xai: true } : {}),
      // Its own launch line has no shared host to join.
      ...(base?.leaderArgs !== undefined && u.command === undefined && u.args === undefined
        ? { leaderArgs: base.leaderArgs }
        : {}),
    });
  }
  for (const c of byId.values()) {
    const override = env[binEnvName(c.id)];
    if (override !== undefined && override !== '') c.command = override;
  }
  return [...byId.values()];
}
