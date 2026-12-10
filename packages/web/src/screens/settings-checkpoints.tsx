import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { client } from '../lib/client';
import { host } from '../lib/state';
import { haptic } from '../lib/util';
import { Icon, Spinner } from '../ui/icons';

/** The host takes the setting and answers with its settings, which its info takes on. */
async function setCheckpoints(on: boolean): Promise<void> {
  const settings = await client.rpc({ t: 'settings.set', settings: { checkpoints: on } });
  const h = host.peek();
  if (h) host.value = { ...h, settings };
}

/**
 * Snapshots of a chat's repository around each turn (what "Changes" shows for a
 * turn): on by default, off for a repository where even a quick look at every
 * file costs too much. A setting of the computer, the same for every phone.
 */
export function CheckpointsSection({ on }: { on: boolean }): JSX.Element {
  const [busy, setBusy] = useState(false);
  // What the switch shows while the host works on it; back to the host's answer after.
  const [want, setWant] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <section class="section" data-testid="settings-checkpoints">
      <h2 class="section-head">Changes</h2>
      <div class="list">
        <label class="cell">
          <span class="cell-icon">
            <Icon name="diff" size={18} stroke={2.1} />
          </span>
          <span class="cell-main cell-title">What each turn changed</span>
          {busy && <Spinner size={16} />}
          <input
            type="checkbox"
            class="switch"
            checked={want ?? on}
            disabled={busy}
            data-testid="checkpoints-toggle"
            onChange={(e) => {
              const next = e.currentTarget.checked;
              haptic('light');
              setBusy(true);
              setWant(next);
              setError(null);
              setCheckpoints(next)
                .catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : 'Could not change it');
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
        <p class="footnote error" role="alert" data-testid="checkpoints-error">
          {error}
        </p>
      )}
      <p class="footnote">
        Before and after each turn, wandr takes a snapshot of the chat's git repository, so you can see what
        the turn changed. Your branch, index and stash are left alone. Switch it off if a repository is so big
        that this slows the start of a turn.
      </p>
    </section>
  );
}
