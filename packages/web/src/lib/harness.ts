import { batch, computed, effect, signal } from '@preact/signals';
import {
  DEFAULT_AGENT,
  type AgentId,
  type AgentInfo,
  type Attachment,
  type EffortOption,
  type HostInfo,
  type PermissionMode,
  type SessionInfo,
} from '@wandr/protocol';
import { toast } from '../ui/overlay';
import { CLASSIC_MODES, agentCatalog, currentModel, modelOptions } from './agents';
import { client, uid } from './client';
import { openChat, openStarted } from './nav';
import { conn, host, type PendingSend, rememberCreated, sessions } from './state';
import {
  harnessPrefs,
  lastHarness,
  loadDraft,
  pushRecentDir,
  saveDraft,
  setHarnessPrefs,
  settings,
} from './storage';
import { haptic } from './util';

/**
 * The harness pickers on the composer bar and the new chat they set up. A
 * harness is an agent the host runs (Claude Code, Codex, ACP agents) or the
 * terminal. What the user picks becomes that harness's default next time.
 */
export type Harness = AgentId | 'terminal';

/**
 * Every harness a host reports, ready ones first (the terminal is always ready):
 * by default the one new chats start on.
 */
export function harnessList(
  on: HostInfo | null = draftHost.value,
): Array<{ id: Harness; info?: AgentInfo; available: boolean }> {
  const agents = agentCatalog(on).map((a) => ({
    id: a.id,
    info: a,
    available: a.available,
  }));
  const all = [...agents, { id: 'terminal' as const, available: true }];
  return [...all.filter((x) => x.available), ...all.filter((x) => !x.available)];
}

/** An agent as a host describes it: by default the one new chats start on (a chat's own: hostOf). */
export function agentInfo(
  id: Harness | undefined,
  on: HostInfo | null = draftHost.value,
): AgentInfo | undefined {
  return id === undefined || id === 'terminal' ? undefined : agentCatalog(on).find((a) => a.id === id);
}

/** The computer a new chat starts on: a linked one (MachineInfo id), or null for this one. */
export const draftMachine = signal<string | null>(null);
/** What linked computers say about themselves (their agents, their home), by id. */
const machineHosts = signal<Record<string, HostInfo>>({});
/** The folder picked for new chats on each linked computer (paths are each computer's own). */
const machineCwd = signal<Record<string, string>>({});

/** What a computer says about itself: this one (null), or a linked one (its id) once it answered. */
export function hostOf(machine: string | null): HostInfo | null {
  return machine === null ? host.value : (machineHosts.value[machine] ?? null);
}

/** The host a new chat starts on: this one, or the linked computer picked (null until it answered). */
export const draftHost = computed<HostInfo | null>(() => hostOf(draftMachine.value));

/** Start new chats on a linked computer (its id), or on this one (null). */
function pickMachine(id: string | null): void {
  draftMachine.value = id;
  if (id !== null) askMachine(id);
}

/** Asks a linked computer about itself (its agents, its home), once. */
export function askMachine(id: string): void {
  if (machineHosts.peek()[id] === undefined) void loadMachine(id);
}

async function loadMachine(id: string): Promise<void> {
  try {
    const h = await client.rpc({ t: 'host.info', machine: id });
    machineHosts.value = { ...machineHosts.peek(), [id]: h };
  } catch (err) {
    toast(err instanceof Error ? err.message : 'That computer did not answer', 'warn');
    if (draftMachine.peek() === id) draftMachine.value = null;
  }
}

// A computer unlinked, or gone offline, since it was picked for new chats: they
// start on this one again (else every new chat would fail, with nothing on the
// bar to switch back). Runs whenever the host info is refreshed (`ready`, refreshHost).
effect(() => {
  const h = host.value;
  const m = draftMachine.value;
  if (h === null || m === null) return;
  if (!(h.machines ?? []).some((x) => x.id === m && x.online)) draftMachine.value = null;
});

/**
 * Asks the host what it has now, where the user is about to choose: an agent installed
 * or signed in to since wandr started shows up without restarting it. (Not while
 * connecting: `ready` brings the same.)
 */
export async function refreshHost(): Promise<void> {
  if (conn.peek().status !== 'open') return;
  try {
    host.value = await client.rpc({ t: 'host.info' });
  } catch {
    // An older wandr: what `ready` said stands.
  }
}

/**
 * New chats get a git worktree of their own (CreateSessionParams.worktree): the
 * folder sheet's "Own worktree". Only offered, and only sent, while the folder is
 * known to be in a repository (draftRepo).
 */
export const draftWorktree = signal(false);

/** Whether the new chat's folder is in a git repository: null until fs.list said. */
export const draftRepo = signal<boolean | null>(null);

/** The harness picked in this new chat, before falling back to the last one used. */
const picked = signal<Harness | null>(null);

/** The harness a new chat uses: the one picked, else the last used, else the first ready agent. */
export const draftHarness = computed<Harness>(() => {
  const list = agentCatalog(draftHost.value);
  const ready = (id: string | null): boolean => !!id && list.some((a) => a.id === id && a.available);
  const p = picked.value;
  if (p && p !== 'terminal') return p;
  const last = lastHarness.value;
  if (last && last !== 'terminal' && ready(last)) return last;
  return list.find((a) => a.available)?.id ?? list[0]?.id ?? DEFAULT_AGENT;
});

export interface DraftChoices {
  harness: Harness;
  info?: AgentInfo;
  model?: string;
  /** Levels the picked model accepts (empty: no thinking level setting). */
  efforts: EffortOption[];
  /** The level chosen; undefined sends none, so the agent's own setting applies. */
  effort?: string;
  /** What the agent uses for this model when no level is sent, if it says. */
  defaultEffort?: string;
  /** Context sizes the picked model offers (empty: no choice). */
  contextSizes: number[];
  /** The size chosen; undefined sends none, so the model's default applies. */
  contextSize?: number;
  /** The size the model runs with when none is sent. */
  defaultContextSize?: number;
  /** The picked model has a fast mode. */
  fastOffered: boolean;
  /** Fast mode as chosen for it; undefined sends none, so the agent's own setting applies. */
  fast?: boolean;
  mode: PermissionMode;
  modes: PermissionMode[];
  cwd: string;
}

export const draft = computed<DraftChoices>(() => {
  const harness = draftHarness.value;
  const info = agentInfo(harness);
  const prefs = harnessPrefs.value[harness] ?? {};
  const models = modelOptions(info);
  const model = prefs.model && models.some((m) => m.id === prefs.model) ? prefs.model : undefined;
  // Levels belong to the model: one remembered from another model may not exist on this one.
  const cur = currentModel(model, models);
  const efforts = cur?.efforts ?? [];
  const effort = efforts.find((e) => e.id === prefs.effort)?.id;
  // Sizes belong to the model too.
  const contextSizes = cur?.contextSizes ?? [];
  const contextSize = contextSizes.find((n) => n === prefs.contextSize);
  // So is fast mode.
  const fastOffered = cur?.fast === true;
  const modes = info?.permissionModes ?? CLASSIC_MODES;
  const mode = modes.find((m) => m === prefs.mode) ?? 'default';
  return {
    harness,
    info,
    model,
    efforts,
    ...(effort ? { effort } : {}),
    ...(cur?.defaultEffort ? { defaultEffort: cur.defaultEffort } : {}),
    contextSizes,
    ...(contextSize === undefined ? {} : { contextSize }),
    ...(cur?.defaultContextSize === undefined ? {} : { defaultContextSize: cur.defaultContextSize }),
    fastOffered,
    ...(fastOffered && prefs.fast !== undefined ? { fast: prefs.fast } : {}),
    mode,
    modes,
    cwd: folderOn(draftMachine.value, harness),
  };
});

/** The folder new chats use on a computer: the last one picked there, else its home. */
export function folderOn(machine: string | null, harness: Harness): string {
  if (machine !== null) return machineCwd.value[machine] ?? hostOf(machine)?.home ?? '~';
  return harnessPrefs.value[harness]?.cwd ?? host.value?.home ?? '~';
}

/** Where new chats start, computer and folder, as one key. */
export const draftPlace = computed(() => `${draftMachine.value ?? ''}\n${draft.value.cwd}`);

// Another folder or computer: whether it is a repository is not known yet, and a
// worktree asked for in the last one does not carry over.
draftPlace.subscribe(() => {
  batch(() => {
    draftWorktree.value = false;
    draftRepo.value = null;
  });
});

/** Asks whether `place` (draftPlace) is in a repository; the bar calls it when the place changes. */
export async function checkDraftRepo(place: string): Promise<void> {
  if (place !== draftPlace.peek() || draftRepo.peek() !== null) return;
  const machine = draftMachine.peek();
  let repo = false;
  try {
    const r = await client.rpc({
      t: 'fs.list',
      path: draft.peek().cwd,
      ...(machine === null ? {} : { machine }),
    });
    repo = r.repo === true;
  } catch {
    // A folder that cannot be listed gets no worktree.
  }
  if (place === draftPlace.peek()) draftRepo.value = repo;
}

export function pickHarness(id: Harness): void {
  batch(() => {
    picked.value = id;
    if (id !== 'terminal') lastHarness.value = id;
  });
}

/** How many agents the new chat screen offers. */
const QUICK = 3;

/**
 * The agents the new chat screen offers on the draft's computer, ready ones only:
 * the ones chats were started with most recently, then the last one picked, then
 * the rest. The one picked now is always among them.
 */
export const quickHarnesses = computed<AgentInfo[]>(() => {
  const machine = draftMachine.value;
  const ready = agentCatalog(draftHost.value).filter((a) => a.available);
  const byId = new Map(ready.map((a) => [a.id, a]));
  // Started, not last active: the order stays put while an agent works.
  const recent = sessions.value
    .filter((s) => s.kind === 'agent' && (s.machine?.id ?? null) === machine)
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .map((s) => s.agent ?? DEFAULT_AGENT);
  const order = [...recent, lastHarness.value ?? '', ...ready.map((a) => a.id)];
  const picks = [...new Set(order)].flatMap((id) => byId.get(id) ?? []).slice(0, QUICK);
  const now = byId.get(draftHarness.value);
  if (now !== undefined && !picks.includes(now)) picks.splice(QUICK - 1, 1, now);
  return picks;
});

export function pickModel(model: string | undefined): void {
  setHarnessPrefs(draftHarness.peek(), { model });
}

export function pickEffort(effort: string | undefined): void {
  setHarnessPrefs(draftHarness.peek(), { effort });
}

export function pickContextSize(contextSize: number | undefined): void {
  setHarnessPrefs(draftHarness.peek(), { contextSize });
}

export function pickFast(fast: boolean): void {
  setHarnessPrefs(draftHarness.peek(), { fast });
}

export function pickMode(mode: PermissionMode): void {
  setHarnessPrefs(draftHarness.peek(), { mode });
}

/** The folder new chats use on `machine` (a linked computer's id, or null for this one). */
export function pickFolder(
  cwd: string,
  harness: Harness = draftHarness.peek(),
  machine: string | null = draftMachine.peek(),
): void {
  if (machine !== null) {
    machineCwd.value = { ...machineCwd.peek(), [machine]: cwd };
    return;
  }
  setHarnessPrefs(harness, { cwd });
  pushRecentDir(cwd);
}

/**
 * The folder sheet's answer: new chats start on `machine`, in `cwd` there, in a
 * worktree of their own when `worktree` (only offered in a repository).
 */
export function pickPlace(machine: string | null, cwd: string, worktree = false): void {
  batch(() => {
    pickFolder(cwd, draftHarness.peek(), machine);
    pickMachine(machine);
  });
  // After the batch: a new place has just reset both (draftPlace above).
  if (worktree) {
    batch(() => {
      draftRepo.value = true;
      draftWorktree.value = true;
    });
  } else draftWorktree.value = false;
}

function termSize(): { cols: number; rows: number } {
  const fs = settings.value.termFontSize;
  const app = document.querySelector('.main') ?? document.querySelector('.app');
  const w = app?.clientWidth ?? innerWidth;
  const h = app?.clientHeight ?? innerHeight;
  return {
    cols: Math.max(40, Math.floor((w - 12) / (fs * 0.6))),
    rows: Math.max(12, Math.floor((h - 160) / (fs * 1.25))),
  };
}

function remember(s: SessionInfo): void {
  rememberCreated({ ...s, createdAt: Date.now() });
}

/**
 * Choosing Terminal opens one right away, in the new chat's folder. From the keyboard in
 * a chat: in that chat's folder and computer (`machine`), shown where `show` puts it,
 * and the new chat keeps its own choices (`pick` false).
 */
export async function openTerminal(
  cwd = draft.peek().cwd,
  {
    machine = draftMachine.peek(),
    show = openChat,
    pick = true,
  }: { machine?: string | null; show?: (id: string) => void; pick?: boolean } = {},
): Promise<void> {
  haptic('medium');
  try {
    const s = await client.rpc({
      t: 'session.create',
      params: { kind: 'terminal', cwd, ...termSize(), ...(machine === null ? {} : { machine }) },
    });
    if (pick) pickFolder(cwd, 'terminal', machine);
    remember(s);
    show(s.id);
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not open a terminal', 'warn');
  }
}

/**
 * A browser, blank (it asks for an address) or at `url`. Always on this
 * computer: its local servers are the ones the preview proxy reaches.
 */
export async function openBrowser(url?: string, show: (id: string) => void = openChat): Promise<void> {
  haptic('medium');
  try {
    const s = await client.rpc({
      t: 'session.create',
      params: { kind: 'browser', ...(url === undefined ? {} : { url }) },
    });
    remember(s);
    show(s.id);
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not open a browser', 'warn');
  }
}

/**
 * A mod's pane (lib/mods.ts), in the new chat's folder. Always on this computer,
 * where the mod runs: a new chat set to a linked one gives it no folder.
 */
export async function openPane(pane: { mod: string; id: string; name: string }): Promise<void> {
  haptic('medium');
  try {
    const cwd = draftMachine.peek() === null ? draft.peek().cwd : undefined;
    const s = await client.rpc({
      t: 'session.create',
      params: {
        kind: 'pane',
        pane: { mod: pane.mod, id: pane.id },
        title: pane.name,
        ...(cwd === undefined ? {} : { cwd }),
      },
    });
    remember(s);
    openChat(s.id);
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not open it', 'warn');
  }
}

/** The first message of a new chat, shown while its session is being created. */
export const starting = signal<PendingSend | null>(null);

/**
 * Send in a new chat: one gesture creates the session with the bar's choices
 * and sends the message. The bubble shows at once; when the session exists
 * the chat becomes that session, with the bubble carried over.
 */
export async function startChat(text: string, attachments: Attachment[] = []): Promise<void> {
  const d = draft.peek();
  if (d.harness === 'terminal') return;
  // Taken now: the bar can change while the chat is being created.
  const machine = draftMachine.peek();
  const worktree = draftWorktree.peek() && draftRepo.peek() === true;
  const pending = {
    localId: uid('local'),
    text,
    images: attachments.map((a) => `data:${a.mediaType};base64,${a.data}`),
    attachments,
    ts: Date.now(),
    status: 'sending' as const,
  };
  starting.value = pending;
  try {
    const s = await client.rpc({
      t: 'session.create',
      params: {
        kind: 'agent',
        agent: d.harness,
        cwd: d.cwd,
        ...(d.model ? { model: d.model } : {}),
        ...(d.effort ? { effort: d.effort } : {}),
        ...(d.contextSize === undefined ? {} : { contextSize: d.contextSize }),
        ...(d.fast === undefined ? {} : { fast: d.fast }),
        permissionMode: d.mode,
        ...(worktree ? { worktree: { name: text.slice(0, 200) } } : {}),
        ...(machine === null ? {} : { machine }),
      },
    });
    pickFolder(d.cwd, d.harness, machine);
    lastHarness.value = d.harness;
    batch(() => {
      remember(s);
      // What was typed while the chat was being created goes with it.
      saveDraft(s.id, loadDraft('new'));
      saveDraft('new', '');
      starting.value = null;
      picked.value = null;
      void client.sendChat(s.id, text, attachments);
      openStarted(s.id);
    });
  } catch (e) {
    if (starting.peek()?.localId !== pending.localId) return;
    starting.value = { ...pending, status: 'failed', ...(e instanceof Error ? { error: e.message } : {}) };
    toast(e instanceof Error ? e.message : 'Could not start the chat', 'warn');
  }
}

export function retryStart(): void {
  const s = starting.peek();
  if (s) void startChat(s.text, s.attachments);
}

/** Start a chat that continues a conversation found in "All chats". */
export async function resumeChat(params: {
  agent: AgentId;
  resumeId: string;
  cwd: string;
  title: string;
}): Promise<void> {
  try {
    const s = await client.rpc({ t: 'session.create', params: { kind: 'agent', ...params } });
    remember(s);
    openChat(s.id);
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not open that chat', 'warn');
  }
}
