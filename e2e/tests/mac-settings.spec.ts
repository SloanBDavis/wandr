/**
 * Settings in the Mac app (apple/Wandr/Mac/WebShell.swift): the app's own notifications
 * and Open at login through its message handler, the chats on screen told to the app (it
 * does not notify about those), and none of the checks only a phone's browser needs.
 */
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { currentId, openComputer, send, shot, waitTurn } from '../lib/ui.ts';

/**
 * The app's boot script and message handler as far as the page sees them: an app with its
 * own notifications (`wandrNative.notifications`), which macOS allows unless `denied`.
 * What the page posts is kept on <html>.
 */
const app = (denied: boolean): string => `(function () {
  window.__wandrShell = 'mac';
  window.__wandrLocal = true;
  window.wandrNative = { notifications: 1 };
  var notifications = { on: false, denied: false };
  var login = false;
  var mark = function () { document.documentElement.classList.add('mac-app'); };
  if (document.documentElement) mark();
  window.webkit = { messageHandlers: { wandr: { postMessage: function (m) {
    var el = document.documentElement;
    el.dataset.shellMessages = (el.dataset.shellMessages || '') + JSON.stringify(m) + ';';
    if (m.type === 'notifications') return Promise.resolve(notifications);
    if (m.type === 'setNotifications') {
      notifications = { on: m.on, denied: ${denied} };
      return Promise.resolve(notifications);
    }
    if (m.type === 'openAtLogin') return Promise.resolve(login);
    if (m.type === 'setOpenAtLogin') {
      login = m.on;
      return Promise.resolve(login);
    }
    if (m.type === 'devices') return Promise.resolve([]);
    if (m.type === 'update') return Promise.resolve({ current: '0.7.0', selfUpdating: true, state: 'idle' });
    return Promise.resolve(true);
  } } } };
})();`;

async function asMacApp(phone: Phone, denied = false): Promise<void> {
  await phone.page.addInitScript({ content: app(denied) });
  await phone.page.setViewportSize({ width: 1280, height: 820 });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
}

const posted = async (phone: Phone): Promise<string> =>
  (await phone.page.locator('html').getAttribute('data-shell-messages')) ?? '';

test("a phone's browser lists what works on its connection; the Mac app does not", async ({ phone }) => {
  await openComputer(phone);
  await expect(phone.testId('connection-works')).toBeVisible();
  await phone.testId('computer-close').click();

  await asMacApp(phone);
  await openComputer(phone);
  await expect(phone.testId('screen-settings')).toBeVisible();
  await expect(phone.testId('connection-works')).toHaveCount(0);
  await expect(phone.testId('connection-fix')).toHaveCount(0);
  // Not the browser's Web Push either: the app's own notifications.
  await expect(phone.testId('notifications-note')).toContainText('unless its chat is on screen');
});

test("the Mac app's notifications and Open at login switch in the app", async ({ phone }) => {
  await asMacApp(phone);
  await openComputer(phone);
  const notify = phone.testId('settings-notifications');
  await expect(notify).toBeEnabled();
  await expect(notify).not.toBeChecked();
  await notify.check();
  await expect(notify).toBeChecked();
  await expect(phone.testId('toast')).toContainText('Notifications on');
  expect(await posted(phone)).toContain('{"type":"setNotifications","on":true}');

  const login = phone.testId('settings-open-at-login');
  await expect(login).not.toBeChecked();
  await login.check();
  await expect(login).toBeChecked();
  expect(await posted(phone)).toContain('{"type":"setOpenAtLogin","on":true}');
  await shot(phone, 'mac-settings-app');
  await login.uncheck();
  await expect(login).not.toBeChecked();
  expect(await posted(phone)).toContain('{"type":"setOpenAtLogin","on":false}');
});

test('notifications turned off for wandr in System Settings: the note says where to allow them', async ({
  phone,
}) => {
  await asMacApp(phone, true);
  await openComputer(phone);
  await phone.testId('settings-notifications').check();
  await expect(phone.testId('toast')).toContainText('System Settings');
  await expect(phone.testId('notifications-note')).toContainText(
    'Notifications are off for wandr in System Settings > Notifications',
  );
});

test('the Mac app is told which chats are on screen', async ({ phone }) => {
  await asMacApp(phone);
  // A new chat alone: no chat on screen.
  await expect.poll(async () => posted(phone)).toContain('{"type":"shownSessions","ids":[]}');
  await send(phone, 'hello there');
  await waitTurn(phone, 1);
  const id = await currentId(phone);
  await expect.poll(async () => posted(phone)).toContain(`{"type":"shownSessions","ids":["${id}"]}`);
});
