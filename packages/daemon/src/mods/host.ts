/**
 * The mod host: loads the mods in `~/.wandr/mods`, keeps what each one
 * registered, and answers for all of them when a chat asks (hooks, permission
 * policies, slash commands, tools). See docs/mods.md.
 *
 * A mod that cannot be loaded (its manifest, its `api` range, its `activate`
 * throwing or taking too long) is switched off for this run, with the reason
 * kept and shown; wandr and the other mods go on. What a running mod's code
 * throws later is caught, logged and counted on the mod (`ModInfo.errors`).
 *
 * Reloading (`reload`, after the CLI changed something) stops the mods that
 * were switched off, removed or changed, and starts those switched on or
 * added. A mod's daemon code is imported once per daemon process: Bun keeps a
 * module for as long as the process runs. A mod whose daemon code changed
 * after that runs its old code until wandr restarts, and says so
 * (`ModInfo.restart`). Its web code (web.ts) is bundled again each time it
 * starts: the app loads the new bundle at once.
 */
import type { ModInfo, SlashCommand } from '@wandr/protocol';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAcpAdapter } from '../agents/acp/index.ts';
import { binEnvName, type AcpAgentConfig } from '../agents/acp/config.ts';
import type { AdapterRegistry, AgentAdapter, McpServer } from '../agents/types.ts';
import { DAEMON_VERSION } from '../config.ts';
import { describeError, log } from '../log.ts';
import type { ChatMods, ChatRef, CommandOutcome } from '../sessions/types.ts';
import { UserError } from '../util/errors.ts';
import { isRecord } from '../util/guards.ts';
import { Serial } from '../util/serial.ts';
import { apiFor, SUPPORTED_API } from './api.ts';
import { isManifest, readManifest, type ManifestHarness, type ModManifest } from './manifest.ts';
import { bundleWeb, daemonInputs, type WebBundle } from './web.ts';
import { disabledMods, installedIds, modDataDir, modDir, modsDir, setModEnabled } from './store.ts';
import type {
  ModCommand,
  ModRegistrar,
  ModRpc,
  PermissionEvent,
  TurnEndEvent,
  TurnStartEvent,
  Verdict,
} from './types.ts';

/** How long `activate` may take (WANDR_MOD_ACTIVATE_MS for tests). */
const ACTIVATE_MS = Number(process.env['WANDR_MOD_ACTIVATE_MS']) || 10_000;
/** How long a permission policy may take before the user is asked instead. */
const POLICY_MS = 5000;
/** How long what `activate` returned may take to undo the mod. */
const DEACTIVATE_MS = 5000;
/** How long a function for a mod's web code may take (`wandr.rpc`). */
const RPC_MS = 30_000;
/** The same error from a mod's web code within this long is counted once (several devices, re-renders). */
const WEB_FAULT_REPEAT_MS = 5000;
/** Commands wandr's app runs itself. */
const APP_COMMANDS = new Set(['btw']);
/** Files that are code, for telling whether a mod's code changed. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|json)$/;

/** What a running mod registered. Everything goes when it stops. */
interface Running {
  alive: boolean;
  harnesses: string[];
  commands: Map<string, ModCommand>;
  tools: McpServer[];
  turnStart: Array<(turn: TurnStartEvent) => unknown>;
  turnEnd: Array<(turn: TurnEndEvent) => unknown>;
  policies: Array<(ask: PermissionEvent) => Verdict | Promise<Verdict>>;
  rpcs: Map<string, ModRpc>;
  /** Its web code, bundled. */
  web?: WebBundle;
  deactivate?: () => unknown;
}

interface Mod {
  id: string;
  dir: string;
  manifest: ModManifest | undefined;
  name: string;
  version: string;
  description?: string;
  enabled: boolean;
  state: ModInfo['state'];
  error?: string;
  errors: number;
  lastError?: string;
  restart: boolean;
  run?: Running;
  /** Its files as of when it was read (sizes and times): a change means it is loaded again. */
  stamp: string;
  /** The same over its code only. */
  codeStamp: string;
  /** Its stylesheet's time, for the URL clients load it from. */
  themeVersion?: string;
  /** The last error its web code reported, and when: the same again soon after is not counted. */
  lastWebFault?: { text: string; at: number };
}

export interface ModHostOptions {
  home: string;
  /** The live registry: mods' harnesses are added to it and taken out again. */
  adapters: AdapterRegistry;
  /** Agent ids no mod may take, besides those in the registry (built-in agents, the terminal). */
  reserved: ReadonlySet<string>;
  /**
   * Something shown about the mods changed: tell the clients. Resolves once what they
   * ask for next (the agents) is up to date. Faults are batched (every 150 ms at most).
   */
  changed(): Promise<void>;
  /** These harnesses went away or were replaced: their chats' agents stop. */
  stopAgents(agents: ReadonlySet<string>): Promise<void>;
  /** A mod's event for its web code (`mods.event`, as JSON text): to the clients that listen to it. */
  event(mod: string, frame: string): void;
}

const describe = (err: unknown): string => describeError(err);

async function withLimit<T>(work: Promise<T>, ms: number, late: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(late)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The sizes and times of a mod's files (not node_modules or .git): what tells a
 * changed mod from the one loaded. `code`: its code files only.
 */
async function fingerprint(dir: string): Promise<{ all: string; code: string }> {
  const all: string[] = [];
  const code: string[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > 8 || all.length > 4000) return;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await readdir(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const path = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        // oxlint-disable-next-line no-await-in-loop -- one folder after another, in order
        if (e.name !== 'node_modules' && e.name !== '.git') await walk(path, depth + 1);
      } else if (e.isFile()) {
        // oxlint-disable-next-line no-await-in-loop -- see above
        const s = await stat(join(dir, path)).catch(() => undefined);
        const line = `${path}:${s?.size ?? 0}:${s?.mtimeMs ?? 0}`;
        all.push(line);
        // Code by what it says: a copy of the same code (the mod added again) is not new code.
        if (CODE_FILE.test(e.name) && s !== undefined)
          code.push(
            s.size > 4_000_000
              ? line
              : // oxlint-disable-next-line no-await-in-loop -- see above
                `${path}:${Bun.hash(await Bun.file(join(dir, path)).arrayBuffer()).toString(36)}`,
          );
      }
    }
  };
  await walk('', 0);
  return { all: Bun.hash(all.join('\n')).toString(36), code: Bun.hash(code.join('\n')).toString(36) };
}

/** A manifest's ACP harness, as the ACP adapter takes one (the shape of an agents.json entry). */
function acpConfig(h: ManifestHarness, dir: string): AcpAgentConfig {
  const local = h.command.startsWith('./') || h.command.startsWith('../');
  const override = process.env[binEnvName(h.id)];
  return {
    id: h.id,
    name: h.name,
    command: override !== undefined && override !== '' ? override : local ? join(dir, h.command) : h.command,
    args: h.args ?? [],
    env: h.env ?? {},
    versionArgs: h.versionArgs === undefined ? ['--version'] : h.versionArgs,
    source: 'mod',
    ...(h.monogram === undefined ? {} : { monogram: h.monogram }),
  };
}

export class ModHost implements ChatMods {
  private readonly mods = new Map<string, Mod>();
  /** Mods' code, imported: by the entry file's real path, with its daemon code's stamp then. */
  private readonly modules = new Map<string, { exports: unknown; codeStamp: string }>();
  private readonly serial = new Serial();
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: ModHostOptions) {}

  get dir(): string {
    return modsDir(this.opts.home);
  }

  /** Loads (or loads again) what is installed and switched on. `retry`: a failed mod to try again. */
  reload(retry?: string): Promise<void> {
    return this.serial.run(async () => {
      await this.sync(retry);
      // Right away (not batched like faults): the CLI that asked returns once clients can see it.
      clearTimeout(this.notifyTimer);
      this.notifyTimer = undefined;
      await this.opts.changed();
    });
  }

  private async sync(retry: string | undefined): Promise<void> {
    const home = this.opts.home;
    const [ids, off] = await Promise.all([installedIds(home), disabledMods(home)]);
    const installed = new Set(ids);
    for (const mod of this.mods.values()) {
      if (installed.has(mod.id)) continue;
      // oxlint-disable-next-line no-await-in-loop -- one after another: each stops its chats
      await this.unload(mod);
      this.mods.delete(mod.id);
    }
    const starting: Mod[] = [];
    for (const id of ids) {
      const dir = modDir(home, id);
      // oxlint-disable-next-line no-await-in-loop -- in order, so the first mod keeps a contested id
      const [read, stamps] = await Promise.all([readManifest(dir), fingerprint(dir)]);
      const enabled = !off.has(id);
      const prev = this.mods.get(id);
      const changed = prev !== undefined && prev.stamp !== stamps.all;
      if (prev?.run !== undefined && (!enabled || changed))
        // oxlint-disable-next-line no-await-in-loop -- see above
        await this.unload(prev);
      const mod: Mod = prev ?? {
        id,
        dir,
        manifest: undefined,
        name: id,
        version: '',
        enabled,
        state: 'off',
        errors: 0,
        restart: false,
        stamp: '',
        codeStamp: '',
      };
      this.mods.set(id, mod);
      const failedBefore = prev?.state === 'failed' && !changed && retry !== id && prev.enabled === enabled;
      mod.stamp = stamps.all;
      mod.codeStamp = stamps.code;
      mod.enabled = enabled;
      mod.name = read.name ?? id;
      mod.version = read.version ?? '';
      if (read.description === undefined) delete mod.description;
      else mod.description = read.description;
      if (!isManifest(read)) {
        mod.manifest = undefined;
        this.fail(mod, `mod.json: ${read.error}`);
        continue;
      }
      mod.manifest = read;
      if (read.id !== id) {
        this.fail(mod, `Its folder is named "${id}" but mod.json says its id is "${read.id}"`);
        continue;
      }
      if (!enabled) {
        mod.state = 'off';
        delete mod.error;
        continue;
      }
      if (mod.run !== undefined || failedBefore) continue;
      starting.push(mod);
    }
    // Harness ids are claimed in id order before any code runs, so the same mod always wins.
    const claimed = starting.filter((mod) => this.claimManifestHarnesses(mod));
    await Promise.all(claimed.map((mod) => this.start(mod)));
  }

  private fail(mod: Mod, error: string): void {
    mod.state = 'failed';
    mod.error = error;
    log.warn(`mod ${mod.id} is switched off for now: ${error}`);
  }

  /** Why `id` cannot be a mod's harness, or undefined when it can be. */
  private taken(id: string): string | undefined {
    if (this.opts.reserved.has(id)) return `"${id}" is the id of an agent built into wandr`;
    const other = this.opts.adapters[id];
    if (other !== undefined) {
      const owner = [...this.mods.values()].find((m) => m.run?.harnesses.includes(id) === true);
      return owner === undefined
        ? `"${id}" is already ${other.name}'s id`
        : `"${id}" is already the id of ${other.name}, from ${owner.name}`;
    }
    return undefined;
  }

  /** Registers the manifest's ACP harnesses; false (and the mod failed) when one's id is taken. */
  private claimManifestHarnesses(mod: Mod): boolean {
    const m = mod.manifest;
    if (m === undefined) return false;
    const api = apiFor(m.api);
    if (api === undefined) {
      this.fail(
        mod,
        `It needs mod API ${m.api}, and this wandr has ${SUPPORTED_API}: update wandr, or use a version of the mod made for this one`,
      );
      return false;
    }
    const run = this.newRun();
    mod.run = run;
    for (const h of m.harnesses) {
      const why = this.taken(h.id);
      if (why !== undefined) {
        void this.unload(mod);
        this.fail(mod, `Its harness ${why}`);
        return false;
      }
      this.addAdapter(run, createAcpAdapter(acpConfig(h, mod.dir)));
    }
    return true;
  }

  private newRun(): Running {
    return {
      alive: true,
      harnesses: [],
      commands: new Map(),
      tools: [],
      turnStart: [],
      turnEnd: [],
      policies: [],
      rpcs: new Map(),
    };
  }

  private addAdapter(run: Running, adapter: AgentAdapter): void {
    this.opts.adapters[adapter.kind] = adapter;
    run.harnesses.push(adapter.kind);
  }

  /** Runs the mod's code and takes its stylesheet: running, or failed with why. */
  private async start(mod: Mod): Promise<void> {
    const m = mod.manifest;
    const run = mod.run;
    if (m === undefined || run === undefined) return;
    mod.errors = 0;
    delete mod.lastError;
    delete mod.lastWebFault;
    mod.restart = false;
    try {
      const api = apiFor(m.api);
      // Bundled first: a web file that does not build stops the mod before any of its code runs.
      if (m.web !== undefined) run.web = await bundleWeb(mod.dir, m.web, mod.id);
      if (m.daemon !== undefined && api !== undefined) {
        const dataDir = modDataDir(this.opts.home, mod.id);
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        const exports = await this.importCode(mod, m.daemon);
        const activate = isRecord(exports) ? exports['activate'] : undefined;
        if (typeof activate !== 'function')
          throw new Error(`${m.daemon} exports no function named "activate"`);
        const wandr = api.build(this.registrar(mod, run, dataDir), api.version);
        const done: unknown = await withLimit(
          Promise.resolve().then((): unknown => Reflect.apply(activate, undefined, [wandr])),
          ACTIVATE_MS,
          `activate() took longer than ${Math.round(ACTIVATE_MS / 1000)} s`,
        );
        if (typeof done === 'function') run.deactivate = (): unknown => Reflect.apply(done, undefined, []);
      }
      if (m.theme !== undefined) {
        const s = await stat(join(mod.dir, m.theme));
        mod.themeVersion = Math.round(s.mtimeMs).toString(36);
      }
      if (!run.alive) return;
      mod.state = 'running';
      delete mod.error;
      log.info(`mod ${mod.id} ${mod.version} is running`);
    } catch (err) {
      await this.unload(mod);
      this.fail(mod, `Starting it failed: ${describe(err)}`);
    }
  }

  /** The mod's daemon code: imported once per process (see the header). */
  private async importCode(mod: Mod, file: string): Promise<unknown> {
    const entry = await realpath(join(mod.dir, file));
    const stamp = await this.daemonStamp(mod, file);
    const cached = this.modules.get(entry);
    if (cached !== undefined) {
      if (cached.codeStamp !== stamp) mod.restart = true;
      return cached.exports;
    }
    const exports: unknown = await import(pathToFileURL(entry).href);
    this.modules.set(entry, { exports, codeStamp: stamp });
    return exports;
  }

  /**
   * What the mod's daemon code is made of now: the files it imports, by what they say
   * (a change to its web code alone is not one), or all its code when that cannot be told.
   */
  private async daemonStamp(mod: Mod, file: string): Promise<string> {
    const inputs = await daemonInputs(mod.dir, file);
    if (inputs === undefined) return mod.codeStamp;
    const parts = await Promise.all(
      inputs.toSorted().map(async (path) => {
        const bytes = await Bun.file(path)
          .arrayBuffer()
          .catch(() => new ArrayBuffer(0));
        return `${path}:${Bun.hash(bytes).toString(36)}`;
      }),
    );
    return Bun.hash(parts.join('\n')).toString(36);
  }

  /** What the mod's API object registers through: checked, and refused once the mod has stopped. */
  private registrar(mod: Mod, run: Running, dataDir: string): ModRegistrar {
    const alive = (): void => {
      if (!run.alive) throw new Error(`${mod.name} has stopped: it cannot add anything now`);
    };
    const others = (): Running[] =>
      [...this.mods.values()].flatMap((m) => (m.run === undefined || !m.run.alive ? [] : [m.run]));
    return {
      id: mod.id,
      name: mod.name,
      dir: mod.dir,
      dataDir,
      appVersion: DAEMON_VERSION,
      log: (level, message) => log[level](`[mod ${mod.id}] ${message}`),
      harness: (adapter) => {
        alive();
        const why = this.taken(adapter.kind);
        if (why !== undefined) throw new Error(`harness(): ${why}`);
        this.addAdapter(run, adapter);
        this.notify();
      },
      tools: (server) => {
        alive();
        if (server.name === 'wandr' || others().some((r) => r.tools.some((t) => t.name === server.name)))
          throw new Error(`tools(): the name "${server.name}" is taken`);
        run.tools.push(server);
        this.notify();
      },
      turnStart: (handler) => {
        alive();
        run.turnStart.push(handler);
      },
      turnEnd: (handler) => {
        alive();
        run.turnEnd.push(handler);
      },
      policy: (decide) => {
        alive();
        run.policies.push(decide);
      },
      command: (command) => {
        alive();
        if (APP_COMMANDS.has(command.name) || others().some((r) => r.commands.has(command.name)))
          throw new Error(`command(): /${command.name} is taken`);
        run.commands.set(command.name, command);
        this.notify();
      },
      rpc: (name, handler) => {
        alive();
        if (run.rpcs.has(name)) throw new Error(`rpc(): "${name}" is taken`);
        run.rpcs.set(name, handler);
        this.notify();
      },
      emit: (name, json) => {
        alive();
        const head = `{"t":"mods.event","mod":${JSON.stringify(mod.id)},"name":${JSON.stringify(name)}`;
        this.opts.event(mod.id, json === undefined ? `${head}}` : `${head},"data":${json}}`);
      },
      fault: (what, err) => this.fault(mod, what, err),
    };
  }

  /** Takes out everything the mod registered, stops its harnesses' agents, and lets its code undo itself. */
  private async unload(mod: Mod): Promise<void> {
    const run = mod.run;
    if (run === undefined) return;
    delete mod.run;
    delete mod.themeVersion;
    run.alive = false;
    const gone = new Set<string>();
    for (const id of run.harnesses) {
      // Only its own: an id it claimed and lost to nothing else.
      if (this.opts.adapters[id] !== undefined) delete this.opts.adapters[id];
      gone.add(id);
    }
    if (gone.size > 0) await this.opts.stopAgents(gone);
    const undo = run.deactivate;
    if (undo !== undefined)
      await withLimit(
        Promise.resolve().then(() => undo()),
        DEACTIVATE_MS,
        'it took too long to stop',
      ).catch((err: unknown) => this.fault(mod, 'stopping', err));
    if (mod.state === 'running') mod.state = 'off';
  }

  /** A mod's code threw: logged and counted on it, and shown. */
  private fault(mod: Mod, what: string, err: unknown): void {
    mod.errors += 1;
    mod.lastError = `${what}: ${describe(err)}`;
    log.warn(`[mod ${mod.id}] ${what} failed`, err);
    this.notify();
  }

  private notify(): void {
    this.notifyTimer ??= setTimeout(() => {
      this.notifyTimer = undefined;
      void this.opts.changed();
    }, 150);
  }

  /** The running mods, in the order of their ids, with what they registered. */
  private running(): Array<[Mod, Running]> {
    return [...this.mods.values()]
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .flatMap((m) => (m.run !== undefined && m.run.alive && m.state === 'running' ? [[m, m.run]] : []));
  }

  /** Calls a hook without waiting for it; what it throws, now or later, is the mod's. */
  private fire(mod: Mod, what: string, call: () => unknown): void {
    try {
      const r: unknown = call();
      if (r instanceof Promise) r.catch((err: unknown) => this.fault(mod, what, err));
    } catch (err) {
      this.fault(mod, what, err);
    }
  }

  // ------------------------------------------------------------ for chats

  turnStart(turn: TurnStartEvent): void {
    for (const [mod, run] of this.running())
      for (const h of run.turnStart) this.fire(mod, 'turnStart', () => h({ ...turn }));
  }

  turnEnd(turn: TurnEndEvent): void {
    for (const [mod, run] of this.running())
      for (const h of run.turnEnd) this.fire(mod, 'turnEnd', () => h({ ...turn }));
  }

  hasPolicies(): boolean {
    return this.running().some(([, run]) => run.policies.length > 0);
  }

  async permission(ask: PermissionEvent): Promise<{ decision: 'allow' | 'deny'; by: string } | undefined> {
    for (const [mod, run] of this.running()) {
      for (const decide of run.policies) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- the first answer wins, in order
          const verdict = await withLimit(
            Promise.resolve().then(() => decide({ ...ask })),
            POLICY_MS,
            'it took too long to answer',
          );
          if (verdict !== undefined) {
            log.info(
              `[mod ${mod.id}] ${verdict === 'allow' ? 'allowed' : 'denied'} ${ask.tool} in ${ask.chatId}`,
            );
            return { decision: verdict, by: mod.name };
          }
        } catch (err) {
          // A policy that fails leaves it to the user.
          this.fault(mod, 'permission policy', err);
        }
      }
    }
    return undefined;
  }

  /** The running mods' slash commands, for every chat's message box. */
  commands(): SlashCommand[] {
    const out: SlashCommand[] = [];
    for (const [, run] of this.running())
      for (const c of run.commands.values()) {
        const command: SlashCommand = { name: c.name, source: 'mod' };
        if (c.description !== undefined) command.description = c.description;
        if (c.argumentHint !== undefined) command.argumentHint = c.argumentHint;
        out.push(command);
      }
    return out;
  }

  async command(text: string, chat: ChatRef): Promise<CommandOutcome | undefined> {
    const m = /^\/([a-z0-9][a-z0-9:_-]*)(?:\s+([\s\S]*))?$/.exec(text);
    const name = m?.[1];
    if (name === undefined) return undefined;
    const owner = this.running().find(([, run]) => run.commands.has(name));
    const command = owner?.[1].commands.get(name);
    if (owner === undefined || command === undefined) return undefined;
    try {
      const out = await command.run({ ...chat, args: (m?.[2] ?? '').trim() });
      if (out === undefined) return { kind: 'none' };
      if ('send' in out) return out.send.trim() === '' ? { kind: 'none' } : { kind: 'send', text: out.send };
      return { kind: 'note', text: out.note };
    } catch (err) {
      this.fault(owner[0], `/${name}`, err);
      return { kind: 'error', text: `/${name} failed: ${describe(err)}` };
    }
  }

  /**
   * Calls a function a mod's daemon code gave its web code (`wandr.rpc`): its result as
   * JSON. What it throws is counted on the mod and comes back as the call's error.
   */
  async call(id: string, name: string, args: unknown, local: boolean): Promise<unknown> {
    const mod = this.mods.get(id);
    const run = mod?.run;
    if (mod === undefined || run === undefined || !run.alive || mod.state !== 'running')
      throw new UserError(`The mod "${id}" is not running.`);
    const handler = run.rpcs.get(name);
    if (handler === undefined) throw new UserError(`${mod.name} has no function "${name}".`);
    try {
      const out = await withLimit(
        Promise.resolve().then(() => handler(args, { local })),
        RPC_MS,
        `it took longer than ${RPC_MS / 1000} s`,
      );
      // What reaches the app is JSON: anything else fails here, as the mod's error.
      const text = JSON.stringify(out ?? null);
      const back: unknown = JSON.parse(text);
      return back;
    } catch (err) {
      this.fault(mod, `rpc ${name}`, err);
      // The app gets its own words: what the mod threw.
      throw new UserError(describe(err));
    }
  }

  /** A mod's web code failed on a device (`mods.fault`): counted on the mod like its daemon code's errors. */
  webFault(id: string, what: string, message: string): void {
    const mod = this.mods.get(id);
    if (mod?.run === undefined || mod.state !== 'running') return;
    const text = `${what}: ${message}`;
    const now = Date.now();
    if (mod.lastWebFault?.text === text && now - mod.lastWebFault.at < WEB_FAULT_REPEAT_MS) return;
    mod.lastWebFault = { text, at: now };
    this.fault(mod, `web ${what}`, new Error(message));
  }

  /** A running mod's web bundle, for /mods/<id>/web-<hash>.js: only the current one. */
  webFile(id: string, hash: string): string | undefined {
    const mod = this.mods.get(id);
    const web = mod?.run?.web;
    if (mod?.state !== 'running' || web === undefined || web.hash !== hash) return undefined;
    return web.code;
  }

  /** MCP servers the mods give agents. */
  tools(): McpServer[] {
    return this.running().flatMap(([, run]) => run.tools.map((t) => ({ ...t, args: [...t.args] })));
  }

  // --------------------------------------------------------- for clients

  list(): ModInfo[] {
    return [...this.mods.values()]
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .map((mod) => {
        const m = mod.manifest;
        const run = mod.run !== undefined && mod.state === 'running' ? mod.run : undefined;
        const harnesses =
          run === undefined
            ? (m?.harnesses ?? []).map((h) => ({ id: h.id, name: h.name }))
            : run.harnesses.map((id) => ({ id, name: this.opts.adapters[id]?.name ?? id }));
        const hooks =
          run === undefined
            ? []
            : [
                ...(run.turnStart.length > 0 ? ['turnStart'] : []),
                ...(run.turnEnd.length > 0 ? ['turnEnd'] : []),
                ...(run.policies.length > 0 ? ['permissions'] : []),
              ];
        const info: ModInfo = {
          id: mod.id,
          name: mod.name,
          version: mod.version,
          enabled: mod.enabled,
          state: mod.state,
          adds: {
            harnesses,
            commands: run === undefined ? [] : [...run.commands.keys()],
            tools: run === undefined ? [] : run.tools.map((t) => t.name),
            hooks,
            theme: m?.theme !== undefined,
            code: m?.daemon !== undefined,
            web: m?.web !== undefined,
            rpc: run === undefined ? [] : [...run.rpcs.keys()],
          },
        };
        if (mod.description !== undefined) info.description = mod.description;
        if (mod.error !== undefined && mod.state === 'failed') info.error = mod.error;
        if (mod.errors > 0) info.errors = mod.errors;
        if (mod.lastError !== undefined) info.lastError = mod.lastError;
        if (run !== undefined && m?.theme !== undefined && mod.themeVersion !== undefined)
          info.theme = `/mods/${mod.id}/theme.css?v=${mod.themeVersion}`;
        if (mod.restart) info.restart = true;
        if (run?.web !== undefined) info.web = `/mods/${mod.id}/web-${run.web.hash}.js`;
        return info;
      });
  }

  /** The stylesheet of a running mod, for /mods/<id>/theme.css. */
  themeFile(id: string): string | undefined {
    const mod = this.mods.get(id);
    const theme = mod?.manifest?.theme;
    if (mod?.run === undefined || mod.state !== 'running' || theme === undefined) return undefined;
    return join(mod.dir, theme);
  }

  /** Switches a mod on or off, for good, and makes it so now. */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    if (!(await installedIds(this.opts.home)).includes(id)) throw new UserError(`There is no mod "${id}".`);
    await setModEnabled(this.opts.home, id, enabled);
    await this.reload(enabled ? id : undefined);
  }

  /** wandr stops: every mod's code undoes itself. */
  async stop(): Promise<void> {
    clearTimeout(this.notifyTimer);
    await this.serial.run(() => Promise.all([...this.mods.values()].map((m) => this.unload(m))));
  }
}
