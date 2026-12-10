import type { SessionInfo } from '@wandr/protocol';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AdapterRegistry } from './agents/types.ts';
import { DeviceStore, publicDevice } from './auth/devices.ts';
import { PairingCodes } from './auth/pairing.ts';
import { DEFAULT_PORT, envFlag, stateDir, statePaths } from './config.ts';
import { PrWatcher } from './git/pr-watch.ts';
import { HostInfoProvider } from './host-info.ts';
import { Delegation } from './machines/delegate.ts';
import { Hub } from './machines/hub.ts';
import { startServer } from './http/server.ts';
import { WebAssets } from './http/web-assets.ts';
import { log } from './log.ts';
import {
  connectionInfo,
  keepPublicUrl,
  resolvePublicUrl,
  type ResolveOptions,
  type UrlSource,
} from './net/url.ts';
import { PreviewAuth } from './preview/auth.ts';
import { PreviewOrigin } from './preview/origin.ts';
import { PortScanner } from './preview/ports.ts';
import { PreviewProxy } from './preview/proxy.ts';
import { startPreviewServer, type PreviewWsData } from './preview/server.ts';
import { PushService } from './push.ts';
import { ChatSession } from './sessions/chat.ts';
import { SessionManager } from './sessions/manager.ts';
import { ScreenWorker } from './sessions/screen.ts';
import { randomId, readJson, writeFileAtomic } from './util/files.ts';
import { isRecord } from './util/guards.ts';
import { ACP_PRESETS, RESERVED_AGENT_IDS } from './agents/acp/config.ts';
import { CURSOR_APP, CursorBridge } from './agents/cursor-app/index.ts';
import { ModHost } from './mods/host.ts';
import { refreshCursor } from './cursor/hooks.ts';
import {
  ConnectionRegistry,
  modEventsTopic,
  SESSION_UPDATES_TOPIC,
  SESSIONS_TOPIC,
  type ClientContext,
  type WsData,
} from './ws-client.ts';

export interface DaemonOptions {
  adapters: AdapterRegistry;
  port?: number;
  /**
   * Bind address. Default 127.0.0.1: phones reach the daemon through an https
   * proxy (tailscale serve, cloudflared, your own). The CLI only allows a
   * non-loopback address together with `insecure`.
   */
  hostname?: string;
  /** Public URL override: https, or loopback http (reverse proxy, ...). */
  publicUrl?: string;
  /** Start a Cloudflare quick tunnel and use its URL. */
  tunnel?: boolean;
  /** Serve plain http to the network (binds 0.0.0.0 unless `hostname`). */
  insecure?: boolean;
  /** With no --url/--tunnel/--insecure, try tailscale serve then cloudflared. Default true. */
  autoTunnel?: boolean;
  /** State directory; defaults to WANDR_HOME or ~/.wandr. */
  home?: string;
}

export interface PairCode {
  code: string;
  expiresAt: number;
  pairUrl: string;
}

export interface Daemon {
  /** `url`, `urlSource`, `phoneReachable` and `pair` follow the https proxy as it comes and goes. */
  url: string;
  urlSource: UrlSource;
  /** False when only this computer can open `url` (no secure phone-reachable URL found). */
  phoneReachable: boolean;
  insecure: boolean;
  port: number;
  hostname: string;
  home: string;
  pair: PairCode;
  /** Set it to hear about a new `url` (the fields above are already updated). */
  onUrlChange?: () => void;
  /** Mint a fresh pairing code (the previous ones stay valid until they expire). */
  newPairCode(): PairCode;
  stop(): Promise<void>;
}

export interface ControlFile {
  pid: number;
  port: number;
  token: string;
}

async function loadWebAssets(): Promise<WebAssets> {
  const here = import.meta.dir;
  const candidates = [
    process.env['WANDR_WEB_DIR'],
    // Compiled executable: embedded next to the entrypoint (/$bunfs/root/web).
    Bun.isStandaloneExecutable ? join(dirname(Bun.main), 'web') : undefined,
    join(here, '..', '..', 'web', 'dist'), // monorepo dev: packages/web/dist
  ].filter((p): p is string => p !== undefined && p !== '');
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return WebAssets.fromDisk(dir);
  }
  log.warn('web app not found (build packages/web); serving a placeholder page');
  log.debug(`looked in ${candidates.join(', ')}`);
  return WebAssets.empty();
}

/**
 * This daemon's instance id, made once and kept in the state folder: a
 * computer linking another asks for it (/api/health) to know where a link leads.
 */
async function instanceId(path: string): Promise<string> {
  const v = await readJson(path);
  if (isRecord(v) && typeof v['id'] === 'string' && v['id'] !== '') return v['id'];
  const id = randomId(12);
  await writeFileAtomic(path, JSON.stringify({ id }));
  return id;
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const home = opts.home ?? stateDir();
  const paths = statePaths(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  // mkdir leaves the mode of a directory that is already there. The Mac app's log of
  // this process's output (it has pairing links) is made before the daemon runs.
  await chmod(home, 0o700).catch((err: unknown) => log.warn(`could not make ${home} private`, err));
  await chmod(join(home, 'daemon.log'), 0o600).catch(() => undefined);
  const controlToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  // Claim the state dir before reading devices.json: from here on an offline
  // `wandr revoke` sees a live daemon and refuses to edit the file under it.
  const starting: ControlFile = { pid: process.pid, port: 0, token: controlToken };
  await writeFileAtomic(paths.control, JSON.stringify(starting));

  const [devices, assets, instance] = await Promise.all([
    DeviceStore.load(paths.devices),
    loadWebAssets(),
    instanceId(join(paths.root, 'instance.json')),
  ]);
  const push = await PushService.create(paths.vapid, devices);
  const serverRef: { current?: Bun.Server<WsData> } = {};
  // Cursor's desktop app, followed through its hooks: an adapter like the others,
  // fed by /_control/cursor/<event> instead of a process.
  const cursor = new CursorBridge({ hasDevices: () => devices.all().length > 0 });
  const adapters = { ...opts.adapters, [CURSOR_APP]: cursor.adapter() };
  // Linked computers (machines/hub.ts): their chats are listed with this one's.
  const hubRef: { current?: Hub } = {};
  const allSessions = (local: SessionInfo[]): SessionInfo[] =>
    hubRef.current === undefined
      ? local
      : [...local, ...hubRef.current.sessions()].toSorted((a, b) => b.updatedAt - a.updatedAt);
  // Each session as last published: clients that take `sessions.update` get only what differs.
  const published = new Map<string, string>();
  const publishSessions = (local: SessionInfo[]): void => {
    const server = serverRef.current;
    if (server === undefined) return;
    const list = allSessions(local);
    // Older clients (and linked computers) get the whole list every time.
    if (server.subscriberCount(SESSIONS_TOPIC) > 0)
      server.publish(SESSIONS_TOPIC, JSON.stringify({ t: 'sessions', sessions: list }));
    const upsert: string[] = [];
    const seen = new Set<string>();
    for (const s of list) {
      seen.add(s.id);
      const json = JSON.stringify(s);
      if (published.get(s.id) === json) continue;
      published.set(s.id, json);
      upsert.push(json);
    }
    const remove = [...published.keys()].filter((id) => !seen.has(id));
    for (const id of remove) published.delete(id);
    if (upsert.length === 0 && remove.length === 0) return;
    server.publish(
      SESSION_UPDATES_TOPIC,
      `{"t":"sessions.update"${upsert.length > 0 ? `,"upsert":[${upsert.join(',')}]` : ''}${
        remove.length > 0 ? `,"remove":${JSON.stringify(remove)}` : ''
      }}`,
    );
  };
  const manager = await SessionManager.load(paths, adapters, {
    sessions: publishSessions,
    attention(session, reason) {
      push?.notify(session, reason);
    },
  });
  await manager.ensureDirs();
  const hub = await Hub.load(
    join(paths.root, 'links.json'),
    {
      changed: () => publishSessions(manager.list()),
      attention: (session, reason) => push?.notify(session, reason),
    },
    instance,
  );
  hubRef.current = hub;

  cursor.attachManager(manager);
  // Chats' open pull requests, read every couple of minutes (git/pr-watch.ts).
  const prWatcher = new PrWatcher(() =>
    manager.list().flatMap((info) => {
      const s = manager.get(info.id);
      return s instanceof ChatSession ? [s] : [];
    }),
  );
  prWatcher.start();
  // A Cursor connected by an older wandr: its hook script and timeout follow this version.
  void refreshCursor().catch((err: unknown) => log.warn('could not update the Cursor hooks', err));
  // Mods (mods/host.ts) add their harnesses to `adapters`, before anything lists the agents.
  const hostRef: { current?: HostInfoProvider } = {};
  const mods = new ModHost({
    home,
    adapters,
    // wandr's own agents' ids (agents.json's may be taken by nothing else either: they are in `adapters`).
    reserved: new Set([
      ...Object.values(adapters).flatMap((a) => (a.source === 'config' ? [] : [a.kind])),
      ...RESERVED_AGENT_IDS,
      ...ACP_PRESETS.flatMap((p) => (p.formerIds ?? []).concat(p.id)),
    ]),
    async changed() {
      // Looking for the agents again starts first (a harness came or went): clients that
      // ask for them on hearing of it (`host.info`) get the new list.
      const detecting = hostRef.current?.redetect();
      const frame = JSON.stringify({ t: 'mods', mods: mods.list() });
      serverRef.current?.publish(SESSIONS_TOPIC, frame);
      serverRef.current?.publish(SESSION_UPDATES_TOPIC, frame);
      await detecting;
    },
    stopAgents: (agents) => manager.stopAgents(agents),
    event: (mod, frame) => serverRef.current?.publish(modEventsTopic(mod), frame),
  });
  await mods.reload();
  manager.mods = mods;
  const host = new HostInfoProvider(adapters);
  hostRef.current = host;
  host.mods = mods;
  manager.catalogCommands = (agent) => host.commandsFor(agent);
  const pairing = new PairingCodes();
  const registry = new ConnectionRegistry();
  const insecure = opts.insecure === true;
  const hostname = opts.hostname ?? (insecure ? '0.0.0.0' : '127.0.0.1');
  let publicUrl = '';
  // Previews of dev servers (preview/), on a listener and an origin of their own: never
  // of the daemon's own ports.
  const previewRef: { server?: Bun.Server<PreviewWsData>; origin?: PreviewOrigin } = {};
  const selfPorts = (): number[] =>
    [serverRef.current?.port, previewRef.server?.port].filter((p): p is number => p !== undefined);
  // The pages that may frame a preview: wandr's own, wherever they are opened from.
  const appOrigins = (): string => {
    const port = serverRef.current?.port ?? 0;
    const origins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
    if (publicUrl !== '') origins.add(new URL(publicUrl).origin);
    for (const o of (process.env['WANDR_ALLOWED_ORIGINS'] ?? '').split(','))
      if (o.trim() !== '') origins.add(o.trim());
    return [...origins].join(' ');
  };
  const previewAuth = new PreviewAuth((id) => devices.get(id) !== undefined);
  const scanner = new PortScanner(selfPorts);
  const previewProxy = new PreviewProxy(
    previewAuth,
    scanner,
    selfPorts,
    () => previewRef.origin?.info.origin,
    appOrigins,
  );
  const client: ClientContext = {
    devices,
    manager,
    host,
    push,
    registry,
    previews: {
      scanner,
      auth: previewAuth,
      info: () => previewRef.origin?.info ?? { unavailable: 'Previews are starting.' },
    },
    hub,
    delegation: new Delegation(manager, hub, host.short.name),
    sessions: () => allSessions(manager.list()),
    mods,
  };
  // wandr's tools for the agents it starts (machines/mcp.ts): `wandr mcp`, this same executable.
  if (!envFlag('WANDR_NO_AGENT_TOOLS')) {
    const self = Bun.isStandaloneExecutable
      ? { command: process.execPath, args: ['mcp'] }
      : { command: process.execPath, args: [join(import.meta.dir, 'cli.ts'), 'mcp'] };
    manager.agentTools = (chatId) => [
      { name: 'wandr', ...self, env: { WANDR_HOME: paths.root, WANDR_CHAT: chatId } },
      ...mods.tools(),
    ];
  } else manager.agentTools = () => mods.tools();

  // The link carries the long form of the code (never rate limited); the banner shows the typed form.
  const pairUrlFor = (link: string): string => `${publicUrl}/#/pair?c=${encodeURIComponent(link)}`;
  // Test hook: a shorter pairing code lifetime (the e2e suite checks expiry).
  const pairTtl = Number(process.env['WANDR_PAIR_TTL_MS']);
  const newPairCode = (): PairCode => {
    const { code, link, expiresAt } = pairing.create('pair', pairTtl > 0 ? pairTtl : undefined);
    return { code, expiresAt, pairUrl: pairUrlFor(link) };
  };

  const server = startServer({
    hostname,
    port: opts.port ?? DEFAULT_PORT,
    assets,
    devices,
    pairing,
    host,
    client,
    insecure,
    instance,
    publicUrl: () => (publicUrl === '' ? undefined : publicUrl),
    control: {
      token: controlToken,
      newPairCode,
      status: () => ({ url: publicUrl, port: serverRef.current?.port ?? 0, pid: process.pid }),
      revoke(id) {
        // The device and every device paired through it (DeviceStore.revoke).
        const removed = devices.revoke(id);
        const [target, ...also] = removed;
        if (target === undefined) return undefined;
        for (const d of removed) {
          registry.closeDevice(d.id);
          previewProxy.closeDevice(d.id);
        }
        pairing.forgetDevices(new Set(removed.map((d) => d.id)));
        for (const d of removed) log.info(`revoked device "${d.name}" (${d.id})`);
        return { revoked: publicDevice(target), also: also.map(publicDevice) };
      },
      dropped(ids) {
        for (const id of ids) {
          registry.closeDevice(id);
          previewProxy.closeDevice(id);
        }
      },
      cursorHook: (event, input, signal) => cursor.handle(event, input, { signal }),
    },
  });
  serverRef.current = server;
  const port = server.port ?? opts.port ?? DEFAULT_PORT;
  log.debug(`listening on ${hostname}:${port} after ${performance.now().toFixed(1)} ms`);

  const previewServer = startPreviewServer({
    hostname,
    port: port + 1,
    proxy: previewProxy,
    insecure,
    origin: () => previewRef.origin?.info.origin,
  });
  previewRef.server = previewServer;
  const previewOrigin = new PreviewOrigin(previewServer.port ?? 0, (info) => host.setPreview(info));
  previewRef.origin = previewOrigin;
  log.debug(`previews listen on ${hostname}:${previewServer.port ?? 0}`);

  // Off the startup path: start the screen worker (it loads the terminal emulator).
  ScreenWorker.shared();

  const resolveOpts: ResolveOptions = {
    ...(opts.publicUrl === undefined ? {} : { explicit: opts.publicUrl }),
    tunnel: opts.tunnel === true,
    insecure,
    auto: opts.autoTunnel !== false,
    bindHost: hostname,
    port,
  };
  const resolved = await resolvePublicUrl(resolveOpts);
  publicUrl = resolved.url;
  host.setConnection(connectionInfo(resolved));
  previewOrigin.follow(resolved);
  manager.historyIndex.warm();

  const fixed = process.env['WANDR_PAIR_CODE'];
  let fixedCode: string | undefined;
  if (fixed !== undefined && fixed !== '') {
    fixedCode = pairing.addFixed(fixed);
    log.warn('WANDR_PAIR_CODE is set: that pairing code never expires and can be reused (testing only)');
  }
  /** The code the terminal shows, for the URL as it is now. */
  const shownPair = (): PairCode =>
    fixedCode === undefined
      ? newPairCode()
      : { code: fixedCode, expiresAt: Number.POSITIVE_INFINITY, pairUrl: pairUrlFor(fixedCode) };

  const control: ControlFile = { pid: process.pid, port, token: controlToken };
  await writeFileAtomic(paths.control, JSON.stringify(control));

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      log.info('shutting down…');
      registry.closeAll();
      await server.stop(true);
      previewOrigin.stop();
      await previewServer.stop(true);
      proxy.stop();
      assets.close();
      prWatcher.stop();
      hub.close();
      await manager.shutdown();
      await mods.stop();
      ScreenWorker.shared().terminate();
      await devices.flush();
      await rm(paths.control, { force: true });
    })();
    return stopping;
  };

  const daemon: Daemon = {
    url: publicUrl,
    urlSource: resolved.source,
    phoneReachable: resolved.phoneReachable,
    insecure,
    port,
    hostname,
    home,
    pair: shownPair(),
    newPairCode,
    stop,
  };
  // Everything that names the public URL reads `publicUrl` when asked (pairing links,
  // /_control/status, the allowed Host and Origin); connected clients ask with `host.info`.
  const proxy = keepPublicUrl(resolveOpts, resolved, (next) => {
    publicUrl = next.url;
    host.setConnection(connectionInfo(next));
    previewOrigin.follow(next);
    daemon.url = next.url;
    daemon.urlSource = next.source;
    daemon.phoneReachable = next.phoneReachable;
    daemon.pair = shownPair();
    daemon.onUrlChange?.();
  });
  return daemon;
}
