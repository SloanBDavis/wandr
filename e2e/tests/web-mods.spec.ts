/**
 * Mods' web code (docs/mods.md, "Web code"): what a mod draws in the app, with
 * the example mods in e2e/mods as the contract. Shortcuts fills every place (a
 * chat's header, the chips under the message box, Settings, the sidebar's foot)
 * and calls its daemon code; Notes is a pane; Weather draws a tool's calls;
 * Faulty and Throws in the App break, alone. On a phone and on a computer.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import {
  closeComputer,
  closeSidebar,
  currentId,
  newChat,
  openChat,
  openComputer,
  openSidebar,
  row,
  send,
  shot,
  startNewChat,
  waitTurn,
} from '../lib/ui.ts';

const MODS = join(REPO, 'e2e/mods');

declare global {
  interface Window {
    /** What one socket carried of mods' events (the Pulse test). */
    e2ePulse?: { events: number; listen: string[] };
  }
}

/** The app asks for no mod's events, or Pulse's. */
const NONE = JSON.stringify({ t: 'mods.listen', mods: [] });
const PULSE = JSON.stringify({ t: 'mods.listen', mods: ['pulse'] });

/** `wandr mod add <example> --yes`, once per daemon. */
async function install(daemon: Daemon, ...names: string[]): Promise<void> {
  for (const name of names) {
    if (existsSync(join(daemon.home, 'mods', name))) continue;
    // oxlint-disable-next-line no-await-in-loop -- one at a time, as a user would
    const r = await daemon.cli('mod', 'add', join(MODS, name), '--yes');
    expect(r.code, r.out).toBe(0);
  }
}

async function remove(daemon: Daemon, ...names: string[]): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one at a time, as a user would
  for (const name of names) await daemon.cli('mod', 'remove', name, '--purge');
}

/** Mod Pulse's line at the foot of the sidebar (e2e/mods/pulse). */
const pulse = (phone: Phone): ReturnType<Phone['page']['locator']> => phone.testId('pulse');

const modRow = (phone: Phone, id: string): ReturnType<Phone['page']['locator']> =>
  phone.page.locator(`[data-testid="mod-row"][data-mod="${id}"]`);

/** What a mod draws in one of the app's places. */
const place = (phone: Phone, mod: string, slot: string): ReturnType<Phone['page']['locator']> =>
  phone.page.locator(`[data-mod="${mod}"][data-slot="${slot}"]`);

const header = (phone: Phone): ReturnType<Phone['page']['locator']> =>
  phone.page.locator('[data-testid="screen-chat"] .topbar');

/** A chat with Kit Echo (e2e/mods/kit-echo) that has had one turn: its id. */
async function kitChat(phone: Phone): Promise<string> {
  await newChat(phone, 'kit');
  await send(phone, 'Plan the release');
  await waitTurn(phone, 1);
  return currentId(phone);
}

async function both(phone: Phone, name: string): Promise<void> {
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, `${name}-light`);
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, `${name}-dark`);
  await phone.page.emulateMedia({ colorScheme: 'light' });
}

/** Every place filled, and what each does: the checks both layouts share. */
async function places(phone: Phone, name: string): Promise<void> {
  // A chat's header: the mod's button, before the app's own.
  const ping = header(phone).getByRole('button', { name: 'Ping the computer' });
  await expect(ping).toBeVisible();
  await expect(place(phone, 'shortcuts', 'chat.actions')).toHaveCount(1);
  await ping.click();
  await expect(phone.testId('toast')).toContainText('Pong from the computer, for “');
  await expect(phone.testId('toast')).toContainText('(asked from this computer)');

  // Under the message box: a chip that adds words to it.
  const chip = place(phone, 'shortcuts', 'composer.chips').getByRole('button', { name: 'Add tests' });
  await expect(chip).toBeVisible();
  await phone.testId('composer-input').fill('Ship it.');
  await chip.click();
  await expect(phone.testId('composer-input')).toHaveValue('Ship it. Please add tests for this change.');
  await expect(phone.testId('composer-input')).toBeFocused();
  await phone.testId('composer-input').fill('');
  await expect(phone.testId('toast')).toBeHidden({ timeout: 8000 });
  await both(phone, `web-${name}-chat`);

  // The sidebar's foot.
  await openSidebar(phone);
  const footer = phone.testId('sidebar-footer');
  await expect(footer).toBeVisible();
  await expect(footer).toContainText('Ping the computer');
  await expect(footer).toContainText(/\d+ pings? so far/);
  await both(phone, `web-${name}-sidebar`);

  // Settings: a section of its own, after Mods.
  await openComputer(phone);
  const section = phone.page.locator('[data-testid="mod-settings"][data-mod="shortcuts"]');
  await section.scrollIntoViewIfNeeded();
  await expect(section.locator('.section-head')).toHaveText('Shortcuts');
  await expect(section).toContainText('Quiet pings');
  await expect(section.locator('.cell-value')).not.toHaveText('…');
  // What it adds, as Settings lists it: the places it filled on this device.
  const adds = modRow(phone, 'shortcuts').getByTestId('mod-adds');
  for (const label of ['Chat button', 'Composer chip', 'Settings', 'Sidebar'])
    await expect(adds).toContainText(label);
  await phone.testId('settings-mods').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await both(phone, `web-${name}-settings`);
  await closeComputer(phone);
  await closeSidebar(phone);
}

test.describe('on a phone', () => {
  test.use({ phoneOptions: { deviceScaleFactor: 2 } });

  test('every place shows the mod, and its buttons reach the computer', async ({ phone, daemon }) => {
    await install(daemon, 'kit-echo', 'shortcuts');
    await kitChat(phone);
    await places(phone, 'phone');

    // A function of its daemon code that throws: the web code gets its words, and the mod an error.
    await openComputer(phone);
    const section = phone.page.locator('[data-testid="mod-settings"][data-mod="shortcuts"]');
    await section.getByRole('button', { name: 'Try a call that fails' }).click();
    await expect(phone.testId('toast')).toHaveText('the computer said no');
    await expect(modRow(phone, 'shortcuts').getByTestId('mod-errors')).toContainText(
      'rpc fail: the computer said no',
    );
    // Quiet pings: a setting kept by the daemon code.
    await section.getByRole('checkbox').check();
    await expect(section.getByRole('checkbox')).toBeChecked();
    await closeComputer(phone);
    await openComputer(phone);
    await expect(
      phone.page.locator('[data-testid="mod-settings"][data-mod="shortcuts"]').getByRole('checkbox'),
    ).toBeChecked();
    await phone.page
      .locator('[data-testid="mod-settings"][data-mod="shortcuts"]')
      .getByRole('checkbox')
      .uncheck();
    await closeComputer(phone);
  });

  test('a phone through a proxy has the same places, and calls the computer too', async ({
    phone,
    newPhone,
    daemon,
  }) => {
    await install(daemon, 'kit-echo', 'shortcuts');
    const id = await kitChat(phone);
    const remote = await newPhone();
    await remote.context.setExtraHTTPHeaders({
      'x-forwarded-for': '100.64.0.9',
      'x-forwarded-proto': 'https',
    });
    await remote.pair();
    await openChat(remote, id);
    await header(remote).getByRole('button', { name: 'Ping the computer' }).click();
    await expect(remote.testId('toast')).toContainText('(asked from a phone)');
    await expect(place(remote, 'shortcuts', 'composer.chips')).toContainText('Add tests');
  });

  test('a pane, and a tool drawn by a mod, on a phone', async ({ phone, daemon }) => {
    await install(daemon, 'kit-echo', 'notes', 'weather');
    await kitChat(phone);
    await send(phone, 'weather Lisbon');
    await waitTurn(phone, 2);
    const card = phone.page.locator('[data-testid="mod-tool"][data-tool="Weather"]').last();
    await expect(card).toContainText('Lisbon');
    await expect(card).toContainText('21°');
    await expect(card).toContainText('H:24° L:16°');
    await both(phone, 'web-phone-renderer');

    await startNewChat(phone);
    const pick = phone.page.locator('[data-testid="quick-pick"][data-pick="pane:notes/notes"]');
    await expect(pick).toContainText('Notes');
    await both(phone, 'web-phone-new-chat');
    await pick.click();
    const pane = phone.testId('screen-pane');
    await expect(pane).toHaveAttribute('data-pane', 'notes');
    await pane.getByRole('textbox', { name: 'A new note' }).fill('Call the printer people');
    await pane.getByRole('textbox', { name: 'A new note' }).press('Enter');
    await expect(pane.locator('.cell-title').first()).toHaveText('Call the printer people');
    await both(phone, 'web-phone-pane');
  });
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: { ...DESKTOP, deviceScaleFactor: 2 } });

  test('every place shows the mod, light and dark', async ({ phone, daemon }) => {
    await install(daemon, 'kit-echo', 'shortcuts');
    await kitChat(phone);
    await places(phone, 'desktop');
  });

  test('a pane: offered in a new chat, kept across a reload, tiled beside a chat, calm while its mod is off', async ({
    phone,
    daemon,
  }) => {
    await install(daemon, 'kit-echo', 'notes');
    await startNewChat(phone);
    await phone.page.locator('[data-testid="quick-pick"][data-pick="pane:notes/notes"]').click();
    const pane = phone.testId('screen-pane');
    await expect(pane).toHaveAttribute('data-mod', 'notes');
    const id = (await pane.getAttribute('data-session-id')) ?? '';
    const field = pane.getByRole('textbox', { name: 'A new note' });
    for (const text of ['Ask Dana about the launch date', 'Rename the staging bucket']) {
      await field.fill(text); // oxlint-disable-line no-await-in-loop
      await field.press('Enter'); // oxlint-disable-line no-await-in-loop
      await expect(field).toHaveValue(''); // oxlint-disable-line no-await-in-loop
    }
    await expect(pane.locator('.cell-title').first()).toHaveText('Rename the staging bucket');
    // Listed like a chat, with its pane's name and glyph.
    await expect(row(phone, id)).toContainText('Notes');
    await expect(row(phone, id).locator('[data-glyph="pane:notes/notes"]')).toBeVisible();
    await both(phone, 'web-desktop-pane');

    // A reload: the pane is still there, and what the mod keeps too.
    await phone.page.reload();
    await expect(phone.testId('screen-pane')).toHaveAttribute('data-session-id', id);
    await expect(phone.testId('screen-pane').locator('.cell-title').first()).toHaveText(
      'Rename the staging bucket',
    );

    // Beside a chat: a new chat in a tile of its own, the pane going on in its tile.
    await phone.testId('screen-pane').getByTestId('pane-split').click();
    await expect(phone.testId('pane')).toHaveCount(2);
    await newChat(phone, 'kit');
    await send(phone, 'Draft the launch note');
    await waitTurn(phone, 1);
    await expect(phone.testId('screen-pane').locator('.cell-title').first()).toHaveText(
      'Rename the staging bucket',
    );
    await both(phone, 'web-desktop-pane-tiled');

    // Its mod switched off on the computer: the pane says so, in place, and keeps its tile.
    await daemon.cli('mod', 'disable', 'notes');
    const state = phone.testId('mod-pane-state');
    await expect(state).toHaveAttribute('data-state', 'off');
    await expect(state).toContainText('This pane’s mod is off');
    await expect(phone.testId('pane')).toHaveCount(2);
    await both(phone, 'web-desktop-pane-off');
    // And on again from there (this is the computer).
    await phone.testId('mod-pane-enable').click();
    await expect(phone.testId('screen-pane').locator('.cell-title').first()).toHaveText(
      'Rename the staging bucket',
    );
    await phone.testId('screen-pane').getByTestId('pane-close').click();
    await expect(phone.testId('pane')).toHaveCount(1);
  });

  test("a mod draws a tool's calls; when it throws, the app's row is back", async ({ phone, daemon }) => {
    await install(daemon, 'kit-echo', 'weather');
    await kitChat(phone);
    await send(phone, 'weather Lisbon');
    await waitTurn(phone, 2);
    const card = phone.page.locator('[data-testid="mod-tool"][data-tool="Weather"]').last();
    await expect(card).toContainText('Lisbon');
    await expect(card).toContainText('Clear');
    await both(phone, 'web-desktop-renderer');

    // Atlantis: the card throws, the app's row stands in, and the mod gets the error.
    await send(phone, 'weather Atlantis');
    await waitTurn(phone, 3);
    const fallback = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Weather"]');
    await expect(fallback).toHaveCount(1);
    await expect(fallback).toContainText('Atlantis');
    await expect(phone.page.locator('[data-testid="mod-tool"] [data-forecast="Lisbon"]')).toBeVisible();
    await openComputer(phone);
    await expect(modRow(phone, 'weather').getByTestId('mod-errors')).toContainText(
      'web tool Weather: There is no sky to draw in Atlantis',
    );
    await expect(modRow(phone, 'weather').getByTestId('mod-adds')).toContainText('Renderer: Weather');
    await closeComputer(phone);
  });

  test('a component that throws goes alone; web code whose activate throws adds nothing', async ({
    phone,
    daemon,
  }) => {
    await install(daemon, 'kit-echo', 'shortcuts', 'faulty', 'web-activate-throws');
    await kitChat(phone);
    // Shortcuts' button is there; Faulty's is not, nor the one added before activate threw.
    await expect(header(phone).getByRole('button', { name: 'Ping the computer' })).toBeVisible();
    await expect(place(phone, 'faulty', 'chat.actions')).toBeEmpty();
    await expect(phone.page.getByRole('button', { name: 'Never shown' })).toHaveCount(0);
    // Faulty's other component works.
    await expect(place(phone, 'faulty', 'composer.chips')).toContainText('Still here');

    await openComputer(phone);
    await expect(modRow(phone, 'faulty').getByTestId('mod-errors')).toContainText(
      'web slot chat.actions: this button is broken on purpose',
    );
    await expect(modRow(phone, 'web-activate-throws').getByTestId('mod-errors')).toContainText(
      'web activate: web activate failed on purpose',
    );
    await phone.testId('settings-mods').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await both(phone, 'web-desktop-settings-faults');
    await closeComputer(phone);
    await remove(daemon, 'faulty', 'web-activate-throws');
    await expect(place(phone, 'faulty', 'composer.chips')).toHaveCount(0);
  });

  test('switched off, on, and changed on the computer: the app follows without a reload', async ({
    phone,
    daemon,
  }) => {
    await install(daemon, 'kit-echo', 'shortcuts');
    await kitChat(phone);
    const marker = await phone.page.evaluate(() => {
      Object.assign(window, { e2eSamePage: true });
      return true;
    });
    expect(marker).toBe(true);
    const ping = header(phone).getByRole('button', { name: 'Ping the computer' });
    await expect(ping).toBeVisible();
    await daemon.cli('mod', 'disable', 'shortcuts');
    await expect(ping).toHaveCount(0);
    await expect(phone.testId('sidebar-footer')).toHaveCount(0);
    await daemon.cli('mod', 'enable', 'shortcuts');
    await expect(ping).toBeVisible();

    // Its web code changed: the new code runs at once; its daemon code did not change, so no restart.
    const file = join(daemon.home, 'mods', 'shortcuts', 'web.tsx');
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, before.replace('label="Add tests"', 'label="Add more tests"'));
    const enabled = await daemon.cli('mod', 'enable', 'shortcuts');
    expect(enabled.out).not.toContain('restart');
    await expect(place(phone, 'shortcuts', 'composer.chips')).toContainText('Add more tests');
    writeFileSync(file, before);
    await daemon.cli('mod', 'enable', 'shortcuts');
    await expect(place(phone, 'shortcuts', 'composer.chips')).toContainText('Add tests');
    expect(await phone.page.evaluate(() => 'e2eSamePage' in window)).toBe(true);
  });

  test("the daemon code's events reach the web code that listens, on every device, and stop with it", async ({
    phone,
    newPhone,
    daemon,
  }) => {
    await install(daemon, 'pulse');
    const other = await newPhone();
    await other.pair();
    // What reaches this device over its socket: the mods' events, and which mods it asks for.
    await phone.page.evaluate(() => {
      const ws = window.e2eSockets?.findLast((s) => s.readyState === 1);
      if (ws === undefined) throw new Error('no open socket');
      const seen = { events: 0, listen: [] as string[] };
      window.e2ePulse = seen;
      ws.addEventListener('message', (e: MessageEvent<string>) => {
        if (e.data.startsWith('{"t":"mods.event"')) seen.events += 1;
      });
      const write = ws.send.bind(ws);
      ws.send = (data: string) => {
        if (data.startsWith('{"t":"mods.listen"')) seen.listen.push(data);
        write(data);
      };
    });
    const seen = (): Promise<{ events: number; listen: string[] }> =>
      phone.page.evaluate(() => window.e2ePulse ?? { events: 0, listen: [] });
    const listening = async (): Promise<string | undefined> => (await seen()).listen.at(-1);
    await openSidebar(phone);
    await openSidebar(other);
    await expect(pulse(phone)).toContainText('Heard 0');
    await expect(pulse(other)).toContainText('Heard 0');

    // Asked from the other device: both hear it, from the computer.
    await pulse(other).getByText('Pulse the computer').click();
    await expect(pulse(phone)).toContainText('Heard 1, the last #1');
    await expect(pulse(other)).toContainText('Heard 1, the last #1');
    expect((await seen()).events).toBe(1);

    // This device stops listening: it hears nothing more, and the computer sends it nothing.
    await pulse(phone).getByText('Stop listening').click();
    await expect.poll(listening).toBe(NONE);
    await pulse(other).getByText('Pulse the computer').click();
    await pulse(other).getByText('Pulse the computer').click();
    await expect(pulse(other)).toContainText('Heard 3, the last #3');
    await expect(pulse(phone)).toContainText('Heard 1, the last #1');
    expect((await seen()).events).toBe(1);

    // Listening again: it hears the next one.
    await pulse(phone).getByText('Listen').click();
    await expect.poll(listening).toBe(PULSE);
    await pulse(phone).getByText('Pulse the computer').click();
    await expect(pulse(phone)).toContainText('Heard 2, the last #4');
    await expect(pulse(other)).toContainText('Heard 4, the last #4');

    // More than an event may carry: the daemon code's emit throws, and the call fails with its words.
    await pulse(phone).getByText('Pulse too much').click();
    await expect(phone.testId('toast')).toContainText('emit(): the data is more than 64 KB of JSON');

    // Switched off: its handlers go with it, and the device stops asking for its events.
    await daemon.cli('mod', 'disable', 'pulse');
    await expect(pulse(phone)).toHaveCount(0);
    await expect.poll(listening).toBe(NONE);
    // On again: the new run's handler alone hears, once.
    await daemon.cli('mod', 'enable', 'pulse');
    await expect(pulse(phone)).toContainText('Heard 0');
    await expect.poll(listening).toBe(PULSE);
    const before = (await seen()).events;
    await pulse(other).getByText('Pulse the computer').click();
    await expect(pulse(phone)).toContainText('Heard 1, the last #1');
    expect((await seen()).events).toBe(before + 1);
    await remove(daemon, 'pulse');
    await expect(pulse(phone)).toHaveCount(0);
  });

  test('wandr mod new: its web.tsx puts a button in chats that asks its daemon code', async ({
    phone,
    daemon,
  }) => {
    await install(daemon, 'kit-echo');
    const made = await daemon.cli('mod', 'new', 'hello-web');
    expect(made.code, made.out).toBe(0);
    expect(made.out).toContain('web.tsx');
    const dir = join(daemon.home, 'mods', 'hello-web');
    // What it made type-checks as it is, JSX included, with the types it wrote beside it.
    const tsc = spawnSync(join(REPO, 'e2e/node_modules/.bin/tsc'), ['-p', dir], { encoding: 'utf8' });
    expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);

    await kitChat(phone);
    await header(phone).getByRole('button', { name: 'Hello Web' }).click();
    await expect(phone.testId('toast')).toContainText('Hello from hello-web on the computer, in “');
    await expect(phone.testId('toast')).toContainText(/It has seen \d+ turns? end\./);
    await remove(daemon, 'hello-web');
    await expect(header(phone).getByRole('button', { name: 'Hello Web' })).toHaveCount(0);
  });
});
