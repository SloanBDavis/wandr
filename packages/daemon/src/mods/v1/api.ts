/**
 * The `wandr` object of mod API 1 (packages/mod-api): each call checked, then
 * handed to the mod host as what every API version registers (../types.ts).
 * A later wandr keeps this file as it is for API 1 mods.
 */
import type { Command, CommandResult, PermissionVerdict, Wandr } from '@wandr/mod-api';
import { describeError } from '../../log.ts';
import { isRecord } from '../../util/guards.ts';
import type { ModRegistrar } from '../types.ts';
import { kitAdapter } from './harness.ts';

const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const COMMAND_NAME = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
const RPC_NAME = /^[A-Za-z0-9][\w.:-]{0,63}$/;
/** An event's data, as JSON (`emit`): what a message to every device may carry. */
const EVENT_MAX = 64 * 1024;

function line(parts: unknown[]): string {
  return parts.map((p) => (typeof p === 'string' ? p : describeError(p))).join(' ');
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === 'string') : [];
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(rec(v))) if (typeof x === 'string') out[k] = x;
  return out;
}

/** What a command's `run` gave back, checked. */
function outcomeOf(result: CommandResult): { send: string } | { note: string } | undefined {
  const r: unknown = result;
  if (r === undefined || r === null) return undefined;
  const o = rec(r);
  if (typeof o['send'] === 'string') return { send: o['send'] };
  if (typeof o['note'] === 'string') return { note: o['note'] };
  throw new Error('run() must return { send: "…" }, { note: "…" } or nothing');
}

export function buildV1(r: ModRegistrar, apiVersion: string): Wandr {
  const wandr: Wandr = {
    api: apiVersion,
    version: r.appVersion,
    mod: Object.freeze({ id: r.id, dir: r.dir }),
    dataDir: r.dataDir,
    log: Object.freeze({
      info: (...m: unknown[]) => r.log('info', line(m)),
      warn: (...m: unknown[]) => r.log('warn', line(m)),
      error: (...m: unknown[]) => r.log('error', line(m)),
    }),
    harness(definition) {
      r.harness(kitAdapter(definition, r));
    },
    tools(server) {
      const s = rec(server);
      const name = strOf(s['name']) ?? '';
      if (!SERVER_NAME.test(name)) throw new Error('tools(): "name" must be letters, digits, "_" or "-"');
      const command = strOf(s['command']) ?? '';
      if (command === '') throw new Error('tools(): "command" is missing');
      r.tools({ name, command, args: stringList(s['args']), env: stringMap(s['env']) });
    },
    on(event: string, handler: unknown) {
      if (typeof handler !== 'function') throw new Error('on(): give it a function');
      const call = (turn: object): unknown => Reflect.apply(handler, undefined, [{ ...turn }]);
      if (event === 'turnStart') r.turnStart(call);
      else if (event === 'turnEnd') r.turnEnd(call);
      else throw new Error(`on(): there is no event "${event}" (turnStart, turnEnd)`);
    },
    permissions(policy) {
      if (typeof (policy as unknown) !== 'function') throw new Error('permissions(): give it a function');
      r.policy(async (ask) => {
        const v: unknown = await policy({ ...ask });
        if (v === undefined || v === null) return undefined;
        if (v === 'allow' || v === 'deny') return v satisfies PermissionVerdict;
        throw new Error('a permission policy must answer "allow", "deny" or undefined');
      });
    },
    command(command: Command) {
      const c = rec(command);
      const name = strOf(c['name']) ?? '';
      if (!COMMAND_NAME.test(name))
        throw new Error('command(): "name" must be lowercase letters, digits, ":", "_" or "-"');
      if (typeof c['run'] !== 'function') throw new Error('command(): "run" must be a function');
      const description = strOf(c['description']);
      const argumentHint = strOf(c['argumentHint']);
      r.command({
        name,
        ...(description === undefined ? {} : { description: description.slice(0, 200) }),
        ...(argumentHint === undefined ? {} : { argumentHint: argumentHint.slice(0, 60) }),
        run: async (ctx) => outcomeOf(await command.run({ ...ctx })),
      });
    },
    rpc(name: string, handler: unknown) {
      if (typeof name !== 'string' || !RPC_NAME.test(name))
        throw new Error('rpc(): the name must be letters, digits, ".", ":", "_" or "-" (64 at most)');
      if (typeof handler !== 'function') throw new Error('rpc(): give it a function');
      r.rpc(name, async (args, caller) => {
        const out: unknown = await Reflect.apply(handler, undefined, [args, { ...caller }]);
        return out;
      });
    },
    emit(name: string, data?: unknown) {
      if (typeof name !== 'string' || !RPC_NAME.test(name))
        throw new Error('emit(): the name must be letters, digits, ".", ":", "_" or "-" (64 at most)');
      let json: string | undefined;
      if (data !== undefined) {
        try {
          json = JSON.stringify(data) as string | undefined;
        } catch (err) {
          throw new Error(`emit(): the data must be JSON: ${describeError(err)}`, { cause: err });
        }
        if (json === undefined) throw new Error('emit(): the data must be JSON');
        if (Buffer.byteLength(json) > EVENT_MAX)
          throw new Error(`emit(): the data is more than ${EVENT_MAX / 1024} KB of JSON`);
      }
      r.emit(name, json);
    },
  };
  return Object.freeze(wandr);
}
