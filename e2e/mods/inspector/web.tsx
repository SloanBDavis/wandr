/**
 * API 1.2 in the app: a chat's live status and model (in its header), a tool
 * call's detail, images and stop (Kit Echo's Lint and Serve calls, see
 * e2e/mods/kit-echo), drawn with the app's own renderers (`ui.Code`, `Diff`,
 * `Output`, `Markdown`, `Images`).
 */
import type { ToolView, WandrWeb } from '@wandr/mod-api';

const configOf = (input: unknown): string =>
  typeof input === 'object' && input !== null && 'config' in input && typeof input.config === 'string'
    ? input.config
    : '';

export function activate(wandr: WandrWeb): void {
  const { ui } = wandr;

  wandr.slot('chat.actions', ({ chat }) => (
    <span
      data-testid="inspector-chat"
      data-status={chat.status}
      data-model={chat.model ?? ''}
      style={{ font: '500 12px var(--font)', color: 'var(--label-2)' }}
    >
      {chat.status}
    </span>
  ));

  // oxlint-disable-next-line unicorn/consistent-function-scoping -- its JSX draws wandr.ui's components
  function LintView(view: ToolView) {
    return (
      <div
        data-testid="inspector-lint"
        data-detail={view.detail?.type ?? ''}
        data-images={String(view.images.length)}
        data-stoppable={String(view.stoppable)}
      >
        <ui.Markdown text={`**Lint** of \`${view.title}\``} />
        <ui.Code code={configOf(view.input)} language="json" />
        {view.detail?.type === 'diff' && <ui.Diff patch={view.detail.patch} />}
        {view.output !== undefined && <ui.Output text={view.output} />}
        <ui.Images images={view.images} />
      </div>
    );
  }

  // oxlint-disable-next-line unicorn/consistent-function-scoping -- see above
  function ServeView(view: ToolView) {
    return (
      <div
        data-testid="inspector-serve"
        data-status={view.status}
        data-background={String(view.background)}
        data-stoppable={String(view.stoppable)}
      >
        <ui.Output text={view.output ?? ''} />
        {view.stoppable && (
          <ui.Button
            size="small"
            icon="stop"
            onClick={() => void view.stop().catch((err: unknown) => ui.toast(String(err), 'warn'))}
          >
            Stop the server
          </ui.Button>
        )}
      </div>
    );
  }

  wandr.renderTool('Lint', LintView);
  wandr.renderTool('Serve', ServeView);
}
