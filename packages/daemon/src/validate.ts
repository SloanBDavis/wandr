/**
 * Hand-written validation for inbound client frames. Every accepted message
 * is rebuilt field by field, so unknown properties never reach the core.
 */
import type {
  AgentId,
  Attachment,
  ClientMessage,
  CreateSessionParams,
  HistoryQuery,
  PermissionDecision,
  PermissionMode,
  SessionKind,
} from '@wandr/protocol';
import { isRecord, parseJson } from './util/guards.ts';

class Invalid extends Error {}

type Obj = Record<string, unknown>;

function obj(v: unknown, what: string): Obj {
  if (!isRecord(v)) throw new Invalid(`${what} must be an object`);
  return v;
}

function str(o: Obj, key: string, max: number, min = 0): string {
  const v = o[key];
  if (typeof v !== 'string') throw new Invalid(`${key} must be a string`);
  if (v.length > max || v.length < min) throw new Invalid(`${key} has invalid length`);
  return v;
}

function optStr(o: Obj, key: string, max: number): string | undefined {
  return o[key] === undefined || o[key] === null ? undefined : str(o, key, max);
}

function int(o: Obj, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new Invalid(`${key} out of range`);
  return v;
}

function optInt(o: Obj, key: string, min: number, max: number): number | undefined {
  return o[key] === undefined || o[key] === null ? undefined : int(o, key, min, max);
}

function oneOf<T extends string>(o: Obj, key: string, values: readonly T[]): T {
  const v = o[key];
  const found = values.find((x) => x === v);
  if (found === undefined) throw new Invalid(`${key} must be one of ${values.join(', ')}`);
  return found;
}

function bool(o: Obj, key: string): boolean {
  const v = o[key];
  if (typeof v !== 'boolean') throw new Invalid(`${key} must be a boolean`);
  return v;
}

function optBool(o: Obj, key: string): boolean | undefined {
  return o[key] === undefined || o[key] === null ? undefined : bool(o, key);
}

function optOneOf<T extends string>(o: Obj, key: string, values: readonly T[]): T | undefined {
  return o[key] === undefined || o[key] === null ? undefined : oneOf(o, key, values);
}

/** Native kinds and ACP agent ids share one shape (see AgentId); the manager checks the id is known. */
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function optAgent(o: Obj, key: string): AgentId | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !AGENT_ID.test(v)) throw new Invalid(`${key} must be an agent id`);
  return v;
}
const KINDS: readonly SessionKind[] = ['terminal', 'agent', 'browser', 'pane'];
/** Addresses the browser takes (checked again where they are used: http and https only). */
const URL_MAX = 8192;
const MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
const DECISIONS: readonly PermissionDecision[] = ['allow', 'allowAlways', 'deny'];

const ID_MAX = 128;
/**
 * A chat item's id: an agent's own tool call id is part of it, and some are long (a
 * model that puts a signature in it): a call to stop or answer one must still reach it.
 */
const ITEM_ID_MAX = 4096;
/** What a mod's web code sends its daemon code (`mods.call`), as JSON text. */
const RPC_ARGS_MAX = 1_000_000;
/** Mods one connection listens to (`mods.listen`): more than anyone installs. */
const MODS_LISTEN_MAX = 500;
const TEXT_MAX = 1_000_000;
const ATTACHMENT_MAX = 15_000_000; // base64 chars

function stringRecord(v: unknown, what: string): Record<string, string> {
  const o = obj(v, what);
  const out: Record<string, string> = {};
  const keys = Object.keys(o);
  if (keys.length > 100) throw new Invalid(`${what} has too many entries`);
  for (const k of keys) out[k] = str(o, k, 10_000);
  return out;
}

function attachments(v: unknown): Attachment[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 10) throw new Invalid('attachments must be an array of at most 10');
  let total = 0;
  return v.map((raw: unknown) => {
    const a = obj(raw, 'attachment');
    const data = str(a, 'data', ATTACHMENT_MAX);
    total += data.length;
    if (total > ATTACHMENT_MAX * 2) throw new Invalid('attachments too large');
    const name = optStr(a, 'name', 256);
    return { mediaType: str(a, 'mediaType', 128, 1), data, ...(name === undefined ? {} : { name }) };
  });
}

function historyQuery(v: unknown): HistoryQuery | undefined {
  if (v === undefined || v === null) return undefined;
  const q = obj(v, 'query');
  const out: HistoryQuery = {};
  const text = optStr(q, 'text', 500);
  if (text !== undefined && text.trim() !== '') out.text = text;
  const cwd = optStr(q, 'cwd', 4096);
  if (cwd !== undefined && cwd !== '') out.cwd = cwd;
  const limit = optInt(q, 'limit', 1, 200);
  if (limit !== undefined) out.limit = limit;
  const before = optInt(q, 'before', 0, Number.MAX_SAFE_INTEGER);
  if (before !== undefined) out.before = before;
  return out;
}

function createParams(v: unknown): CreateSessionParams {
  const p = obj(v, 'params');
  const out: CreateSessionParams = { kind: oneOf(p, 'kind', KINDS) };
  const agent = optAgent(p, 'agent');
  const forkOf = optStr(p, 'forkOf', ID_MAX);
  if (out.kind === 'agent' && agent === undefined && forkOf === undefined)
    throw new Invalid('agent is required for agent sessions');
  if (forkOf !== undefined) out.forkOf = forkOf;
  if (agent !== undefined) out.agent = agent;
  const cwd = optStr(p, 'cwd', 4096);
  if (cwd !== undefined) out.cwd = cwd;
  const title = optStr(p, 'title', 200);
  if (title !== undefined) out.title = title;
  const machine = optStr(p, 'machine', 32);
  if (machine !== undefined) out.machine = machine;
  if (p['worktree'] !== undefined) {
    const w = obj(p['worktree'], 'worktree');
    const name = optStr(w, 'name', 2000);
    out.worktree = name === undefined ? {} : { name };
  }
  const model = optStr(p, 'model', 200);
  if (model !== undefined) out.model = model;
  const effort = optStr(p, 'effort', 64);
  if (effort !== undefined) out.effort = effort;
  const contextSize = optInt(p, 'contextSize', 1, Number.MAX_SAFE_INTEGER);
  if (contextSize !== undefined) out.contextSize = contextSize;
  const fast = optBool(p, 'fast');
  if (fast !== undefined) out.fast = fast;
  const mode = optOneOf(p, 'permissionMode', MODES);
  if (mode !== undefined) out.permissionMode = mode;
  const resumeId = optStr(p, 'resumeId', 512);
  if (resumeId !== undefined) out.resumeId = resumeId;
  const cols = optInt(p, 'cols', 2, 1000);
  if (cols !== undefined) out.cols = cols;
  const rows = optInt(p, 'rows', 2, 500);
  if (rows !== undefined) out.rows = rows;
  const command = optStr(p, 'command', 8192);
  if (command !== undefined) out.command = command;
  const url = optStr(p, 'url', URL_MAX);
  if (url !== undefined) out.url = url;
  if (p['pane'] !== undefined && p['pane'] !== null) {
    const pane = obj(p['pane'], 'pane');
    out.pane = { mod: str(pane, 'mod', 64, 1), id: str(pane, 'id', 64, 1) };
  }
  return out;
}

function parseObject(o: Obj): ClientMessage {
  const t = o['t'];
  switch (t) {
    case 'hello': {
      const sessionUpdates = optBool(o, 'sessionUpdates');
      return {
        t,
        v: int(o, 'v', 0, 1_000_000),
        token: str(o, 'token', 512),
        ...(sessionUpdates === undefined ? {} : { sessionUpdates }),
      };
    }
    case 'ping':
      return { t };
    case 'session.create':
      return { t, id: str(o, 'id', ID_MAX, 1), params: createParams(o['params']) };
    case 'session.rename':
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        title: str(o, 'title', 200, 1),
      };
    case 'session.delete':
      return { t, id: str(o, 'id', ID_MAX, 1), sessionId: str(o, 'sessionId', ID_MAX, 1) };
    case 'cursor.connect':
    case 'cursor.disconnect':
      return { t, id: str(o, 'id', ID_MAX, 1) };
    case 'host.info': {
      const machine = optStr(o, 'machine', 32);
      return { t, id: str(o, 'id', ID_MAX, 1), ...(machine === undefined ? {} : { machine }) };
    }
    case 'settings.set': {
      const checkpoints = optBool(obj(o['settings'], 'settings'), 'checkpoints');
      return { t, id: str(o, 'id', ID_MAX, 1), settings: checkpoints === undefined ? {} : { checkpoints } };
    }
    case 'git.status':
    case 'git.push':
    case 'git.pr':
      return { t, id: str(o, 'id', ID_MAX, 1), sessionId: str(o, 'sessionId', ID_MAX, 1) };
    case 'git.commit': {
      const raw = o['paths'];
      let paths: string[] | undefined;
      if (raw !== undefined) {
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 1000) {
          throw new Invalid('paths must be a list of 1 to 1000 paths');
        }
        paths = raw.map((p) => {
          if (typeof p !== 'string' || p === '' || p.length > 4096)
            throw new Invalid('a path must be a string');
          return p;
        });
      }
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        message: str(o, 'message', 20_000, 1),
        ...(paths === undefined ? {} : { paths }),
      };
    }
    case 'git.watch':
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        mode: oneOf(o, 'mode', ['notify', 'agent', 'off'] as const),
      };
    case 'git.draft':
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        kind: oneOf(o, 'kind', ['commit', 'pr'] as const),
      };
    case 'git.createPr':
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        title: str(o, 'title', 300, 1),
        body: str(o, 'body', 60_000),
        ...(o['draft'] === true ? { draft: true } : {}),
      };
    case 'git.diff': {
      const scope = obj(o['scope'], 'scope');
      const kind = oneOf(scope, 'kind', ['worktree', 'turn'] as const);
      const path = optStr(o, 'path', 4096);
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        scope: kind === 'turn' ? { kind, checkpoint: str(scope, 'checkpoint', 64, 1) } : { kind },
        ...(path === undefined ? {} : { path }),
      };
    }
    case 'preview.list': {
      const sessionId = optStr(o, 'sessionId', ID_MAX);
      return { t, id: str(o, 'id', ID_MAX, 1), ...(sessionId === undefined ? {} : { sessionId }) };
    }
    case 'preview.open': {
      const path = optStr(o, 'path', 4096);
      if (path !== undefined && !path.startsWith('/')) throw new Invalid('path must start with /');
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        port: int(o, 'port', 1, 65535),
        ...(path === undefined ? {} : { path }),
      };
    }
    case 'fs.list': {
      const path = optStr(o, 'path', 4096);
      const machine = optStr(o, 'machine', 32);
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        ...(path === undefined ? {} : { path }),
        ...(machine === undefined ? {} : { machine }),
      };
    }
    case 'file.read':
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        path: str(o, 'path', 4096, 1),
      };
    case 'machines.link':
      return { t, id: str(o, 'id', ID_MAX, 1), url: str(o, 'url', 4096, 1) };
    case 'mods.list':
      return { t, id: str(o, 'id', ID_MAX, 1) };
    case 'mods.enable':
      return { t, id: str(o, 'id', ID_MAX, 1), mod: str(o, 'mod', 64, 1), enabled: bool(o, 'enabled') };
    case 'mods.call': {
      const args = o['args'];
      // JSON in, JSON out; and not more of it than a message box takes.
      if (args !== undefined && JSON.stringify(args).length > RPC_ARGS_MAX)
        throw new Invalid('args too large');
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        mod: str(o, 'mod', 64, 1),
        name: str(o, 'name', 64, 1),
        ...(args === undefined ? {} : { args }),
      };
    }
    case 'mods.fault':
      return {
        t,
        mod: str(o, 'mod', 64, 1),
        what: str(o, 'what', 200, 1),
        error: str(o, 'error', 2000),
      };
    case 'mods.listen': {
      const mods = o['mods'];
      if (!Array.isArray(mods) || mods.length > MODS_LISTEN_MAX)
        throw new Invalid('mods must be a short list');
      const ids: string[] = [];
      for (const m of mods as unknown[]) {
        if (typeof m !== 'string' || m.length < 1 || m.length > 64) throw new Invalid('mods must be mod ids');
        ids.push(m);
      }
      return { t, mods: ids };
    }
    case 'machines.unlink':
      return { t, id: str(o, 'id', ID_MAX, 1), machine: str(o, 'machine', 32, 1) };
    case 'history.list': {
      const agent = optAgent(o, 'agent');
      const query = historyQuery(o['query']);
      const machine = optStr(o, 'machine', 32);
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        ...(agent === undefined ? {} : { agent }),
        ...(query === undefined ? {} : { query }),
        ...(machine === undefined ? {} : { machine }),
      };
    }
    case 'session.archive': {
      const archived = o['archived'];
      if (typeof archived !== 'boolean') throw new Invalid('archived must be a boolean');
      return { t, id: str(o, 'id', ID_MAX, 1), sessionId: str(o, 'sessionId', ID_MAX, 1), archived };
    }
    case 'session.commands':
      return { t, id: str(o, 'id', ID_MAX, 1), sessionId: str(o, 'sessionId', ID_MAX, 1) };
    case 'browser.go': {
      const title = optStr(o, 'title', 1000);
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        url: str(o, 'url', URL_MAX, 1),
        ...(title === undefined ? {} : { title }),
      };
    }
    case 'browser.check':
      return { t, id: str(o, 'id', ID_MAX, 1), url: str(o, 'url', URL_MAX, 1) };
    case 'sub': {
      const afterSeq = optInt(o, 'afterSeq', 0, Number.MAX_SAFE_INTEGER);
      return {
        t,
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        ...(afterSeq === undefined ? {} : { afterSeq }),
      };
    }
    case 'unsub':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1) };
    case 'chat.send': {
      const att = attachments(o['attachments']);
      const key = optStr(o, 'key', ID_MAX);
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        text: str(o, 'text', TEXT_MAX),
        ...(att === undefined ? {} : { attachments: att }),
        ...(key === undefined ? {} : { key }),
      };
    }
    case 'chat.unqueue':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1), itemId: str(o, 'itemId', ID_MAX, 1) };
    case 'chat.stopTask':
      return {
        t,
        id: str(o, 'id', ID_MAX, 1),
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        itemId: str(o, 'itemId', ITEM_ID_MAX, 1),
      };
    case 'chat.interrupt':
    case 'chat.sendQueued':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1) };
    case 'chat.permission': {
      const message = optStr(o, 'message', 10_000);
      return {
        t,
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        itemId: str(o, 'itemId', ITEM_ID_MAX, 1),
        decision: oneOf(o, 'decision', DECISIONS),
        ...(message === undefined ? {} : { message }),
      };
    }
    case 'chat.answer':
      return {
        t,
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        itemId: str(o, 'itemId', ITEM_ID_MAX, 1),
        answers: stringRecord(o['answers'], 'answers'),
      };
    case 'chat.setMode':
      return {
        t,
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        permissionMode: oneOf(o, 'permissionMode', MODES),
      };
    case 'chat.setModel':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1), model: str(o, 'model', 200, 1) };
    case 'chat.setEffort':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1), effort: str(o, 'effort', 64, 1) };
    case 'chat.setContextSize':
      return {
        t,
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        contextSize: int(o, 'contextSize', 1, Number.MAX_SAFE_INTEGER),
      };
    case 'chat.setFast':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1), fast: bool(o, 'fast') };
    case 'term.clear':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1) };
    case 'term.input':
      return { t, sessionId: str(o, 'sessionId', ID_MAX, 1), data: str(o, 'data', 1_000_000) };
    case 'term.resize':
      return {
        t,
        sessionId: str(o, 'sessionId', ID_MAX, 1),
        cols: int(o, 'cols', 2, 1000),
        rows: int(o, 'rows', 2, 500),
      };
    case 'push.subscribe':
      return { t, id: str(o, 'id', ID_MAX, 1), subscription: o['subscription'] };
    case 'push.unsubscribe':
      return { t, id: str(o, 'id', ID_MAX, 1), endpoint: str(o, 'endpoint', 2048, 1) };
    default:
      throw new Invalid(`unknown message type`);
  }
}

export type ParseResult = { ok: true; msg: ClientMessage } | { ok: false; error: string; id?: string };

/** Parse one text frame. Never throws. */
export function parseClientFrame(text: string): ParseResult {
  const o = parseJson(text);
  if (o === undefined) return { ok: false, error: 'invalid JSON' };
  if (!isRecord(o)) return { ok: false, error: 'frame must be an object' };
  try {
    return { ok: true, msg: parseObject(o) };
  } catch (err) {
    const id = typeof o['id'] === 'string' && o['id'].length <= ID_MAX ? o['id'] : undefined;
    const error = err instanceof Invalid ? err.message : 'invalid message';
    return { ok: false, error, ...(id === undefined ? {} : { id }) };
  }
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function parsePushSubscription(v: unknown): PushSubscriptionInput | undefined {
  try {
    const o = obj(v, 'subscription');
    const endpoint = str(o, 'endpoint', 2048, 8);
    if (!endpoint.startsWith('https://')) return undefined;
    const keys = obj(o['keys'], 'keys');
    return { endpoint, keys: { p256dh: str(keys, 'p256dh', 256, 16), auth: str(keys, 'auth', 128, 8) } };
  } catch {
    return undefined;
  }
}
