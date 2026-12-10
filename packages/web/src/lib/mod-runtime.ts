import { effect } from '@preact/signals';
import { MOD_API_VERSION, type Device, type WandrWeb } from '@wandr/mod-api';
import type { ModInfo } from '@wandr/protocol';
import { Fragment, h } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { jsx, jsxs } from 'preact/jsx-runtime';
import { wide } from '../ui/drawer';
import { modUi } from '../ui/mod-ui';
import { client } from './client';
import { isRecord } from './guards';
import {
  SLOTS,
  describe,
  dropEntries,
  onComputer,
  paneEntries,
  rendererEntries,
  reportFault,
  slotEntries,
  webRuns,
  type ModComponent,
  type WebRun,
} from './mods';
import { host } from './state';

/**
 * Runs the mods' web code on this device (docs/mods.md, "Web code"): each mod
 * the computer runs with web code (`ModInfo.web`, its bundle's URL) is imported
 * and its `activate` called with a `WandrWeb`; what it adds goes in lib/mods.ts.
 * A mod switched off, removed or updated there is stopped here at once: its
 * entries go, its cleanup runs, and the new bundle (a new URL) is loaded.
 *
 * The bundle's JSX calls the app's own JSX functions, which are put where it
 * looks for them (`Symbol.for('wandr.jsx')`, see the daemon's mods/web.ts).
 */

/** How long a web `activate` may take. */
const ACTIVATE_MS = 10_000;
const PANE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

type Run = WebRun & { cleanup?: () => unknown };

/** A handler of a mod's events (`wandr.on`), of one run of its web code. */
interface Listener {
  mod: string;
  gen: number;
  name: string;
  handler: (data: unknown) => unknown;
}

const runs = new Map<string, Run>();
const listeners = new Set<Listener>();
let gens = 0;
let seqs = 0;

/** The computer sends this device the events of the mods that listen here, and no others. */
const listen = (): void => client.listenMods([...new Set([...listeners].map((l) => l.mod))]);

/** Takes away a run's handlers of events. */
function dropListeners(gen: number): void {
  let dropped = false;
  for (const l of listeners)
    if (l.gen === gen) {
      listeners.delete(l);
      dropped = true;
    }
  if (dropped) listen();
}

/** A mod's event (`mods.event`): to the handlers its current run has for it. */
function hear(mod: string, name: string, data: unknown): void {
  const gen = runs.get(mod)?.gen;
  for (const l of Array.from(listeners)) {
    if (l.mod !== mod || l.gen !== gen || l.name !== name || !listeners.has(l)) continue;
    const what = `on ${name}`;
    try {
      const out = l.handler(data);
      if (out instanceof Promise) out.catch((err: unknown) => reportFault(mod, l.gen, what, err));
    } catch (err) {
      reportFault(mod, l.gen, what, err);
    }
  }
}

function publish(): void {
  webRuns.value = new Map([...runs].map(([id, r]) => [id, { ...r }]));
}

const current = (r: WebRun): boolean => runs.get(r.mod)?.gen === r.gen;

function fail(r: WebRun, what: string, err: unknown): void {
  dropEntries(r.gen);
  dropListeners(r.gen);
  r.status = 'failed';
  r.error = describe(err);
  reportFault(r.mod, r.gen, what, err);
  publish();
}

function cleanUp(r: Run): void {
  const cleanup = r.cleanup;
  if (cleanup === undefined) return;
  delete r.cleanup;
  void Promise.resolve()
    .then(cleanup)
    .catch((err: unknown) => reportFault(r.mod, r.gen, 'stop', err));
}

function stop(id: string): void {
  const r = runs.get(id);
  if (r === undefined) return;
  runs.delete(id);
  dropEntries(r.gen);
  dropListeners(r.gen);
  cleanUp(r);
  publish();
}

async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A mod's component, as far as can be told: a function. */
function componentOf(x: unknown, what: string): ModComponent {
  if (typeof x !== 'function') throw new Error(`${what} needs a component (a function)`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a function is all a component is
  return x as ModComponent;
}

function api(r: WebRun): WandrWeb {
  const live = (): boolean => current(r) && r.status !== 'failed';
  const prefix = `[mod ${r.mod}]`;
  const device: Device = {
    get type() {
      return wide.value ? 'desktop' : 'phone';
    },
    get computer() {
      return onComputer.value;
    },
  };
  const web: Omit<WandrWeb, 'h' | 'Fragment' | 'call' | 'on'> = {
    api: MOD_API_VERSION,
    version: host.peek()?.daemonVersion ?? '',
    mod: { id: r.mod, name: r.name },
    device,
    log: {
      info: (...msg: unknown[]) => console.info(prefix, ...msg),
      warn: (...msg: unknown[]) => console.warn(prefix, ...msg),
      error: (...msg: unknown[]) => console.error(prefix, ...msg),
    },
    useState,
    useEffect,
    useRef,
    useMemo,
    useCallback,
    ui: modUi(r.mod, r.gen),
    // What a mod passes is checked: its code is JavaScript, whatever its types say.
    slot(name: unknown, component: unknown, options?: unknown): void {
      const slot = SLOTS.find((x) => x === name);
      if (slot === undefined)
        throw new Error(`"${describe(name)}" is not a place in the app: one of ${SLOTS.join(', ')}`);
      const c = componentOf(component, `slot("${slot}")`);
      if (!live()) return;
      const title = isRecord(options) ? options['title'] : undefined;
      slotEntries.value = [
        ...slotEntries.peek(),
        {
          mod: r.mod,
          gen: r.gen,
          seq: seqs++,
          slot,
          component: c,
          ...(typeof title === 'string' && title !== '' ? { title } : {}),
        },
      ];
    },
    pane(def: unknown): void {
      const id = isRecord(def) ? def['id'] : undefined;
      if (!isRecord(def) || typeof id !== 'string' || !PANE_ID.test(id))
        throw new Error('A pane needs an id: lowercase letters, digits, ".", "_" or "-"');
      const name = def['name'];
      if (typeof name !== 'string' || name.trim() === '') throw new Error(`Pane "${id}" needs a name`);
      const render = componentOf(def['render'], `Pane "${id}"`);
      const icon = def['icon'];
      const monogram = def['monogram'];
      if (!live()) return;
      if (paneEntries.peek().some((p) => p.mod === r.mod && p.id === id))
        throw new Error(`There is a pane "${id}" in this mod already`);
      paneEntries.value = [
        ...paneEntries.peek(),
        {
          mod: r.mod,
          gen: r.gen,
          seq: seqs++,
          id,
          name: name.trim(),
          ...(typeof icon === 'string' ? { icon } : {}),
          ...(typeof monogram === 'string' && monogram !== '' ? { monogram: monogram.slice(0, 2) } : {}),
          render,
        },
      ];
    },
    renderTool(tool: unknown, component: unknown): void {
      if (typeof tool !== 'string' || tool === '') throw new Error('renderTool needs the name of a tool');
      const c = componentOf(component, `renderTool("${tool}")`);
      if (!live()) return;
      rendererEntries.value = [
        ...rendererEntries.peek(),
        { mod: r.mod, gen: r.gen, seq: seqs++, tool, component: c },
      ];
    },
  };
  const call = (name: unknown, args?: unknown): Promise<unknown> => {
    if (typeof name !== 'string' || name === '') return Promise.reject(new Error('call needs a name'));
    return client.rpc({ t: 'mods.call', mod: r.mod, name, ...(args === undefined ? {} : { args }) });
  };
  const on = (name: unknown, handler: unknown): (() => void) => {
    if (typeof name !== 'string' || name === '') throw new Error('on needs the name of an event');
    if (typeof handler !== 'function') throw new Error(`on("${name}") needs a function`);
    if (!live()) return () => undefined;
    const l: Listener = {
      mod: r.mod,
      gen: r.gen,
      name,
      handler: (data) => Reflect.apply(handler, undefined, [data]),
    };
    listeners.add(l);
    listen();
    return () => {
      if (listeners.delete(l)) listen();
    };
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Preact's h and Fragment, and JSON answers and events, as the API types them
  return { ...web, h, Fragment, call, on } as unknown as WandrWeb;
}

async function start(m: ModInfo & { web: string }): Promise<void> {
  const r: Run = { mod: m.id, name: m.name, url: m.web, gen: ++gens, status: 'loading' };
  runs.set(m.id, r);
  publish();
  let code: unknown;
  try {
    code = await import(/* @vite-ignore */ m.web);
  } catch (err) {
    if (current(r)) fail(r, 'load', err);
    return;
  }
  if (!current(r)) return;
  const activate = isRecord(code) ? code['activate'] : undefined;
  if (typeof activate !== 'function') {
    fail(r, 'activate', new Error('Its web code has no activate function'));
    return;
  }
  try {
    const result: unknown = await withTimeout(
      Promise.resolve().then((): unknown => Reflect.apply(activate, undefined, [api(r)])),
      ACTIVATE_MS,
      `activate did not finish within ${ACTIVATE_MS / 1000} s`,
    );
    if (typeof result === 'function') r.cleanup = (): unknown => Reflect.apply(result, undefined, []);
    // Stopped while it started: what it did is undone.
    if (!current(r)) {
      cleanUp(r);
      return;
    }
    r.status = 'running';
    publish();
  } catch (err) {
    if (current(r)) fail(r, 'activate', err);
  }
}

/** In step with the mods the computer runs: started, stopped and updated as they are there. */
function sync(mods: readonly ModInfo[]): void {
  const want = new Map<string, ModInfo & { web: string }>();
  for (const m of mods)
    if (m.state === 'running' && m.web !== undefined) want.set(m.id, { ...m, web: m.web });
  for (const [id, r] of runs) if (want.get(id)?.web !== r.url) stop(id);
  for (const [id, m] of want) if (!runs.has(id)) void start(m);
}

/** The mod whose code a stack trace (or a file name) is in: its bundle is named `wandr-mod://<id>/…`. */
const modOf = (where: unknown): Run | undefined => {
  const id =
    typeof where === 'string' ? /wandr-mod:\/\/([a-z0-9][a-z0-9._-]*)\//.exec(where)?.[1] : undefined;
  return id === undefined ? undefined : runs.get(id);
};

let started = false;

export function startMods(): void {
  if (started) return;
  started = true;
  // The mods' JSX: the app's own functions (see above).
  Object.defineProperty(globalThis, Symbol.for('wandr.jsx'), {
    value: Object.freeze({ jsx, jsxs, Fragment }),
  });
  client.modEvent = hear;
  let asked: unknown = null;
  effect(() => {
    const info = host.value;
    // Not connected yet: what runs stays until the computer says.
    if (info === null) return;
    sync(info.mods ?? []);
    // Whether this is the computer, once per computer: it alone may switch mods.
    if (asked === info.name || info.mods === undefined) return;
    asked = info.name;
    client.rpc({ t: 'mods.list' }).then(
      (r) => {
        onComputer.value = r.canManage;
        return r;
      },
      () => undefined,
    );
  });
  // What a mod's own handlers throw (a click, a timer) is not the app's: reported as the mod's.
  addEventListener('error', (e) => {
    const r = modOf(e.error instanceof Error ? e.error.stack : undefined) ?? modOf(e.filename);
    if (r === undefined) return;
    e.preventDefault();
    reportFault(r.mod, r.gen, 'event', e.error ?? e.message);
  });
  addEventListener('unhandledrejection', (e) => {
    const reason: unknown = e.reason;
    const r = modOf(reason instanceof Error ? reason.stack : undefined);
    if (r === undefined) return;
    e.preventDefault();
    reportFault(r.mod, r.gen, 'promise', reason);
  });
}
