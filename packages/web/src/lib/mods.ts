import { signal } from '@preact/signals';
import type { ChatInfo, ToolImage, ToolView } from '@wandr/mod-api';
import { DEFAULT_AGENT, type ModPaneRef, type SessionInfo, type ToolItem } from '@wandr/protocol';
import type { ComponentType } from 'preact';
import { client } from './client';
import { picUrl, picsOf, type Pic } from './images';
import { host } from './state';

/**
 * What the mods' web code (docs/mods.md, "Web code") has put in the app on this
 * device: the components it fills the app's places with, its panes and its
 * views of tool calls, and how each mod's web code is doing here. The loader
 * (lib/mod-runtime.ts) fills it; the places read it.
 *
 * Every entry carries the mod's `gen`: the run of its web code it came from. A
 * mod switched off, updated or failed takes all of its run's entries with it.
 */

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * The app runs on the computer itself (the Mac app, or a browser there), not on a
 * phone: what the computer says (`mods.list`, which only it may switch), and until
 * it has, a guess from the page's address.
 */
export const onComputer = signal(window['__wandrLocal'] ?? LOCAL_HOST.test(location.hostname));

/** The places a mod can draw in (mod API `SlotProps`). */
export const SLOTS = ['chat.actions', 'composer.chips', 'settings.section', 'sidebar.footer'] as const;
export type SlotName = (typeof SLOTS)[number];

/** A mod's component: its props are the place's, and it may draw anything (or throw). */
// oxlint-disable-next-line typescript/no-explicit-any -- a mod's component takes the props of its place
export type ModComponent = ComponentType<any>;

interface Entry {
  /** The mod's id. */
  mod: string;
  /** Its run (see above). */
  gen: number;
  /** In the order it was added (several in one place: by mod id, then this). */
  seq: number;
}

export interface SlotEntry extends Entry {
  slot: SlotName;
  component: ModComponent;
  title?: string;
}

export interface PaneEntry extends Entry {
  id: string;
  name: string;
  icon?: string;
  monogram?: string;
  render: ModComponent;
}

export interface RendererEntry extends Entry {
  tool: string;
  component: ModComponent;
}

/** A mod's web code on this device. */
export interface WebRun {
  mod: string;
  name: string;
  /** Its bundle (`ModInfo.web`). */
  url: string;
  gen: number;
  status: 'loading' | 'running' | 'failed';
  /** Why it failed. */
  error?: string;
}

export const webRuns = signal<ReadonlyMap<string, WebRun>>(new Map());
export const slotEntries = signal<readonly SlotEntry[]>([]);
export const paneEntries = signal<readonly PaneEntry[]>([]);
export const rendererEntries = signal<readonly RendererEntry[]>([]);

const byMod = <T extends Entry>(a: T, b: T): number =>
  a.mod === b.mod ? a.seq - b.seq : a.mod < b.mod ? -1 : 1;

/** What fills `slot`, in order. */
export const slotFill = (slot: SlotName): SlotEntry[] =>
  slotEntries.value.filter((e) => e.slot === slot).toSorted(byMod);

/** The panes the mods offer, in order. */
export const paneKinds = (): PaneEntry[] => paneEntries.value.toSorted(byMod);

/** The pane a pane session shows, while its mod's web code has it. */
export const paneOf = (ref: ModPaneRef | undefined): PaneEntry | undefined =>
  ref === undefined ? undefined : paneEntries.value.find((p) => p.mod === ref.mod && p.id === ref.id);

/** The component that draws calls of `tool`: the first mod's, by id. */
export const rendererOf = (tool: string): RendererEntry | undefined =>
  rendererEntries.value.filter((r) => r.tool === tool).toSorted(byMod)[0];

/** A mod's name, from the computer's list (its id when it is not there). */
export const modName = (id: string): string => host.value?.mods?.find((m) => m.id === id)?.name ?? id;

/** A chat, as a mod's component gets it: drawn again when it changes, so `status` is live. */
export const chatInfo = (s: SessionInfo): ChatInfo => ({
  chatId: s.id,
  agent: s.agent ?? DEFAULT_AGENT,
  cwd: s.cwd,
  title: s.title,
  status: s.status,
  ...(s.model === undefined ? {} : { model: s.model }),
});

/** The app's own image behind a mod's `ToolImage` (for `ui.Images`). */
const toolPics = new WeakMap<ToolImage, Pic>();

export const picOf = (image: ToolImage): Pic | undefined => toolPics.get(image);

/** A tool call, as a mod's `renderTool` component gets it. */
export function toolView(t: ToolItem, chatId: string): ToolView {
  const images = picsOf(chatId, t.images).map((pic): ToolImage => {
    const ref = pic.ref;
    const image: ToolImage = {
      id: ref?.id ?? pic.key,
      mediaType: ref?.mediaType ?? '',
      url: (width?: number) => picUrl(pic, width),
    };
    if (ref?.name !== undefined) image.name = ref.name;
    if (ref?.width !== undefined) image.width = ref.width;
    if (ref?.height !== undefined) image.height = ref.height;
    toolPics.set(image, pic);
    return image;
  });
  const stoppable = t.status === 'running' && t.stoppable === true;
  return {
    id: t.id,
    name: t.name,
    title: t.title,
    input: t.input,
    ...(t.output === undefined ? {} : { output: t.output }),
    ...(t.outputTruncated === true ? { outputTruncated: true } : {}),
    status: t.status,
    chatId,
    ...(t.detail === undefined ? {} : { detail: t.detail }),
    ...(t.parentId === undefined ? {} : { parentId: t.parentId }),
    background: t.detail?.type === 'command' && t.detail.background === true,
    stoppable,
    images,
    stop: async () => {
      if (!stoppable) throw new Error('This cannot be stopped on its own.');
      await client.rpc({ t: 'chat.stopTask', sessionId: chatId, itemId: t.id });
    },
  };
}

/** What a pane session is, for a subtitle: its pane's name, or its mod's. */
export function paneLabel(s: Pick<SessionInfo, 'pane'>): string {
  const p = paneOf(s.pane);
  if (p !== undefined) return p.name;
  return s.pane === undefined ? 'Pane' : modName(s.pane.mod);
}

/** The glyph of a pane session (see ui/glyph.tsx). */
export const paneGlyph = (ref: ModPaneRef | undefined): string =>
  ref === undefined ? 'pane:' : `pane:${ref.mod}/${ref.id}`;

/** The pane a `paneGlyph` names: its icon or two letters. */
export function paneMark(kind: string): { icon?: string; monogram?: string } {
  const [mod = '', id = ''] = kind.slice('pane:'.length).split('/');
  const p = paneOf({ mod, id });
  return {
    ...(p?.icon === undefined ? {} : { icon: p.icon }),
    ...(p?.monogram === undefined ? {} : { monogram: p.monogram }),
  };
}

/** Takes away everything a run of a mod's web code added. */
export function dropEntries(gen: number): void {
  const keep = <T extends Entry>(list: readonly T[]): readonly T[] =>
    list.some((e) => e.gen === gen) ? list.filter((e) => e.gen !== gen) : list;
  slotEntries.value = keep(slotEntries.peek());
  paneEntries.value = keep(paneEntries.peek());
  rendererEntries.value = keep(rendererEntries.peek());
}

const MESSAGE_MAX = 2000;
/** What was reported already: once per run, place and message. */
const reported = new Set<string>();

export function describe(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  try {
    const json: unknown = JSON.stringify(err);
    return typeof json === 'string' ? json : String(err);
  } catch {
    return String(err);
  }
}

/**
 * What a mod's web code threw: in the console here, and to the computer, which
 * counts it on the mod (Settings shows it). `what` says where, e.g. "slot chat.actions".
 */
export function reportFault(mod: string, gen: number, what: string, err: unknown): void {
  const message = describe(err).slice(0, MESSAGE_MAX);
  // A warning, not an error: the app goes on, without that part of the mod.
  console.warn(`[mod ${mod}] ${what}: ${message}`);
  const key = `${gen}\n${what}\n${message}`;
  if (reported.has(key)) return;
  reported.add(key);
  client.send({ t: 'mods.fault', mod, what: what.slice(0, 200), error: message });
}
