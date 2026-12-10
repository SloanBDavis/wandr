/**
 * What ACP agents told us in earlier sessions: their models, permission modes
 * and slash commands. An ACP agent only says these once a session exists, so a new chat
 * would have nothing to pick from; the last answer is kept (in
 * `<state>/acp-options.json`) and offered until the next session corrects it.
 * Also what an agent said of itself as it started (`initialize`, wandr's conventions
 * in `agentCapabilities._meta.wandr`, docs/mods.md), which the app shows before a chat.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelOption, PermissionMode, SlashCommand } from '@wandr/protocol';
import { stateDir } from '../../config.ts';
import { isRecord } from '../../util/guards.ts';
import { writeFileAtomic } from '../../util/files.ts';

/** What an agent says of itself in `initialize` (`agentCapabilities._meta.wandr`). */
export interface AcpAdvertised {
  /** Its name where space is short (AgentAdapter.shortName). */
  shortName?: string;
  /** A session/prompt sent while one runs ends that one, and it turns to the new one (AcpAgentConfig.promptsAnytime). */
  promptsAnytime?: boolean;
  /** Its cancel stops its background work too (AcpAgentConfig.stopsBackground). */
  stopsBackground?: boolean;
  /** It takes `_wandr/steer`: a message for the turn that runs, which goes on. */
  steer?: boolean;
  /** …also while a tool call of its own is open. */
  steerDuringTools?: boolean;
  /** It takes `_wandr/stop_task` for a call it marked `stoppable`. */
  stopTask?: boolean;
}

/** The capabilities in `v` (`agentCapabilities._meta.wandr`, or a kept copy), checked. */
export function readAdvertised(v: unknown): AcpAdvertised {
  if (!isRecord(v)) return {};
  const out: AcpAdvertised = {};
  const name = v['shortName'];
  if (typeof name === 'string' && name.trim() !== '') out.shortName = name.trim().slice(0, 30);
  if (v['promptsAnytime'] === true) out.promptsAnytime = true;
  if (v['stopsBackground'] === true) out.stopsBackground = true;
  const steer = v['steer'];
  if (steer === true || isRecord(steer)) out.steer = true;
  if (v['steerDuringTools'] === true || (isRecord(steer) && steer['duringToolCalls'] === true))
    out.steerDuringTools = true;
  if (v['stopTask'] === true) out.stopTask = true;
  return out;
}

export interface AcpOptions {
  modelOptions?: ModelOption[];
  permissionModes?: PermissionMode[];
  commands?: SlashCommand[];
  advertised?: AcpAdvertised;
}

let cache: Map<string, AcpOptions> | undefined;

const file = (): string => join(stateDir(), 'acp-options.json');

function load(): Map<string, AcpOptions> {
  if (cache !== undefined) return cache;
  cache = new Map();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file(), 'utf8'));
    if (isRecord(parsed)) {
      for (const [id, value] of Object.entries(parsed)) {
        if (!isRecord(value)) continue;
        const models = Array.isArray(value['modelOptions'])
          ? value['modelOptions'].filter((m): m is ModelOption => isRecord(m) && typeof m['id'] === 'string')
          : undefined;
        const modes = Array.isArray(value['permissionModes'])
          ? value['permissionModes'].filter((m): m is PermissionMode => typeof m === 'string')
          : undefined;
        const commands = Array.isArray(value['commands'])
          ? value['commands'].filter(
              (c): c is SlashCommand => isRecord(c) && typeof c['name'] === 'string' && c['name'] !== '',
            )
          : undefined;
        const advertised = readAdvertised(value['advertised']);
        cache.set(id, {
          ...(Object.keys(advertised).length > 0 ? { advertised } : {}),
          ...(models && models.length > 0 ? { modelOptions: models } : {}),
          ...(modes && modes.length > 0 ? { permissionModes: modes } : {}),
          ...(commands && commands.length > 0 ? { commands } : {}),
        });
      }
    }
  } catch {
    // No file yet, or unreadable: nothing remembered.
  }
  return cache;
}

/** What agent `id` offered the last time it ran a session. */
export function rememberedOptions(id: string): AcpOptions | undefined {
  return load().get(id);
}

/** Keeps what a session of agent `id` reported, when it differs from what is kept. */
export function rememberOptions(id: string, options: AcpOptions): void {
  const all = load();
  const before = all.get(id);
  const next: AcpOptions = { ...before, ...options };
  // A session knows the thinking levels of the model it runs only: the ones learnt
  // for the agent's other models stay.
  if (options.modelOptions !== undefined && before?.modelOptions !== undefined) {
    const kept = new Map(before.modelOptions.map((m) => [m.id, m.efforts]));
    next.modelOptions = options.modelOptions.map((m) => {
      const efforts = m.efforts ?? kept.get(m.id);
      return efforts === undefined ? m : Object.assign({}, m, { efforts });
    });
  }
  if (JSON.stringify(all.get(id)) === JSON.stringify(next)) return;
  all.set(id, next);
  void writeFileAtomic(file(), JSON.stringify(Object.fromEntries(all))).catch(() => undefined);
}
