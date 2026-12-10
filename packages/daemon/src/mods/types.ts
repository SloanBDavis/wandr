/**
 * What a mod registers, as the mod host keeps it: the same whichever API
 * version the mod was written against. Each API version (v1/) turns its own
 * `wandr` object's calls into these, so the host and the daemon core can
 * change without a mod noticing, and a later wandr can keep loading API 1
 * mods next to newer ones.
 */
import type { AgentAdapter, McpServer } from '../agents/types.ts';
import type { ChatMods, ChatRef } from '../sessions/types.ts';

export type TurnStartEvent = Parameters<ChatMods['turnStart']>[0];
export type TurnEndEvent = Parameters<ChatMods['turnEnd']>[0];
export type PermissionEvent = Parameters<ChatMods['permission']>[0];
export type Verdict = 'allow' | 'deny' | undefined;

export interface ModCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  run(context: ChatRef & { args: string }): Promise<{ send: string } | { note: string } | undefined>;
}

/** A function for a mod's web code: its result is sent as JSON. */
export type ModRpc = (args: unknown, caller: { local: boolean }) => Promise<unknown>;

/** One running mod's side of the host: everything its API object does goes through here. */
export interface ModRegistrar {
  readonly id: string;
  readonly name: string;
  readonly dir: string;
  readonly dataDir: string;
  /** wandr's version. */
  readonly appVersion: string;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  /** An agent, already made an adapter by the API layer. Throws when its id is taken. */
  harness(adapter: AgentAdapter): void;
  /** Throws when the name is taken. */
  tools(server: McpServer): void;
  turnStart(handler: (turn: TurnStartEvent) => unknown): void;
  turnEnd(handler: (turn: TurnEndEvent) => unknown): void;
  policy(decide: (ask: PermissionEvent) => Verdict | Promise<Verdict>): void;
  /** Throws when the name is taken. */
  command(command: ModCommand): void;
  /** A function for the mod's web code. Throws when the name is taken (in this mod). */
  rpc(name: string, handler: ModRpc): void;
  /** An event for the mod's web code on every device that listens: `data` as JSON text, if any. */
  emit(name: string, json: string | undefined): void;
  /** The mod's code threw in something wandr called (a harness's callback): counted on the mod. */
  fault(what: string, err: unknown): void;
}
