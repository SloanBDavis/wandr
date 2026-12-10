#!/usr/bin/env bun
/**
 * Regenerate the README's screenshots (docs/screenshots/*.png) from the real
 * web app in demo mode (`/?demo=1`), in the dark color scheme: four at
 * iPhone 15 Pro size and one of the wide layout at a desktop size.
 *
 * It uses the Playwright that the e2e workspace already depends on and the
 * Chromium it already installed (`bunx playwright install chromium` in e2e/
 * if you have none). The web app is built first unless --skip-build is given,
 * then served by the daemon from source on a loopback port.
 *
 * The phone shots are also put side by side in phones.png, which the README shows.
 *
 * Usage: bun scripts/screenshots.ts [--skip-build]
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const outDir = join(root, 'docs', 'screenshots');

// The subset of Playwright used here; the package lives in the e2e workspace.
interface Locator {
  click(options?: { modifiers?: string[] }): Promise<void>;
  fill(text: string): Promise<void>;
  first(): Locator;
  count(): Promise<number>;
  last(): Locator;
  filter(options: { hasText: RegExp | string }): Locator;
  getByTestId(id: string): Locator;
  locator(selector: string): Locator;
  waitFor(options?: { state?: 'visible' | 'hidden' | 'attached' }): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  locator(selector: string): Locator;
  getByTestId(id: string): Locator;
  waitForTimeout(ms: number): Promise<void>;
  evaluate(fn: string): Promise<unknown>;
  setContent(html: string): Promise<void>;
  screenshot(options: { path: string; omitBackground?: boolean }): Promise<unknown>;
  mouse: { move(x: number, y: number): Promise<void> };
}
interface Context {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: Record<string, unknown>): Promise<Context>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: { launch(): Promise<Browser> };
  devices: Record<string, Record<string, unknown> | undefined>;
}

// The module itself is `test`, a function, with `chromium` and `devices` on it.
function isPlaywright(v: unknown): v is Playwright {
  return (
    (typeof v === 'object' || typeof v === 'function') && v !== null && 'chromium' in v && 'devices' in v
  );
}
const pw: unknown = createRequire(join(root, 'e2e', 'package.json'))('@playwright/test');
if (!isPlaywright(pw)) throw new Error('could not load @playwright/test from the e2e workspace');

const iphone = pw.devices['iPhone 15 Pro'];
if (iphone === undefined) throw new Error('this Playwright has no "iPhone 15 Pro" device');
// Chromium, not WebKit: keep the iPhone metrics and touch, drop the WebKit-only default browser.
const { defaultBrowserType: _ignored, ...PHONE } = iphone;
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 };

interface Shot {
  name: string;
  device: Record<string, unknown>;
  /** Hash route inside the demo, e.g. `#/s/demo-auth`. */
  hash: string;
  /** Gets the screen ready once the app is up. */
  act: (page: Page) => Promise<void>;
}

/** On a phone the sidebar is a drawer: open it and wait for it to finish sliding in. */
async function openDrawer(page: Page): Promise<void> {
  await page.getByTestId('open-sidebar').click();
  await page.locator('[data-testid="shell"][data-drawer="open"]').waitFor();
}

/** Waits until the Codex chat's scripted work has reached its last message, fully streamed. */
async function billingSettled(page: Page): Promise<void> {
  await page
    .locator('[data-testid="chat-item-text"]:not([data-streaming="true"])')
    .filter({ hasText: /Typecheck is clean.*now\./ })
    .waitFor();
}

/** Opens a turn's folded steps ("Worked for…"). */
async function unfold(page: Page): Promise<void> {
  await page.locator('[data-testid="work-toggle"][aria-expanded="false"]').first().click();
}

/** Opens the last tool card whose row mentions `title` (a diff shows its patch), unfolding the steps it is in. */
async function openTool(page: Page, title: string): Promise<void> {
  const tool = page.getByTestId('chat-item-tool').filter({ hasText: title }).last();
  const folded = page.locator('[data-testid="work-toggle"][aria-expanded="false"]');
  // oxlint-disable-next-line no-await-in-loop -- one fold at a time, until the card is there
  while ((await tool.count()) === 0 && (await folded.count()) > 0) await folded.last().click();
  await tool.locator('.tool-head').click();
}

const SHOTS: Shot[] = [
  {
    name: 'chat',
    device: PHONE,
    hash: '#/s/demo-billing',
    act: async (page) => {
      await billingSettled(page);
      await unfold(page);
      await openTool(page, 'src/billing/render.ts');
    },
  },
  {
    name: 'approval',
    device: PHONE,
    hash: '#/s/demo-auth',
    act: async (page) => {
      await page.locator('[data-testid="chat-item-permission"][data-status="pending"]').waitFor();
      await unfold(page);
    },
  },
  {
    name: 'sidebar',
    device: PHONE,
    hash: '#/',
    act: async (page) => {
      await openDrawer(page);
      await page.getByTestId('section-waiting').waitFor();
    },
  },
  {
    name: 'new-chat',
    device: PHONE,
    hash: '#/',
    act: async (page) => {
      await page.locator('[data-testid="screen-chat"][data-draft="true"]').waitFor();
      await page.getByTestId('composer-folder').click();
      const picker = page.getByTestId('folder-picker');
      for (const dir of ['code', 'dashboard']) {
        await picker
          .getByTestId('folder-entry')
          .filter({ hasText: new RegExp(`^${dir}$`) })
          .click();
        await page.locator('[data-testid="folder-picker"] .crumb').filter({ hasText: dir }).waitFor();
      }
      await picker.getByTestId('folder-choose').click();
      await picker.waitFor({ state: 'hidden' });
      await page.getByTestId('composer-input').fill('Add a dark mode toggle to the settings page');
    },
  },
  {
    name: 'desktop',
    device: DESKTOP,
    hash: '#/s/demo-auth',
    act: async (page) => {
      await page.locator('[data-testid="chat-item-permission"][data-status="pending"]').waitFor();
      for (const id of ['demo-billing', 'demo-notes']) {
        await page
          .locator(`[data-testid="session-row"][data-session-id="${id}"]`)
          .click({ modifiers: ['ControlOrMeta'] });
        await page.locator(`.main [data-session-id="${id}"]`).waitFor();
      }
      await unfold(page);
      await billingSettled(page);
    },
  },
];

async function startDaemon(home: string): Promise<{ url: string; stop: () => Promise<void> }> {
  const proc = Bun.spawn(['bun', join(root, 'packages', 'daemon', 'src', 'cli.ts'), '--local', '--no-qr'], {
    env: { ...process.env, WANDR_HOME: home, WANDR_JSON: '1', WANDR_ECHO_AGENT: '1' },
    stdout: 'pipe',
    stderr: 'inherit',
    stdin: 'ignore',
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`daemon exited before it was ready:\n${buf}`);
    buf += decoder.decode(value);
    const m = /WANDR_READY (\{.*\})\n/.exec(buf);
    if (m?.[1] !== undefined) {
      const ready: unknown = JSON.parse(m[1]);
      const port = typeof ready === 'object' && ready !== null && 'port' in ready ? ready.port : undefined;
      if (typeof port !== 'number') throw new Error(`unexpected ready line: ${m[1]}`);
      reader.releaseLock();
      return {
        url: `http://127.0.0.1:${port}`,
        stop: async () => {
          proc.kill('SIGINT');
          await proc.exited;
        },
      };
    }
  }
}

if (!process.argv.includes('--skip-build')) {
  const build = Bun.spawn(['bun', 'run', '--filter', '@wandr/web', 'build'], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'inherit',
  });
  if ((await build.exited) !== 0) throw new Error('web build failed');
}

mkdirSync(outDir, { recursive: true });
const home = mkdtempSync(join(tmpdir(), 'wandr-shots-'));
const daemon = await startDaemon(home);
const browser = await pw.chromium.launch();

try {
  for (const shot of SHOTS) {
    // A fresh context per shot: no chats or panes remembered from the one before.
    const context = await browser.newContext({
      ...shot.device,
      colorScheme: 'dark',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await page.goto(`${daemon.url}/?demo=1${shot.hash}`);
    await page.getByTestId('shell').waitFor();
    await shot.act(page);
    // No hover effects (a message's copy button) where the last click was.
    await page.mouse.move(1, 1);
    // Let entrance transitions and fonts settle.
    await page.evaluate('document.fonts.ready');
    await page.waitForTimeout(1200);
    const problem = await page.evaluate(`(() => {
      if (document.querySelector('[data-testid="toast"]')) return 'a toast is showing';
      if (/phone.?code/i.test(document.body.innerText)) return 'the old name "phone-code" is on screen';
      return '';
    })()`);
    if (problem !== '') throw new Error(`${shot.name}: ${String(problem)}`);
    const path = join(outDir, `${shot.name}.png`);
    await page.screenshot({ path });
    console.log(`wrote ${path.slice(root.length + 1)}`);
    await context.close();
  }
  // The phone shots side by side as one image: a README can scale it, but not
  // squash one phone more than another.
  const phones = ['sidebar', 'chat', 'approval', 'new-chat'];
  const W = 300;
  const GAP = 24;
  const context = await browser.newContext({
    viewport: { width: phones.length * W + (phones.length - 1) * GAP, height: 503 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const img = (name: string): string =>
    `<img src="data:image/png;base64,${readFileSync(join(outDir, `${name}.png`)).toString('base64')}" width="${W}">`;
  await page.setContent(
    `<body style="margin:0;display:flex;gap:${GAP}px;background:transparent">` +
      `<style>img{display:block;border-radius:34px;box-shadow:inset 0 0 0 1px #ffffff22}</style>` +
      `${phones.map(img).join('')}</body>`,
  );
  await page.waitForTimeout(300);
  const path = join(outDir, 'phones.png');
  await page.screenshot({ path, omitBackground: true });
  console.log(`wrote ${path.slice(root.length + 1)}`);
  await context.close();
} finally {
  await browser.close();
  await daemon.stop();
  rmSync(home, { recursive: true, force: true });
}
