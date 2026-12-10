/**
 * What the page can ask the Mac app it runs in for (apple/Wandr/Mac/WebShell.swift),
 * and its answers. Outside the Mac app (a phone, a browser) there is no `wandr`
 * message handler, and none of this shows.
 */
import { effect } from '@preact/signals';
import { isRecord, isString } from './guards';
import { panes } from './nav';

declare global {
  interface Window {
    webkit?: { messageHandlers?: { wandr?: { postMessage: (message: unknown) => unknown } } };
    /** Set by the Mac app: wandr runs on this Mac (the app can pair phones with it). */
    __wandrLocal?: boolean;
    __wandrShell?: string;
  }
}

const handler = () => window.webkit?.messageHandlers?.wandr;

/** Inside the Mac app (one that answers: 0.5.4 and later). */
export const inMacApp = (): boolean => window['__wandrShell'] === 'mac' && handler() !== undefined;

/**
 * Inside the Mac app, with wandr running on this Mac: it can pair a phone. (An older
 * app adds its handler only then, and does not say.)
 */
export const canPairPhone = (): boolean => handler() !== undefined && window['__wandrLocal'] !== false;

/** The Mac app shows the QR code a phone scans (its own sheet, over the page). */
export function pairPhone(): void {
  void ask({ type: 'pairPhone' }).catch(() => undefined);
}

/**
 * A request to the Mac app and its answer. Undefined from an app that does not answer
 * (before 0.5.4); an error the app gives is thrown.
 */
export async function ask(message: { type: string } & Record<string, unknown>): Promise<unknown> {
  const h = handler();
  if (!h) return undefined;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a WebKit message handler, not a window
  const r: unknown = h.postMessage(message);
  return r instanceof Promise ? ((await r) as unknown) : undefined;
}

/** A device paired with this Mac's wandr. */
export interface PairedDevice {
  id: string;
  name: string;
  /** ms */
  lastSeenAt: number;
  createdAt: number;
  /** This Mac app itself. */
  current: boolean;
}

function isDevice(x: unknown): x is PairedDevice {
  return isRecord(x) && isString(x['id']) && isString(x['name']) && typeof x['lastSeenAt'] === 'number';
}

/** The devices paired with wandr on this Mac, most recently seen first. */
export async function pairedDevices(): Promise<PairedDevice[] | undefined> {
  const r = await ask({ type: 'devices' });
  return Array.isArray(r) ? r.filter(isDevice) : undefined;
}

/** Signs a device out (and any paired through it). */
export const revokeDevice = (id: string): Promise<unknown> => ask({ type: 'revokeDevice', id });

/** Which releases the Mac app is offered: stable ones only, or betas as well. */
export type UpdateChannel = 'stable' | 'beta';

/** The Mac app's version and its updates. */
export interface AppUpdate {
  current: string;
  /** A release build, which replaces itself; one built from source shows the release instead. */
  selfUpdating: boolean;
  /** Absent from apps before the beta channel: they only know stable. */
  channel?: UpdateChannel;
  state: 'idle' | 'checking' | 'upToDate' | 'available' | 'installing' | 'failed';
  version?: string;
  message?: string;
}

const STATES: readonly AppUpdate['state'][] = [
  'idle',
  'checking',
  'upToDate',
  'available',
  'installing',
  'failed',
];

function asUpdate(x: unknown): AppUpdate | undefined {
  if (!isRecord(x) || !isString(x['current'])) return undefined;
  const state = STATES.find((s) => s === x['state']) ?? 'idle';
  return {
    current: x['current'],
    selfUpdating: x['selfUpdating'] === true,
    ...(x['channel'] === 'stable' || x['channel'] === 'beta' ? { channel: x['channel'] } : {}),
    state,
    ...(isString(x['version']) ? { version: x['version'] } : {}),
    ...(isString(x['message']) ? { message: x['message'] } : {}),
  };
}

export const appUpdate = async (): Promise<AppUpdate | undefined> => asUpdate(await ask({ type: 'update' }));
export const checkForUpdates = async (): Promise<AppUpdate | undefined> =>
  asUpdate(await ask({ type: 'checkForUpdates' }));
/** Switches the Mac app to `channel` and checks what it offers. */
export const setUpdateChannel = async (channel: UpdateChannel): Promise<AppUpdate | undefined> =>
  asUpdate(await ask({ type: 'setUpdateChannel', channel }));
/** Downloads the new version, quits and opens it (a release build). */
export const installUpdate = async (): Promise<AppUpdate | undefined> =>
  asUpdate(await ask({ type: 'installUpdate' }));

/** The Mac app shows its own notifications (WebKit has no Web Push): an app that says so. */
export const hasAppNotifications = (): boolean => inMacApp() && (window.wandrNative?.notifications ?? 0) >= 1;

/** Whether the Mac app notifies, and whether macOS lets it (off in System Settings). */
export interface AppNotifications {
  on: boolean;
  denied: boolean;
}

function asNotifications(x: unknown): AppNotifications | undefined {
  if (!isRecord(x) || typeof x['on'] !== 'boolean') return undefined;
  return { on: x['on'], denied: x['denied'] === true };
}

export const appNotifications = async (): Promise<AppNotifications | undefined> =>
  asNotifications(await ask({ type: 'notifications' }));
/** Turned on, macOS asks the user the first time: the answer says what they said. */
export const setAppNotifications = async (on: boolean): Promise<AppNotifications | undefined> =>
  asNotifications(await ask({ type: 'setNotifications', on }));

/** Whether the Mac app opens when the user logs in; undefined from an app that does not say. */
export async function openAtLogin(): Promise<boolean | undefined> {
  const r = await ask({ type: 'openAtLogin' });
  return typeof r === 'boolean' ? r : undefined;
}

/** Changes it; the answer is what macOS says afterwards, whether or not it took the change. */
export async function setOpenAtLogin(on: boolean): Promise<boolean | undefined> {
  const r = await ask({ type: 'setOpenAtLogin', on });
  return typeof r === 'boolean' ? r : undefined;
}

/**
 * Keeps the Mac app told which chats are on screen (the panes'), so that it does not
 * notify about them while its window is in front.
 */
export function reportShownChats(): void {
  if (!hasAppNotifications()) return;
  let last: string | undefined;
  effect(() => {
    const ids = panes.value.flatMap((p) => (p.r.name === 'session' ? [p.r.id] : []));
    const key = ids.join('\n');
    if (key === last) return;
    last = key;
    void ask({ type: 'shownSessions', ids }).catch(() => undefined);
  });
}
