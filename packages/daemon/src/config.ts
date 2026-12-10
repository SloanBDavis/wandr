import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HostSettings } from '@wandr/protocol';
import pkg from '../package.json' with { type: 'json' };
import { JsonWriter, readJson } from './util/files.ts';
import { isRecord } from './util/guards.ts';

export const DAEMON_VERSION: string = pkg.version;
export const DEFAULT_PORT = 7777;

/**
 * The screen worker entry. In the compiled executable it is a separate
 * embedded entrypoint addressed by its relative name; in dev it sits next to
 * this module.
 */
export const SCREEN_WORKER_URL = Bun.isStandaloneExecutable
  ? './screen-worker.ts'
  : new URL('./screen-worker.ts', import.meta.url).href;

/** State directory: `~/.wandr`, overridable with `WANDR_HOME`. */
export function stateDir(): string {
  const fromEnv = process.env['WANDR_HOME'];
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.wandr');
}

export interface StatePaths {
  root: string;
  devices: string;
  sessions: string;
  transcripts: string;
  terminals: string;
  /** Per-session image store (images/store.ts). */
  images: string;
  /** Search index of past conversations (history/index-file.ts). */
  index: string;
  vapid: string;
  control: string;
  /** wandr's settings on this computer (SettingsFile). */
  settings: string;
}

export function statePaths(root: string): StatePaths {
  return {
    root,
    devices: join(root, 'devices.json'),
    sessions: join(root, 'sessions.json'),
    transcripts: join(root, 'transcripts'),
    terminals: join(root, 'terminals'),
    images: join(root, 'images'),
    index: join(root, 'index'),
    vapid: join(root, 'vapid.json'),
    control: join(root, 'control.json'),
    settings: join(root, 'settings.json'),
  };
}

export function envFlag(name: string): boolean {
  const v = process.env[name];
  return v === '1' || v === 'true' || v === 'yes';
}

/** wandr's settings on this computer (`HostInfo.settings`), the same for every phone. */
export class SettingsFile {
  private readonly writer: JsonWriter;

  private constructor(
    path: string,
    private value: HostSettings,
  ) {
    this.writer = new JsonWriter(path, () => ({ v: 1, ...this.value }), 0);
  }

  static async load(path: string): Promise<SettingsFile> {
    const raw = await readJson(path);
    const saved = isRecord(raw) ? raw : {};
    return new SettingsFile(path, { checkpoints: saved['checkpoints'] !== false });
  }

  /** As they apply now: WANDR_NO_CHECKPOINTS switches snapshots off whatever was chosen. */
  get(): HostSettings {
    return { ...this.value, checkpoints: this.value.checkpoints && !envFlag('WANDR_NO_CHECKPOINTS') };
  }

  async set(patch: Partial<HostSettings>): Promise<HostSettings> {
    this.value = { ...this.value, ...patch };
    await this.writer.flush();
    return this.get();
  }
}
