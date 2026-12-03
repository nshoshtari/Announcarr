import { formatDuration, type CleanupAction, type EligibilitySnapshot, type Evidence, type LifecycleState } from './engine.js';

export type StepStatus = 'done' | 'current' | 'pending' | 'failed';

export interface ChecklistStep {
  id: 'requirement' | 'blockers' | 'announce' | 'confirmation' | 'grace' | 'cleanup';
  label: string;
  status: StepStatus;
  detail: string;
  /** A relevant timestamp (ms): when it happened, or when it is expected to. */
  at: number | null;
}

export interface ChecklistInput {
  now: number;
  state: LifecycleState;
  ratio: number | null;
  requiredRatio: number | null;
  seedingSeconds: number | null;
  requiredSeedSeconds: number | null;
  countdownSeconds: number | null;
  /** When countdownSeconds was read (ms), so the expected announce time can be derived. */
  lastObservedAt: number;
  eligibility: EligibilitySnapshot | null;
  evidence: Evidence;
  graceSeconds: number | null;
  blockedReason: string | null;
  action: CleanupAction | null;
  dryRun: boolean;
  dryRunLogged: boolean;
  completedAt: number | null;
  cleanupAttempts: number;
  nextAttemptAt: number | null;
}

const ACTION_TEXT: Record<CleanupAction, string> = {
  stop: 'Stop torrent',
  remove: 'Remove torrent, keep files',
  remove_with_files: 'Remove torrent and delete files',
};

/**
 * Presents the same facts the engine used as an ordered list of steps, for the UI.
 * It only describes state; it never decides anything.
 */
export function buildChecklist(i: ChecklistInput): ChecklistStep[] {
  const e = i.evidence;
  const eligible = i.eligibility !== null;
  const graceMs = (i.graceSeconds ?? 0) * 1000;
  const completed = i.completedAt !== null;
  const confirmed = e.confirmations >= 1;
  const graceEnds = e.announceSeenAt !== null ? e.announceSeenAt + graceMs : null;
  const graceDone = graceEnds !== null && confirmed && i.now >= graceEnds;

  const steps: ChecklistStep[] = [];

  steps.push(
    eligible
      ? { id: 'requirement', label: 'Requirement met', status: 'done', detail: i.eligibility!.reason, at: i.eligibility!.at }
      : {
          id: 'requirement',
          label: 'Requirement met',
          status: 'pending',
          detail:
            i.ratio !== null && i.requiredRatio !== null && i.seedingSeconds !== null && i.requiredSeedSeconds !== null
              ? `Ratio ${i.ratio.toFixed(2)} of ${i.requiredRatio.toFixed(2)}, seeded ${formatDuration(i.seedingSeconds)} of ${formatDuration(i.requiredSeedSeconds)} (either is enough)`
              : 'Not eligible yet',
          at: null,
        },
  );

  if (!eligible) {
    steps.push({ id: 'blockers', label: 'No blockers', status: i.state === 'BLOCKED' ? 'failed' : 'pending', detail: i.blockedReason ?? 'Checked once eligible', at: null });
  } else if (i.state === 'BLOCKED') {
    steps.push({ id: 'blockers', label: 'No blockers', status: 'failed', detail: i.blockedReason ?? 'Cleanup is blocked', at: null });
  } else {
    steps.push({ id: 'blockers', label: 'No blockers', status: 'done', detail: 'Tracker healthy, one matching rule, active seeding', at: null });
  }

  steps.push(
    e.announceSeenAt !== null
      ? { id: 'announce', label: 'Announce observed', status: 'done', detail: 'A scheduled announce was seen after eligibility', at: e.announceSeenAt }
      : {
          id: 'announce',
          label: 'Announce observed',
          status: 'pending',
          detail:
            (eligible && i.countdownSeconds !== null ? 'Next scheduled announce expected' : 'Needs a scheduled announce after the requirement is met') +
            (e.note ? `. ${e.note}` : ''),
          // Absolute time, so the UI can count down live instead of showing a stale number.
          at: eligible && i.countdownSeconds !== null ? i.lastObservedAt + i.countdownSeconds * 1000 : null,
        },
  );

  steps.push(
    confirmed
      ? { id: 'confirmation', label: 'Confirming poll', status: 'done', detail: `${e.confirmations} later poll(s) looked normal`, at: null }
      : {
          id: 'confirmation',
          label: 'Confirming poll',
          status: 'pending',
          detail: e.announceSeenAt !== null ? 'Waiting for the next poll to confirm the tracker is healthy' : 'After the announce is observed',
          at: null,
        },
  );

  steps.push(
    graceDone
      ? { id: 'grace', label: 'Grace period', status: 'done', detail: `${formatDuration(i.graceSeconds ?? 0)} elapsed`, at: graceEnds }
      : {
          id: 'grace',
          label: 'Grace period',
          status: 'pending',
          detail:
            graceEnds !== null
              ? `Ends ${formatDuration(i.graceSeconds ?? 0)} after the observed announce`
              : `${formatDuration(i.graceSeconds ?? 0)}, counted from the observed announce`,
          at: graceEnds,
        },
  );

  const action = i.action ? ACTION_TEXT[i.action] : 'no action (no rule)';
  if (completed) {
    steps.push({ id: 'cleanup', label: 'Cleanup', status: 'done', detail: `${action} — performed`, at: i.completedAt });
  } else if (i.cleanupAttempts > 0) {
    steps.push({ id: 'cleanup', label: 'Cleanup', status: 'failed', detail: `${action} — ${i.cleanupAttempts} failed attempt(s), retrying`, at: i.nextAttemptAt });
  } else if (i.dryRunLogged) {
    steps.push({ id: 'cleanup', label: 'Cleanup', status: 'done', detail: `${action} — dry run: decision recorded, nothing was changed`, at: null });
  } else {
    steps.push({
      id: 'cleanup',
      label: 'Cleanup',
      status: 'pending',
      detail: `${action}${i.dryRun ? ' — dry run is on, nothing will be changed' : ''}`,
      at: null,
    });
  }

  // The first step that is still pending is the one being worked on.
  const firstFailed = steps.findIndex((s) => s.status === 'failed');
  const firstPending = steps.findIndex((s) => s.status === 'pending');
  if (firstPending !== -1 && (firstFailed === -1 || firstPending < firstFailed)) steps[firstPending]!.status = 'current';
  return steps;
}
