import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import '../styles/settings.css';
import { setCursorConnected } from '../lib/actions';
import { client } from '../lib/client';
import { CURSOR_APP } from '../lib/agents';
import { exitDemo, unpairDevice } from '../lib/boot';
import { connectionOf } from '../lib/connection';
import { harnessList, refreshHost } from '../lib/harness';
import { pushSupport, disablePush, enablePush } from '../lib/push';
import {
  appNotifications,
  appUpdate,
  canPairPhone,
  checkForUpdates,
  hasAppNotifications,
  inMacApp,
  installUpdate,
  openAtLogin,
  pairPhone,
  pairedDevices,
  revokeDevice,
  setAppNotifications,
  setOpenAtLogin,
  setUpdateChannel,
  type AppNotifications,
  type AppUpdate,
  type PairedDevice,
} from '../lib/shell';
import { conn, host, isDemo } from '../lib/state';
import { creds, settings, updateSettings, type ThemePref } from '../lib/storage';
import { haptic, isStandalone } from '../lib/util';
import { APP_VERSION, SOURCE_URL } from '../lib/version';
import { density, desktop, setDensity } from '../ui/drawer';
import { GlassButton } from '../ui/glass';
import { Glyph, agentGlyph } from '../ui/glyph';
import { Icon, Spinner } from '../ui/icons';
import { alertDialog, toast } from '../ui/overlay';
import { CheckpointsSection } from './settings-checkpoints';
import { ModsSection } from './settings-mods';
import { ModSlot } from '../ui/mod-ui';

const PLATFORM: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };

function NotificationsRow(): JSX.Element {
  const [busy, setBusy] = useState(false);
  const support = pushSupport();
  const on = settings.value.notifications && support === 'ok';
  const note = isDemo.value
    ? 'Not available in the demo.'
    : support === 'needs-install'
      ? 'On iPhone, notifications work in the Home Screen app. Add wandr to your Home Screen, open it from there, then turn this on.'
      : support === 'needs-https'
        ? 'Notifications need an https address for this computer (for example Tailscale). This connection is plain http.'
        : support === 'unsupported'
          ? 'This browser does not support web notifications.'
          : support === 'denied'
            ? 'Notifications are blocked for this app. Allow them in Settings > Notifications.'
            : support === 'no-key'
              ? 'This host does not offer notifications yet. Update wandr on your computer.'
              : 'Get a notification when an agent finishes or needs your approval.';
  return (
    <>
      <div class="list">
        <label class="cell">
          <span class="cell-icon">
            <Icon name="bell" size={18} stroke={2.1} />
          </span>
          <span class="cell-main cell-title">Notifications</span>
          {busy && <Spinner size={16} />}
          <input
            type="checkbox"
            class="switch"
            checked={on}
            disabled={support !== 'ok' || busy}
            data-testid="settings-notifications"
            onChange={(e) => {
              const want = e.currentTarget.checked;
              setBusy(true);
              (want ? enablePush() : disablePush())
                .then(() => toast(want ? 'Notifications on' : 'Notifications off', 'bell'))
                .catch((err: unknown) => {
                  toast(err instanceof Error ? err.message : 'Could not change notifications', 'warn');
                })
                .finally(() => setBusy(false));
            }}
          />
        </label>
      </div>
      <p class="footnote" data-testid="notifications-note">
        {note}
      </p>
    </>
  );
}

/**
 * The Mac app's notifications: its own (a web view has no Web Push), shown by macOS, and
 * none for a chat that is on screen.
 */
function AppNotificationsRow(): JSX.Element {
  const [state, setState] = useState<AppNotifications | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void appNotifications().then(
      (s) => s && setState(s),
      () => undefined,
    );
  }, []);
  const note = state?.denied
    ? 'Notifications are off for wandr in System Settings > Notifications. Allow them there.'
    : 'Get a notification when an agent finishes or needs your approval, unless its chat is on screen.';
  const change = async (want: boolean): Promise<void> => {
    if (state) setState({ ...state, on: want });
    setBusy(true);
    try {
      const s = await setAppNotifications(want);
      if (s) setState(s);
      if (want && s?.denied) toast('Allow wandr in System Settings > Notifications', 'warn');
      else toast(want ? 'Notifications on' : 'Notifications off', 'bell');
    } catch (err) {
      setState((s) => s && { ...s, on: !want });
      toast(err instanceof Error ? err.message : 'Could not change notifications', 'warn');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div class="list">
        <label class="cell">
          <span class="cell-icon">
            <Icon name="bell" size={18} stroke={2.1} />
          </span>
          <span class="cell-main cell-title">Notifications</span>
          {busy && <Spinner size={16} />}
          <input
            type="checkbox"
            class="switch"
            checked={state?.on === true}
            disabled={state === null || busy}
            data-testid="settings-notifications"
            onChange={(e) => void change(e.currentTarget.checked)}
          />
        </label>
      </div>
      <p class="footnote" data-testid="notifications-note">
        {note}
      </p>
    </>
  );
}

/** The Mac app: opened when the user logs in, so wandr is back after the Mac restarts. */
function OpenAtLoginRow(): JSX.Element | null {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void openAtLogin().then(
      (v) => v !== undefined && setOn(v),
      () => undefined,
    );
  }, []);
  // An app that does not say (an older one): no switch.
  if (on === null) return null;
  const change = async (want: boolean): Promise<void> => {
    haptic('light');
    setOn(want);
    setBusy(true);
    try {
      const v = await setOpenAtLogin(want);
      if (v !== undefined) setOn(v);
      // macOS can hold it for the user's approval in Login Items.
      if (v === !want) toast('macOS did not change it. See Login Items in System Settings.', 'warn');
    } catch (err) {
      setOn(!want);
      toast(err instanceof Error ? err.message : 'Could not change it', 'warn');
    } finally {
      setBusy(false);
    }
  };
  return (
    <label class="cell">
      <span class="cell-main">
        <span class="cell-title">Open at login</span>
        <span class="cell-sub">Also in System Settings › General › Login Items</span>
      </span>
      {busy && <Spinner size={16} />}
      <input
        type="checkbox"
        class="switch"
        checked={on}
        disabled={busy}
        data-testid="settings-open-at-login"
        onChange={(e) => void change(e.currentTarget.checked)}
      />
    </label>
  );
}

/**
 * Cursor's desktop app: follow its chats here (wandr's hook in Cursor's
 * hooks.json) or stop. Shown when Cursor is on this computer.
 */
function CursorSection({ connected }: { connected: boolean }): JSX.Element {
  const [busy, setBusy] = useState(false);
  // What the switch shows while the host works on it; back to the host's answer after.
  const [want, setWant] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <section class="section" data-testid="settings-cursor">
      <h2 class="section-head">Cursor</h2>
      <div class="list">
        <label class="cell">
          <Glyph kind={CURSOR_APP} size={30} />
          <span class="cell-main cell-title">Follow Cursor chats</span>
          {busy && <Spinner size={16} />}
          <input
            type="checkbox"
            class="switch"
            checked={want ?? connected}
            disabled={busy}
            data-testid="cursor-toggle"
            onChange={(e) => {
              const on = e.currentTarget.checked;
              haptic('light');
              setBusy(true);
              setWant(on);
              setError(null);
              setCursorConnected(on)
                .catch((err: unknown) => {
                  setError(
                    err instanceof Error
                      ? err.message
                      : on
                        ? 'Could not connect Cursor'
                        : 'Could not disconnect Cursor',
                  );
                })
                .finally(() => {
                  setBusy(false);
                  setWant(null);
                });
            }}
          />
        </label>
      </div>
      {error && (
        <p class="footnote error" role="alert" data-testid="cursor-error">
          {error}
        </p>
      )}
      <p class="footnote">
        Your Cursor app chats show up here as you work: what you asked, its thinking, commands, edits and
        answers. When Cursor finishes a turn, reply here and it continues that chat. wandr adds a hook to
        Cursor (<code class="cmd">~/.cursor/hooks.json</code>) and keeps your other hooks.
      </p>
    </section>
  );
}

/** "3 minutes ago": when a device was last seen. */
function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (s < 60) return 'just now';
  if (s < 3600) return fmt.format(-Math.round(s / 60), 'minute');
  if (s < 86_400) return fmt.format(-Math.round(s / 3600), 'hour');
  return fmt.format(-Math.round(s / 86_400), 'day');
}

/** The Mac app: the devices paired with wandr on this Mac, each one revocable. */
function DevicesSection(): JSX.Element | null {
  const [devices, setDevices] = useState<PairedDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async (): Promise<void> => {
    try {
      const list = await pairedDevices();
      if (list) setDevices(list);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    void load();
  }, []);
  if (devices === null && error === null) return null;
  const revoke = (d: PairedDevice): void => {
    void alertDialog({
      title: `Revoke ${d.name}?`,
      message: 'It is signed out right away, along with any device paired through it.',
      confirm: 'Revoke',
      destructive: true,
      testid: 'revoke-dialog',
    }).then(async (ok) => {
      if (!ok) return ok;
      try {
        await revokeDevice(d.id);
        toast(`${d.name} is signed out`, 'check');
      } catch (e) {
        toast(e instanceof Error ? e.message : 'Could not revoke it', 'warn');
      }
      await load();
      return ok;
    });
  };
  return (
    <section class="section" data-testid="paired-devices">
      <h2 class="section-head">Paired devices</h2>
      <div class="list">
        {(devices ?? []).map((d) => (
          <div class="cell static" key={d.id} data-testid="device-row">
            <span class="cell-icon">
              <Icon name={d.current ? 'laptop' : 'device'} size={17} stroke={2} />
            </span>
            <span class="cell-main">
              <span class="cell-title">
                {d.name}
                {d.current ? ' (this app)' : ''}
              </span>
              <span class="cell-sub">Last seen {ago(d.lastSeenAt)}</span>
            </span>
            {!d.current && (
              <button
                type="button"
                class="cell-action destructive"
                onClick={() => revoke(d)}
                data-testid="device-revoke"
              >
                Revoke
              </button>
            )}
          </div>
        ))}
      </div>
      {error && (
        <p class="footnote error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** Links another computer from the pairing link it shows. */
async function linkMachine(): Promise<void> {
  const url = await alertDialog({
    title: 'Link a computer',
    // Plain text: the dialog does not render Markdown.
    message: 'Paste the pairing link from the other computer (run wandr pair there).',
    confirm: 'Link',
    input: { value: '', placeholder: 'https://…/#/pair?c=…' },
    testid: 'link-dialog',
  });
  if (url === null || url.trim() === '') return;
  try {
    const m = await client.rpc({ t: 'machines.link', url: url.trim() });
    toast(`Linked ${m.name}`, 'check');
    await refreshUntilOnline(m.id);
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not link it', 'warn');
  }
}

/**
 * A computer just linked connects a moment after the link answers: look again
 * until it has (a few seconds at most), so its row does not stay "Not connected".
 */
async function refreshUntilOnline(id: string, tries = 10): Promise<void> {
  await refreshHost();
  if (tries <= 0 || host.peek()?.machines?.find((m) => m.id === id)?.online !== false) return;
  await new Promise((resolve) => setTimeout(resolve, 500));
  await refreshUntilOnline(id, tries - 1);
}

/** Forgets a linked computer, after asking. */
async function unlinkMachine(id: string, name: string): Promise<void> {
  const ok = await alertDialog({
    title: `Unlink ${name}?`,
    message: 'Its chats leave this list (they keep running there), and this computer is signed out of it.',
    confirm: 'Unlink',
    destructive: true,
    testid: 'unlink-dialog',
  });
  if (!ok) return;
  try {
    const r = await client.rpc({ t: 'machines.unlink', machine: id });
    await refreshHost();
    // It was offline: forgotten here, but still signed in there until revoked there.
    if (r.warning !== undefined)
      await alertDialog({ title: `Still signed in on ${name}`, message: r.warning, confirm: 'OK' });
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not unlink it', 'warn');
  }
}

/**
 * Other computers linked to this one (HostInfo.machines): their chats are
 * listed here and new chats can start there. Linked with the other computer's
 * pairing link (`wandr pair` there).
 */
function MachinesSection(): JSX.Element | null {
  const machines = host.value?.machines;
  if (machines === undefined) return null;
  return (
    <section class="section" data-testid="settings-machines">
      <h2 class="section-head">Linked computers</h2>
      <div class="list">
        {machines.map((m) => (
          <div class="cell static" key={m.id} data-testid="machine-row" data-machine={m.id}>
            <span class="cell-icon">
              <Icon name="laptop" size={17} stroke={2} />
            </span>
            <span class="cell-main">
              <span class="cell-title">{m.name}</span>
              <span class="cell-sub" data-testid="machine-status">
                {m.online ? 'Connected' : `Not connected${m.error ? `: ${m.error}` : ''}`}
              </span>
            </span>
            <button
              type="button"
              class="cell-action destructive"
              onClick={() => void unlinkMachine(m.id, m.name)}
              data-testid="machine-unlink"
            >
              Unlink
            </button>
          </div>
        ))}
        <button type="button" class="cell" onClick={() => void linkMachine()} data-testid="machine-link">
          <span class="cell-icon">
            <Icon name="plus" size={17} stroke={2} />
          </span>
          <span class="cell-main cell-title">Link a computer</span>
        </button>
      </div>
    </section>
  );
}

/** The Mac app: its version and updates. */
function UpdatesSection(): JSX.Element | null {
  const [u, setU] = useState<AppUpdate | null>(null);
  useEffect(() => {
    void appUpdate().then(
      (x) => x && setU(x),
      () => undefined,
    );
  }, []);
  if (!u) return null;
  const busy = u.state === 'checking' || u.state === 'installing';
  const status =
    u.state === 'checking'
      ? 'Checking…'
      : u.state === 'upToDate'
        ? 'Up to date'
        : u.state === 'available'
          ? `${u.version ?? 'A new version'} is available`
          : u.state === 'installing'
            ? `Downloading ${u.version ?? ''}…`
            : u.state === 'failed'
              ? (u.message ?? 'Could not check')
              : 'Not checked yet';
  const act = async (): Promise<void> => {
    setU({ ...u, state: u.state === 'available' ? 'installing' : 'checking' });
    try {
      const next = u.state === 'available' ? await installUpdate() : await checkForUpdates();
      if (next) setU(next);
    } catch {
      setU({ ...u, state: 'failed', message: 'Could not check' });
    }
  };
  const beta = u.channel === 'beta';
  const switchChannel = async (on: boolean): Promise<void> => {
    haptic('light');
    setU({ ...u, channel: on ? 'beta' : 'stable', state: 'checking' });
    try {
      const next = await setUpdateChannel(on ? 'beta' : 'stable');
      if (next) setU(next);
    } catch {
      setU({ ...u, state: 'failed', message: 'Could not switch' });
    }
  };
  return (
    <section class="section" data-testid="app-updates">
      <h2 class="section-head">Updates</h2>
      <div class="list">
        <div class="cell static">
          <span class="cell-icon">
            <Icon name="download" size={17} stroke={2} />
          </span>
          <span class="cell-main">
            <span class="cell-title">Wandr {u.current}</span>
            <span class="cell-sub" data-testid="update-status">
              {status}
            </span>
          </span>
          {busy ? (
            <Spinner size={16} />
          ) : (
            <button type="button" class="cell-action" onClick={() => void act()} data-testid="update-action">
              {u.state === 'available'
                ? u.selfUpdating
                  ? 'Update and restart'
                  : 'Show release'
                : 'Check now'}
            </button>
          )}
        </div>
        {u.channel !== undefined && (
          <label class="cell">
            <span class="cell-icon">
              <Icon name="flask" size={17} stroke={2} />
            </span>
            <span class="cell-main cell-title">Beta versions</span>
            <input
              type="checkbox"
              class="switch"
              checked={beta}
              disabled={busy}
              data-testid="update-beta"
              onChange={(e) => void switchChannel(e.currentTarget.checked)}
            />
          </label>
        )}
      </div>
      {u.channel !== undefined && (
        <p class="footnote" data-testid="update-channel-note">
          New features early. Betas can have rough edges.
        </p>
      )}
    </section>
  );
}

/** One line of "what works on this connection". */
function Works({ ok, label, testid }: { ok: boolean; label: string; testid: string }): JSX.Element {
  return (
    <div class="cell static works" data-testid={testid} data-ok={ok}>
      <span class={`works-mark ${ok ? 'ok' : 'no'}`}>
        <Icon name={ok ? 'check' : 'close'} size={14} stroke={3} />
      </span>
      <span class="cell-main cell-title">{label}</span>
    </div>
  );
}

/** On a computer: a desktop app's compact sizes, or the phone's roomier ones. Kept on this device. */
function DensityRow(): JSX.Element {
  return (
    <div class="cell static">
      <span class="cell-icon">
        <Icon name="list" size={17} stroke={2.1} />
      </span>
      <span class="cell-main cell-title">Density</span>
      <fieldset class="segmented density-seg" aria-label="Density">
        {(['compact', 'comfortable'] as const).map((d) => (
          <button
            key={d}
            type="button"
            aria-pressed={density.value === d}
            data-testid={`density-${d}`}
            onClick={() => setDensity(d)}
          >
            {d === 'compact' ? 'Compact' : 'Comfortable'}
          </button>
        ))}
      </fieldset>
    </div>
  );
}

/**
 * "This computer": how the phone reaches it and what that allows, what you
 * can run there, and the few preferences there are. Opened from the host name
 * at the top of the sidebar.
 */
export default function ComputerSheet({ close }: { close: () => void }): JSX.Element {
  const h = host.value;
  const c = creds.value;
  const s = settings.value;
  const demo = isDemo.value;
  const info = connectionOf(h);
  const online = conn.value.status === 'open';
  const secure = info.secure;
  const installed = isStandalone();

  return (
    <div class="computer" data-testid="screen-settings">
      <div class="sheet-head">
        <span class="glass-btn glass-circle ghost" />
        <h2>{inMacApp() ? 'Settings' : 'This computer'}</h2>
        <GlassButton icon="close" label="Close" onClick={close} testid="computer-close" />
      </div>
      <div class="sheet-scroll">
        <section class="section">
          <div class="list">
            <div class="cell static host-cell">
              <span class="host-icon">
                <Icon name="laptop" size={26} stroke={1.8} />
              </span>
              <span class="cell-main">
                <span class="cell-title host-name">{h?.name ?? c?.host.name ?? 'Not connected'}</span>
                <span class="cell-sub" data-testid="connection-mode" data-mode={info.mode}>
                  {demo ? 'Demo: a simulated computer' : online ? info.label : 'Not connected right now'}
                </span>
              </span>
            </div>
            {h && (
              <div class="cell static">
                <span class="cell-main cell-title">System</span>
                <span class="cell-value">
                  {PLATFORM[h.platform] ?? h.platform} · wandr {h.daemonVersion}
                </span>
              </div>
            )}
            {canPairPhone() && (
              <button
                type="button"
                class="cell"
                onClick={() => {
                  close();
                  pairPhone();
                }}
                data-testid="settings-pair-phone"
              >
                <span class="cell-icon">
                  <Icon name="qr" size={17} stroke={2} />
                </span>
                <span class="cell-main">
                  <span class="cell-title">Pair a phone</span>
                  <span class="cell-sub">Show the QR code your iPhone scans</span>
                </span>
                <Icon name="forward" size={15} stroke={2.4} class="cell-chev" />
              </button>
            )}
          </div>
        </section>

        {canPairPhone() && <DevicesSection />}

        {/* What a phone's browser can do over this address: nothing to the Mac app, which has its own. */}
        {!demo && !inMacApp() && (
          <section class="section" data-testid="connection-works">
            <h2 class="section-head">On this connection</h2>
            <div class="list">
              <Works ok label="Chats and terminals" testid="works-chat" />
              <Works ok={secure} label="Notifications" testid="works-notifications" />
              <Works ok={secure} label="Opens without a connection" testid="works-offline" />
              <Works ok={secure} label="In-app QR scanner" testid="works-scanner" />
            </div>
            {!secure && (
              <p class="footnote fix" data-testid="connection-fix">
                These need an https address for your computer. The simple way is Tailscale, free for personal
                use: on your computer run <code class="cmd">npx wandr setup</code>. It checks Tailscale and
                tells you the one thing to do. Then pair this phone again from the new QR code.
              </p>
            )}
          </section>
        )}

        {h && (
          <section class="section">
            <h2 class="section-head">What you can use</h2>
            <div class="list">
              {harnessList(h).map((a) => (
                <div
                  class={`cell static ${a.available ? '' : 'off'}`}
                  key={a.id}
                  data-testid="settings-agent"
                  data-agent={a.id}
                >
                  <Glyph kind={a.id === 'terminal' ? 'terminal' : agentGlyph(a.id)} size={30} />
                  <span class="cell-main">
                    <span class="cell-title">
                      {a.id === 'terminal' ? 'Terminal' : (a.info?.name ?? a.id)}
                    </span>
                    {!a.available && (
                      <span class="cell-sub" data-testid="setup-hint">
                        {a.info?.setupHint ?? 'Not installed on this computer'}
                      </span>
                    )}
                  </span>
                  <span class={`cell-value ${a.available ? '' : 'warn'}`}>
                    {a.available
                      ? a.id === 'terminal'
                        ? (h.shell.split('/').pop() ?? 'shell')
                        : a.info?.version
                          ? `v${a.info.version}`
                          : 'Ready'
                      : 'Not set up'}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {h?.cursor?.installed && <CursorSection connected={h.cursor.connected} />}
        {h?.settings && !demo && <CheckpointsSection on={h.settings.checkpoints} />}
        <MachinesSection />
        {!demo && <ModsSection />}
        {!demo && <ModSlot slot="settings.section" props={{}} sections />}

        <section class="section">
          <h2 class="section-head">Notifications</h2>
          {hasAppNotifications() ? <AppNotificationsRow /> : <NotificationsRow />}
        </section>

        <section class="section">
          <h2 class="section-head">Appearance</h2>
          <div class="list">
            <div class="cell static">
              <span class="cell-icon">
                <Icon name="moon" size={17} stroke={2.1} />
              </span>
              <span class="cell-main cell-title">Theme</span>
              <fieldset class="segmented theme-seg" aria-label="Theme">
                {(['system', 'dark', 'light'] as ThemePref[]).map((t) => (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={s.theme === t}
                    data-testid={`theme-${t}`}
                    onClick={() => {
                      haptic('light');
                      updateSettings({ theme: t });
                    }}
                  >
                    {t === 'system' ? 'Auto' : t === 'dark' ? 'Dark' : 'Light'}
                  </button>
                ))}
              </fieldset>
            </div>
            {desktop.value && <DensityRow />}
            <div class="cell static">
              <span class="cell-icon">
                <Icon name="textSize" size={18} stroke={2} />
              </span>
              <span class="cell-main cell-title">Terminal text</span>
              <fieldset class="stepper" aria-label="Terminal font size">
                <button
                  type="button"
                  aria-label="Smaller"
                  disabled={s.termFontSize <= 9}
                  onClick={() => updateSettings({ termFontSize: s.termFontSize - 1 })}
                  data-testid="settings-font-smaller"
                >
                  <Icon name="minus" size={16} stroke={2.6} />
                </button>
                <span class="stepper-value" data-testid="settings-font-size">
                  {s.termFontSize}
                </span>
                <button
                  type="button"
                  aria-label="Larger"
                  disabled={s.termFontSize >= 22}
                  onClick={() => updateSettings({ termFontSize: s.termFontSize + 1 })}
                  data-testid="settings-font-larger"
                >
                  <Icon name="plus" size={16} stroke={2.6} />
                </button>
              </fieldset>
            </div>
          </div>
        </section>

        {inMacApp() && <UpdatesSection />}

        <section class="section">
          <h2 class="section-head">{inMacApp() ? 'This app' : 'This phone'}</h2>
          <div class="list">
            <div class="cell static">
              <span class="cell-main cell-title">Paired</span>
              <span class="cell-value">
                {c ? new Date(c.pairedAt).toLocaleDateString() : demo ? 'Demo' : '—'}
                {installed ? ' · Home Screen app' : ''}
              </span>
            </div>
            {inMacApp() && <OpenAtLoginRow />}
            {demo ? (
              <button
                type="button"
                class="cell destructive"
                onClick={() => {
                  close();
                  exitDemo();
                }}
                data-testid="settings-exit-demo"
              >
                <span class="cell-main cell-title">Exit demo</span>
              </button>
            ) : (
              <button
                type="button"
                class="cell destructive"
                data-testid="settings-unpair"
                onClick={() =>
                  void alertDialog({
                    title: inMacApp() ? 'Unpair this app?' : 'Unpair this phone?',
                    message: inMacApp()
                      ? 'It will need to be paired again to connect.'
                      : 'You will need to scan a new QR code from your computer to connect again. A Home Screen app set up from this page is unpaired too.',
                    confirm: 'Unpair',
                    destructive: true,
                    testid: 'unpair-dialog',
                  }).then((ok) => {
                    if (ok) {
                      close();
                      unpairDevice();
                    }
                    return ok;
                  })
                }
              >
                <span class="cell-main cell-title">Unpair from {c?.host.name ?? 'host'}</span>
              </button>
            )}
          </div>
        </section>

        <div class="about">
          <img src="/icons/icon.svg" width={40} height={40} alt="" />
          <div class="about-name">wandr {APP_VERSION}</div>
          <div class="about-sub">Free and open source under the MIT license.</div>
          <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer" data-testid="settings-source">
            Source code
            <Icon name="forward" size={13} stroke={2.6} />
          </a>
        </div>
      </div>
    </div>
  );
}
