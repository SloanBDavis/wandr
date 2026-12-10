import type { Ui } from '@wandr/mod-api';
import { Component, h, type ComponentChildren, type JSX } from 'preact';
import { modName, reportFault, slotFill, type ModComponent, type SlotName } from '../lib/mods';
import { haptic } from '../lib/util';
import { GlassButton } from './glass';
import { ModGlyph } from './glyph';
import { Icon, Spinner } from './icons';
import { lazy } from './lazy';
import type { ModViews } from './mod-views';
import { alertDialog, openSheet, toast } from './overlay';

/**
 * What a mod draws, and how the app keeps it apart: every component of a mod is
 * drawn inside a `ModBoundary`, so one that throws takes only itself away (and
 * is reported, see lib/mods.ts); the app and the other mods go on.
 */

interface BoundaryProps {
  mod: string;
  gen: number;
  /** Where, for the report: "slot chat.actions", "pane notes", "tool Bash". */
  what: string;
  /** Drawn instead once it has thrown (nothing by default): something of the app's own. */
  fallback?: ComponentChildren;
  /** Instead: that it stopped working, and why, with a way to try again. */
  broken?: boolean;
  children?: ComponentChildren;
}

export class ModBoundary extends Component<BoundaryProps, { failed: boolean; error: unknown }> {
  override state = { failed: false, error: undefined as unknown };

  static getDerivedStateFromError(error: unknown): { failed: boolean; error: unknown } {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown): void {
    reportFault(this.props.mod, this.props.gen, this.props.what, error);
  }

  override render(): ComponentChildren {
    const { fallback, broken = false, children } = this.props;
    if (!this.state.failed) return children;
    if (!broken) return fallback ?? null;
    return (
      <Broken error={this.state.error} retry={() => this.setState({ failed: false, error: undefined })} />
    );
  }
}

/**
 * The mods' components for one of the app's places, in order, each in its own
 * boundary and its own wrapper (`display: contents`, so a row of buttons stays one).
 * `wrap` puts each in something of the place's own (Settings: a section).
 */
export function ModSlot({
  slot,
  props,
  sections = false,
}: {
  slot: SlotName;
  props: object;
  /** Each in a section of Settings of its own, under its title (the mod's name by default). */
  sections?: boolean;
}): JSX.Element | null {
  const fill = slotFill(slot);
  if (fill.length === 0) return null;
  return (
    <>
      {fill.map((e) => {
        const key = `${e.mod}:${e.gen}:${e.seq}`;
        const child = (
          <span class="mod-slot" data-mod={e.mod} data-slot={slot} key={key}>
            <ModBoundary mod={e.mod} gen={e.gen} what={`slot ${slot}`}>
              {h(e.component, props)}
            </ModBoundary>
          </span>
        );
        if (!sections) return child;
        return (
          <section class="section mod-settings" data-testid="mod-settings" data-mod={e.mod} key={key}>
            <h2 class="section-head">{e.title ?? modName(e.mod)}</h2>
            <div class="list">{child}</div>
          </section>
        );
      })}
    </>
  );
}

/** How many components fill `slot` now (the chat's header makes room for them). */
export const slotCount = (slot: SlotName): number => slotFill(slot).length;

// ------------------------------------------------------------- wandr.ui

type Kids = { children?: unknown };
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what a mod's JSX makes is the app's elements
const kids = (p: Kids): ComponentChildren => p.children as ComponentChildren;

function ModButton(p: Parameters<Ui['Button']>[0]): JSX.Element {
  const variant = p.variant ?? 'secondary';
  return (
    <button
      type="button"
      class={`btn btn-${variant}${p.size === 'small' ? ' btn-sm' : ''}${p.block === true ? ' btn-block' : ''} mod-btn`}
      disabled={p.disabled}
      onClick={() => {
        haptic('light');
        p.onClick?.();
      }}
    >
      {p.icon !== undefined && (
        <Icon name={p.icon} size={p.size === 'small' ? 15 : 18} stroke={variant === 'primary' ? 2.4 : 2.1} />
      )}
      {kids(p)}
    </button>
  );
}

function ModHeaderButton(p: Parameters<Ui['HeaderButton']>[0]): JSX.Element {
  return (
    <GlassButton
      icon={p.icon}
      label={p.label}
      iconSize={20}
      class="mod-header-btn"
      {...(p.disabled === undefined ? {} : { disabled: p.disabled })}
      {...(p.onClick === undefined ? {} : { onClick: () => p.onClick?.() })}
    />
  );
}

function ModChip(p: Parameters<Ui['Chip']>[0]): JSX.Element {
  return (
    <button
      type="button"
      class={`chip mod-chip-btn${p.on === true ? ' chip-on' : ''}`}
      aria-pressed={p.on}
      // Keeps the keyboard up on a phone: the message box keeps the focus.
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => {
        haptic('light');
        p.onClick?.();
      }}
    >
      {p.icon !== undefined && <Icon name={p.icon} size={13} stroke={2.2} />}
      <span class="chip-text">{p.label}</span>
    </button>
  );
}

function ModSection(p: Parameters<Ui['Section']>[0]): JSX.Element {
  return (
    <section class="section mod-section">
      {p.title !== undefined && <h2 class="section-head">{p.title}</h2>}
      <div class="list">{kids(p)}</div>
      {p.footnote !== undefined && <p class="footnote">{p.footnote as ComponentChildren}</p>}
    </section>
  );
}

function CellIcon({ name }: { name: string | undefined }): JSX.Element | null {
  if (name === undefined) return null;
  return (
    <span class="cell-icon">
      <Icon name={name} size={17} stroke={2} />
    </span>
  );
}

function ModRow(p: Parameters<Ui['Row']>[0]): JSX.Element {
  const main = (
    <span class="cell-main">
      <span class="cell-title">{p.title}</span>
      {p.subtitle !== undefined && <span class="cell-sub">{p.subtitle}</span>}
    </span>
  );
  if (p.onClick === undefined)
    return (
      <div class="cell static">
        <CellIcon name={p.icon} />
        {main}
        {p.value !== undefined && <span class="cell-value">{p.value}</span>}
      </div>
    );
  return (
    <button
      type="button"
      class={`cell${p.destructive === true ? ' destructive' : ''}`}
      onClick={() => {
        haptic('light');
        p.onClick?.();
      }}
    >
      <CellIcon name={p.icon} />
      {main}
      {p.value !== undefined && <span class="cell-value">{p.value}</span>}
      {p.destructive !== true && <Icon name="forward" size={15} stroke={2.4} class="cell-chev" />}
    </button>
  );
}

function ModSwitchRow(p: Parameters<Ui['SwitchRow']>[0]): JSX.Element {
  return (
    <label class="cell">
      <CellIcon name={p.icon} />
      <span class="cell-main">
        <span class="cell-title">{p.title}</span>
        {p.subtitle !== undefined && <span class="cell-sub">{p.subtitle}</span>}
      </span>
      <input
        type="checkbox"
        class="switch"
        checked={p.checked}
        disabled={p.disabled}
        onChange={(e) => {
          haptic('light');
          p.onChange(e.currentTarget.checked);
        }}
      />
    </label>
  );
}

function ModEmpty(p: Parameters<Ui['Empty']>[0]): JSX.Element {
  return (
    <div class="mod-empty">
      {p.icon !== undefined && (
        <span class="mod-empty-icon">
          <Icon name={p.icon} size={30} stroke={1.8} />
        </span>
      )}
      <h3>{p.title}</h3>
      {p.text !== undefined && <p>{p.text}</p>}
      {kids(p)}
    </div>
  );
}

/** The chat's renderers (ui/mod-views.tsx), loaded with the first one a mod draws; plain text until then. */
const views = (): Promise<ModViews> => import('./mod-views').then((m) => m.default);
type P<K extends keyof ModViews> = Parameters<Ui[K]>[0];
const ModCode = lazy<P<'Code'>>(
  () => views().then((v) => ({ default: v.Code })),
  (p) => <pre class="mod-plain">{p.code}</pre>,
);
const ModDiff = lazy<P<'Diff'>>(
  () => views().then((v) => ({ default: v.Diff })),
  (p) => <pre class="mod-plain">{p.patch}</pre>,
);
const ModOutput = lazy<P<'Output'>>(
  () => views().then((v) => ({ default: v.Output })),
  (p) => <pre class="mod-plain">{p.text}</pre>,
);
const ModMarkdown = lazy<P<'Markdown'>>(
  () => views().then((v) => ({ default: v.Markdown })),
  (p) => <p class="mod-plain">{p.text}</p>,
);
const ModImages = lazy<P<'Images'>>(
  () => views().then((v) => ({ default: v.Images })),
  () => null,
);

/** `wandr.ui` for a mod: the app's components, and its sheets, alerts and toasts. */
export function modUi(mod: string, gen: number): Ui {
  return {
    Button: ModButton,
    HeaderButton: ModHeaderButton,
    Chip: ModChip,
    Section: ModSection,
    Row: ModRow,
    SwitchRow: ModSwitchRow,
    Icon: ({ name, size }) => <Icon name={name} size={size ?? 20} />,
    Glyph: ({ monogram, icon, size }) => <ModGlyph icon={icon} monogram={monogram} size={size ?? 30} />,
    Spinner: ({ size }) => <Spinner size={size ?? 16} />,
    Empty: ModEmpty,
    Code: (p) => <ModCode {...p} />,
    Diff: (p) => <ModDiff {...p} />,
    Output: (p) => <ModOutput {...p} />,
    Markdown: (p) => <ModMarkdown {...p} />,
    Images: (p) => <ModImages {...p} />,
    sheet(content, options = {}) {
      return openSheet(
        (close) => (
          <div class="mod-sheet" data-mod={mod}>
            <div class="sheet-head">
              <span class="glass-btn glass-circle ghost" />
              <h2>{options.title ?? ''}</h2>
              <GlassButton icon="close" label="Close" onClick={close} />
            </div>
            <div class="sheet-scroll">
              <ModBoundary mod={mod} gen={gen} what="sheet" broken>
                {/* oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a mod's component */}
                {h(content as unknown as ModComponent, { close })}
              </ModBoundary>
            </div>
          </div>
        ),
        { large: options.large === true, ...(options.title === undefined ? {} : { label: options.title }) },
      );
    },
    confirm: (o) =>
      alertDialog({
        title: o.title,
        confirm: o.confirm,
        ...(o.message === undefined ? {} : { message: o.message }),
        ...(o.destructive === undefined ? {} : { destructive: o.destructive }),
      }),
    toast: (text, icon) => toast(text, icon),
  };
}

/** In place of a mod's view that threw. */
export function Broken({ error, retry }: { error: unknown; retry?: () => void }): JSX.Element {
  return (
    <div class="mod-empty" data-testid="mod-broken">
      <span class="mod-empty-icon">
        <Icon name="warn" size={30} stroke={1.8} />
      </span>
      <h3>This stopped working</h3>
      <p>{error instanceof Error ? error.message : String(error)}</p>
      {retry !== undefined && (
        <button type="button" class="btn btn-secondary btn-sm" onClick={retry}>
          Try Again
        </button>
      )}
    </div>
  );
}
