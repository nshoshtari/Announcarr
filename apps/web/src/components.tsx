import type { ReactNode } from 'react';
import { STATE_LABEL } from './format';

export const StateBadge = ({ state }: { state: string }) => (
  <span className={`badge state-${state.toLowerCase()}`}>{STATE_LABEL[state] ?? state}</span>
);

export const Health = ({ state }: { state: string }) => (
  <span className={`dot dot-${state}`} title={state}>
    {state === 'ok' ? 'Connected' : state === 'error' ? 'Unreachable' : state === 'disabled' ? 'Disabled' : 'Unknown'}
  </span>
);

export const ErrorNote = ({ error }: { error?: string }) => (error ? <p className="note error" role="alert">{error}</p> : null);

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="pagehead">
      <h2>{title}</h2>
      <div className="actions">{children}</div>
    </div>
  );
}

export const LIMITATION =
  'Announcarr cannot verify that a tracker has credited your statistics: qBittorrent does not expose that. “Ready” means an announce consistent with the schedule was observed after eligibility while the tracker reported Working, plus your grace period.';
