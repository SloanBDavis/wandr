import type { ChatItem, SessionInfo } from '@wandr/protocol';
import type { ForkStart } from './fork.ts';
import type { ProcessRoot } from '../agents/types.ts';

/** A connected client as seen by a session. */
export interface Subscriber {
  readonly connId: number;
  /**
   * Send a pre-serialized frame. Returns false (and sends nothing) when the
   * socket is backed up; the session then drops the subscriber and the client
   * re-subscribes with a fresh snapshot once its socket drains.
   */
  sendFrame(frame: string): boolean;
  /** Tell the client this subscription went stale due to backpressure. */
  markStale(sessionId: string): void;
}

export type ChangeKind = 'structure' | 'activity';

export type AttentionReason = 'waiting' | 'turn' | 'pr';

/** What a session needs from the manager. */
export interface SessionHost {
  changed(kind: ChangeKind): void;
  /** The session needs the user (permission / question), finished a turn, or its pull request needs a look. */
  attention(session: SessionInfo, reason: AttentionReason): void;
}

export interface PersistedSession {
  info: SessionInfo;
  seq: number;
  titleLocked: boolean;
  nativeSessionId?: string;
  /** A side chat before its first turn: where it starts from. */
  fork?: ForkStart;
  /** Where the files sent with each queued message (`info.queued`) were saved, by message id. */
  queuedFiles?: Record<string, string[]>;
  /** What the agent gets instead of a queued message's text (a mod's slash command), by message id. */
  expanded?: Record<string, string>;
  command?: string;
  cols?: number;
  rows?: number;
}

export interface LiveSession {
  readonly info: SessionInfo;
  subscribe(sub: Subscriber, afterSeq?: number): Promise<void>;
  unsubscribe(sub: Subscriber): void;
  hasSubscribers(): boolean;
  /**
   * The processes it runs now (the agent, the shell). Their descendants count
   * as this session's: dev servers they start are offered for previews.
   */
  pids(): ProcessRoot[];
  rename(title: string): void;
  toRecord(): PersistedSession;
  /** Flush buffers to disk (daemon shutdown). */
  persist(): Promise<void>;
  /** Kill processes and free resources. */
  dispose(): Promise<void>;
}

/** One chat, as mods' hooks see it. */
export interface ChatRef {
  chatId: string;
  agent: string;
  cwd: string;
  /** As of the call. */
  status: SessionInfo['status'];
  model?: string;
}

/** What a mod's slash command made of a message (mods/host.ts). */
export type CommandOutcome =
  | { kind: 'send'; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'none' }
  | { kind: 'error'; text: string };

/**
 * What a chat asks of the mods (mods/host.ts): their hooks, permission
 * policies and slash commands. Nothing here throws: a mod's failure is the
 * mod's, counted and shown on it.
 */
export interface ChatMods {
  turnStart(turn: ChatRef & { text: string }): void;
  turnEnd(
    turn: ChatRef & {
      outcome: 'completed' | 'interrupted' | 'error';
      error?: string;
      reply?: string;
      durationMs?: number;
    },
  ): void;
  /** Some mod has a permission policy (the user is called only once they have answered). */
  hasPolicies(): boolean;
  /** A mod's answer to a permission ask, or undefined: the user decides. */
  permission(
    ask: ChatRef & { tool: string; title: string; command?: string; input?: unknown },
  ): Promise<{ decision: 'allow' | 'deny'; by: string } | undefined>;
  /** Runs the mod command `text` starts with; undefined when it names none. */
  command(text: string, chat: ChatRef): Promise<CommandOutcome | undefined>;
}

export type { ChatItem };
