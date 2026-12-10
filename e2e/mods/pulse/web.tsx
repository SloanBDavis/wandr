/**
 * Pulse in the app: a line at the foot of the sidebar that counts the pulses
 * the computer sends (daemon.ts), for as long as it listens.
 */
import type { WandrWeb } from '@wandr/mod-api';
import type { Pulse } from './daemon.ts';

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function activate(wandr: WandrWeb): void {
  const { ui, useEffect, useState } = wandr;

  wandr.slot('sidebar.footer', () => {
    const [heard, setHeard] = useState(0);
    const [last, setLast] = useState<number | undefined>(undefined);
    const [listening, setListening] = useState(true);
    useEffect(() => {
      if (!listening) return undefined;
      // What `on` returns stops it: when the line goes, or stops listening.
      return wandr.on<Pulse>('pulse', (pulse) => {
        setHeard((h) => h + 1);
        setLast(pulse.n);
      });
    }, [listening]);
    return (
      <div data-testid="pulse" data-heard={heard}>
        <ui.Row
          icon="bolt"
          title="Pulse the computer"
          subtitle={`Heard ${heard}${last === undefined ? '' : `, the last #${last}`}`}
          onClick={() => void wandr.call('pulse')}
        />
        <ui.Row
          icon="bell"
          title={listening ? 'Stop listening' : 'Listen'}
          onClick={() => setListening((l) => !l)}
        />
        <ui.Row
          icon="warn"
          title="Pulse too much"
          onClick={() => void wandr.call('too-much').catch((err: unknown) => ui.toast(message(err), 'warn'))}
        />
      </div>
    );
  });
}
