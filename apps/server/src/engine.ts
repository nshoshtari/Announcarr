/**
 * Pure lifecycle logic: no I/O, no clocks, no database. Everything the poller
 * needs to decide "may this torrent be cleaned up yet?" lives here so it can be
 * tested exhaustively.
 *
 * IMPORTANT LIMITATION: the qBittorrent Web API cannot tell us whether the
 * tracker has credited our statistics. A tracker status of "Working" and an
 * announce countdown that resets are *evidence*, not proof (a reset can also
 * come from a manual reannounce, a restart, or a failed announce that is
 * being retried). This module therefore only ever claims that an announce was
 * "observed", requires a confirming observation, and adds a user-configurable
 * grace period on top.
 */

export type LifecycleState = 'SEEDING' | 'AWAITING_ANNOUNCE' | 'ANNOUNCE_OBSERVED' | 'READY' | 'COMPLETED' | 'BLOCKED';
export type CleanupAction = 'stop' | 'remove' | 'remove_with_files';

/** qBittorrent states in which a torrent is really announcing to its trackers. */
export const ACTIVE_STATES: ReadonlySet<string> = new Set(['uploading', 'stalledUP', 'forcedUP']);

/** Tolerance (seconds) for clock skew and request latency between observations. */
export const COUNTDOWN_TOLERANCE_SECONDS = 10;

export interface RuleConfig {
  id: number;
  /** The client this rule belongs to. A rule only ever applies to that client's torrents. */
  clientId: number;
  name: string;
  hosts: string[];
  minRatio: number;
  minSeedSeconds: number;
  graceSeconds: number;
  action: CleanupAction;
  enabled: boolean;
  /** If set, a torrent that has seeded this long is removed with its files regardless of announce evidence. */
  hardLimitSeconds: number | null;
  /** If set, while the client has less free space than this, held (added-paused) torrents matching this rule are removed instead of started. */
  diskGuardBytes: number | null;
}

export type RuleMatch =
  | { kind: 'none' }
  | { kind: 'match'; rule: RuleConfig }
  | { kind: 'ambiguous'; ruleNames: string[] };

/** Match by exact, parsed hostname. Never by substring. */
export function matchRule(rules: RuleConfig[], trackerHosts: string[]): RuleMatch {
  const hosts = new Set(trackerHosts.map((h) => h.toLowerCase()));
  const matched = rules.filter((r) => r.enabled && r.hosts.some((h) => hosts.has(h.toLowerCase())));
  if (matched.length === 0) return { kind: 'none' };
  if (matched.length === 1) return { kind: 'match', rule: matched[0]! };
  return { kind: 'ambiguous', ruleNames: matched.map((r) => r.name) };
}

export interface Evidence {
  /** Time and countdown of the previous healthy, active observation. */
  lastAt: number | null;
  lastCountdown: number | null;
  /** When an announce-consistent countdown reset was first observed after eligibility. */
  announceSeenAt: number | null;
  announceSeenCountdown: number | null;
  /** Healthy observations after the announce was seen, with the countdown running down normally. */
  confirmations: number;
  /** Last noteworthy thing, e.g. a reset that was deliberately not counted. */
  note: string | null;
}

export const emptyEvidence = (): Evidence => ({
  lastAt: null,
  lastCountdown: null,
  announceSeenAt: null,
  announceSeenCountdown: null,
  confirmations: 0,
  note: null,
});

export interface EligibilitySnapshot {
  at: number;
  reason: string;
  ratio: number;
  seedingSeconds: number;
  countdownSeconds: number | null;
  trackerStatus: string;
}

export interface Tracking {
  state: Exclude<LifecycleState, 'COMPLETED'>;
  /** Human-readable explanation of the current state. */
  reason: string;
  blockedReason: string | null;
  eligibility: EligibilitySnapshot | null;
  evidence: Evidence;
}

export interface TrackerHealth {
  healthy: boolean;
  /** Short status label, e.g. "working". */
  status: string;
  problem?: string;
}

export interface Observation {
  now: number;
  complete: boolean;
  /** True if the torrent is in a state in which it announces. */
  active: boolean;
  torrentState: string;
  ratio: number;
  seedingSeconds: number;
  countdownSeconds: number | null;
  tracker: TrackerHealth;
}

export interface EvaluateOptions {
  /** Observations further apart than this break continuity (missed polls, restarts). */
  maxGapMs: number;
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

const fmtRatio = (r: number) => r.toFixed(2);

const ERROR_WORDS = /error|fail|unregistered|not registered|banned|invalid|unauthori[sz]ed|not found|warning|timed? ?out/i;

/** Decide whether a tracker entry looks healthy. Conservative by design. */
export function assessTracker(status: string, message: string): TrackerHealth {
  if (status !== 'working') return { healthy: false, status, problem: `Tracker status is "${status.replace('_', ' ')}"` };
  if (ERROR_WORDS.test(message)) return { healthy: false, status, problem: `Tracker reported: ${message}` };
  return { healthy: true, status };
}

/**
 * Compute the next lifecycle state of a managed torrent. `prev` is the
 * persisted tracking record (null the first time a torrent is seen).
 */
export function evaluate(prev: Tracking | null, obs: Observation, rule: RuleConfig, opts: EvaluateOptions): Tracking {
  if (!obs.complete) {
    return seeding('Not fully downloaded yet.');
  }

  const ratioMet = obs.ratio >= rule.minRatio;
  const timeMet = obs.seedingSeconds >= rule.minSeedSeconds;
  if (!ratioMet && !timeMet) {
    return seeding(
      `Requirements not met: ratio ${fmtRatio(obs.ratio)} of ${fmtRatio(rule.minRatio)}, ` +
        `seeding ${formatDuration(obs.seedingSeconds)} of ${formatDuration(rule.minSeedSeconds)} (either is enough).`,
    );
  }

  const eligibility: EligibilitySnapshot =
    prev?.eligibility ?? {
      at: obs.now,
      reason: [
        ratioMet ? `ratio ${fmtRatio(obs.ratio)} ≥ ${fmtRatio(rule.minRatio)}` : null,
        timeMet ? `seeding time ${formatDuration(obs.seedingSeconds)} ≥ ${formatDuration(rule.minSeedSeconds)}` : null,
      ]
        .filter(Boolean)
        .join(' and '),
      ratio: obs.ratio,
      seedingSeconds: obs.seedingSeconds,
      countdownSeconds: obs.countdownSeconds,
      trackerStatus: obs.tracker.status,
    };
  const eligibleSince = `Eligible locally (${eligibility.reason}).`;
  const prevEvidence = prev?.eligibility ? prev.evidence : emptyEvidence();

  // Once a scheduled announce has been observed, the torrent is no longer "awaiting" one:
  // it is confirming and waiting out the grace period.
  const awaiting = (evidence: Evidence, detail: string): Tracking => ({
    state: evidence.announceSeenAt !== null ? 'ANNOUNCE_OBSERVED' : 'AWAITING_ANNOUNCE',
    reason: `${eligibleSince} ${detail}`,
    blockedReason: null,
    eligibility,
    evidence,
  });
  const blocked = (evidence: Evidence, why: string): Tracking => ({
    state: 'BLOCKED',
    reason: `${eligibleSince} Cleanup is blocked.`,
    blockedReason: why,
    eligibility,
    evidence,
  });

  if (!obs.active) {
    // Not announcing (stopped, queued, checking, errored): any continuity is broken.
    return awaiting(emptyEvidence(), `Not actively seeding (${obs.torrentState}); announce observation is paused.`);
  }
  if (!obs.tracker.healthy) {
    // Never clean up on the back of an unhealthy tracker; require fresh evidence afterwards.
    return blocked(emptyEvidence(), obs.tracker.problem ?? 'Tracker is not healthy.');
  }
  if (obs.countdownSeconds === null) {
    return blocked(emptyEvidence(), 'The client did not report an announce countdown, so announces cannot be observed.');
  }

  const c1 = obs.countdownSeconds;
  const e: Evidence = { ...prevEvidence };
  const first = e.lastAt === null || e.lastCountdown === null;
  const clockWentBack = !first && obs.now < e.lastAt!;
  const gap = !first && obs.now - e.lastAt! > opts.maxGapMs;

  if (first || clockWentBack || gap) {
    // Continuity is broken; start a new baseline. An announce already observed
    // stays valid, but it still needs a fresh confirming observation.
    const kept = e.announceSeenAt !== null;
    const next: Evidence = {
      ...e,
      lastAt: obs.now,
      lastCountdown: c1,
      confirmations: kept ? 0 : e.confirmations,
      note: first ? null : 'Observation gap (missed polls or restart); a new baseline was taken.',
    };
    if (!kept) {
      next.announceSeenAt = null;
      next.announceSeenCountdown = null;
    }
    return awaiting(next, announceDetail(next, rule, obs.now, c1));
  }

  const elapsed = (obs.now - e.lastAt!) / 1000;
  const c0 = e.lastCountdown!;
  const wrapExpected = c0 <= elapsed + COUNTDOWN_TOLERANCE_SECONDS;
  const increased = c1 > Math.max(0, c0 - elapsed) + COUNTDOWN_TOLERANCE_SECONDS;

  if (increased) {
    if (wrapExpected) {
      if (e.announceSeenAt === null) {
        e.announceSeenAt = obs.now;
        e.announceSeenCountdown = c1;
        e.confirmations = 0;
        e.note = null;
      }
    } else if (e.announceSeenAt === null) {
      e.note = `Announce countdown reset at an unexpected time (${formatDuration(c0)} remained, now ${formatDuration(c1)}). ` +
        'This can be a manual reannounce or a client restart, so it was not counted as evidence.';
    }
  } else if (e.announceSeenAt !== null && obs.now > e.announceSeenAt) {
    e.confirmations += 1;
  }
  e.lastAt = obs.now;
  e.lastCountdown = c1;

  if (e.announceSeenAt !== null && e.confirmations >= 1 && obs.now >= e.announceSeenAt + rule.graceSeconds * 1000) {
    return {
      state: 'READY',
      reason:
        `${eligibleSince} A scheduled announce was observed after eligibility, with the tracker reporting Working, ` +
        `and the grace period (${formatDuration(rule.graceSeconds)}) has passed. ` +
        'Tracker-side crediting cannot be verified through the client API.',
      blockedReason: null,
      eligibility,
      evidence: e,
    };
  }
  return awaiting(e, announceDetail(e, rule, obs.now, c1));
}

function announceDetail(e: Evidence, rule: RuleConfig, now: number, countdown: number): string {
  const note = e.note ? ` ${e.note}` : '';
  if (e.announceSeenAt === null) {
    return `Next announce in ${formatDuration(countdown)}; no announce has been observed since eligibility.${note}`;
  }
  if (e.confirmations < 1) {
    return `An announce was observed; waiting for a confirming observation.${note}`;
  }
  const remaining = (e.announceSeenAt + rule.graceSeconds * 1000 - now) / 1000;
  return `An announce was observed; grace period ends in ${formatDuration(remaining)}.${note}`;
}

function seeding(reason: string): Tracking {
  return { state: 'SEEDING', reason, blockedReason: null, eligibility: null, evidence: emptyEvidence() };
}

/** Effective ratio: the lower of the client's ratio and uploaded/size, so partial-download accounting cannot inflate it. */
export function effectiveRatio(t: { ratio: number; uploaded: number; size: number }): number {
  if (t.size > 0) return Math.min(t.ratio, t.uploaded / t.size);
  return t.ratio;
}

export function isComplete(t: { progress: number; amountLeft: number | null }): boolean {
  return t.progress >= 1 && (t.amountLeft === null || t.amountLeft === 0);
}
