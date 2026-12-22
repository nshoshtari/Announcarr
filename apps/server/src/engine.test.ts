import { describe, expect, it } from 'vitest';
import {
  assessTracker,
  effectiveRatio,
  emptyEvidence,
  evaluate,
  isComplete,
  matchRule,
  type Observation,
  type RuleConfig,
  type Tracking,
} from './engine.js';
import { redactMessage, hostOf } from './qbit.js';

const rule: RuleConfig = {
  id: 1,
  clientId: 1,
  name: 'TL',
  hosts: ['tracker.example.org'],
  minRatio: 1,
  minSeedSeconds: 6 * 86400,
  graceSeconds: 0,
  action: 'stop',
  enabled: true,
  hardLimitSeconds: null,
  diskGuardBytes: null,
};
const opts = { maxGapMs: 150_000 };
const T0 = 1_000_000;

const obs = (p: Partial<Observation> = {}): Observation => ({
  now: T0,
  complete: true,
  active: true,
  torrentState: 'stalledUP',
  ratio: 1.04,
  seedingSeconds: 3600,
  countdownSeconds: 3240,
  tracker: { healthy: true, status: 'working' },
  ...p,
});

/** Feed a sequence of (secondsSinceStart, countdown) observations through the engine. */
function run(points: Array<[number, number | null, Partial<Observation>?]>, r = rule): Tracking {
  let t: Tracking | null = null;
  for (const [s, c, extra] of points) t = evaluate(t, obs({ now: T0 + s * 1000, countdownSeconds: c, ...extra }), r, opts);
  return t!;
}

describe('eligibility (OR condition)', () => {
  it('is eligible on ratio alone, before the seeding duration', () => {
    const t = evaluate(null, obs({ ratio: 1.04, seedingSeconds: 1000 }), rule, opts);
    expect(t.eligibility?.reason).toContain('ratio 1.04');
    expect(t.eligibility?.reason).not.toContain('seeding time');
    expect(t.state).toBe('AWAITING_ANNOUNCE');
  });

  it('is eligible on seeding duration alone, before the ratio', () => {
    const t = evaluate(null, obs({ ratio: 0.2, seedingSeconds: 6 * 86400 + 1 }), rule, opts);
    expect(t.eligibility?.reason).toContain('seeding time');
    expect(t.eligibility?.reason).not.toContain('ratio');
    expect(t.state).toBe('AWAITING_ANNOUNCE');
  });

  it('stays SEEDING when neither requirement is met', () => {
    const t = evaluate(null, obs({ ratio: 0.5, seedingSeconds: 1000 }), rule, opts);
    expect(t.state).toBe('SEEDING');
    expect(t.eligibility).toBeNull();
  });

  it('never makes an incomplete torrent eligible', () => {
    const t = evaluate(null, obs({ complete: false, ratio: 5, seedingSeconds: 10 * 86400 }), rule, opts);
    expect(t.state).toBe('SEEDING');
  });

  it('drops eligibility if the rule becomes stricter', () => {
    const first = evaluate(null, obs(), rule, opts);
    const second = evaluate(first, obs({ now: T0 + 60_000 }), { ...rule, minRatio: 2 }, opts);
    expect(second.state).toBe('SEEDING');
    expect(second.eligibility).toBeNull();
  });
});

describe('announce observation', () => {
  it('becomes READY only after a reset, a confirming observation and the grace period', () => {
    const early = run([[0, 3000], [60, 20], [120, 3600]]);
    expect(early.state).toBe('ANNOUNCE_OBSERVED');
    expect(early.evidence.announceSeenAt).not.toBeNull();
    expect(run([[0, 3000], [60, 20], [120, 3600], [180, 3540]]).state).toBe('READY');
  });

  it('honours the additional grace period', () => {
    const g = { ...rule, graceSeconds: 600 };
    const base: Array<[number, number]> = [[0, 3000], [60, 20], [120, 3600]]; // announce seen at t=120
    const steady = (until: number): Array<[number, number]> => {
      const pts: Array<[number, number]> = [];
      for (let s = 180; s <= until; s += 60) pts.push([s, 3600 - (s - 120)]);
      return pts;
    };
    expect(run([...base, ...steady(660)], g).state).toBe('ANNOUNCE_OBSERVED'); // 540s after the announce
    expect(run([...base, ...steady(720)], g).state).toBe('READY'); // 600s after the announce
  });

  it('does not count the eligibility observation itself as evidence', () => {
    const t = run([[0, 3000]]);
    expect(t.evidence.announceSeenAt).toBeNull();
    expect(t.state).toBe('AWAITING_ANNOUNCE');
  });

  it('handles eligibility reached immediately before a scheduled announce', () => {
    // Eligible with 5s until the announce; the announce happens before the next poll.
    const t = run([[0, 5], [60, 1790]]);
    expect(t.evidence.announceSeenAt).not.toBeNull();
    expect(t.state).toBe('ANNOUNCE_OBSERVED'); // still needs the confirming observation
    expect(run([[0, 5], [60, 1790], [120, 1730]]).state).toBe('READY');
  });

  it('ignores a countdown reset that was not due (possible manual reannounce or restart)', () => {
    const t = run([[0, 1800], [30, 3600], [90, 3540], [150, 3480]]);
    expect(t.evidence.announceSeenAt).toBeNull();
    expect(t.evidence.note).toContain('not counted');
    expect(t.state).toBe('AWAITING_ANNOUNCE');
  });

  it('blocks and discards evidence when the tracker reports a failure', () => {
    const t = run([[0, 3000], [60, 20], [120, 3600], [180, 3540, { tracker: { healthy: false, status: 'not_working', problem: 'Tracker reported: connection timed out' } }]]);
    expect(t.state).toBe('BLOCKED');
    expect(t.blockedReason).toContain('timed out');
    expect(t.evidence.announceSeenAt).toBeNull();
  });

  it('requires fresh evidence after a tracker failure', () => {
    const t = run([
      [0, 3000], [60, 20], [120, 3600],
      [180, 3540, { tracker: { healthy: false, status: 'not_working' } }],
      [240, 3480], [300, 3420],
    ]);
    expect(t.state).toBe('AWAITING_ANNOUNCE');
  });

  it('takes a new baseline after an observation gap and does not infer an announce from it', () => {
    // 20s remained, then the app was down for 10 minutes and the countdown looks reset.
    const t = run([[0, 3000], [60, 20], [700, 3000]]);
    expect(t.evidence.announceSeenAt).toBeNull();
    expect(t.evidence.note).toContain('gap');
    expect(t.state).toBe('AWAITING_ANNOUNCE');
  });

  it('keeps an announce observed before a gap but demands a new confirmation', () => {
    const t = run([[0, 3000], [60, 20], [120, 3600], [900, 2800]]);
    expect(t.evidence.announceSeenAt).not.toBeNull();
    expect(t.evidence.confirmations).toBe(0);
    expect(t.state).toBe('ANNOUNCE_OBSERVED');
    expect(run([[0, 3000], [60, 20], [120, 3600], [900, 2800], [960, 2740]]).state).toBe('READY');
  });

  it('pauses observation while the torrent is not actively seeding', () => {
    const t = run([[0, 3000], [60, 20], [120, 3600], [180, 3540, { active: false, torrentState: 'checkingUP' }]]);
    expect(t.state).toBe('AWAITING_ANNOUNCE');
    expect(t.evidence.announceSeenAt).toBeNull();
    expect(t.reason).toContain('checkingUP');
  });

  it('blocks if the client does not report a countdown', () => {
    const t = run([[0, null]]);
    expect(t.state).toBe('BLOCKED');
    expect(t.blockedReason).toContain('countdown');
  });
});

describe('tracker health', () => {
  it('treats anything other than Working as unhealthy', () => {
    expect(assessTracker('working', '').healthy).toBe(true);
    for (const s of ['not_working', 'updating', 'not_contacted', 'disabled']) expect(assessTracker(s, '').healthy).toBe(false);
  });
  it('treats error-like messages as unhealthy even when Working', () => {
    expect(assessTracker('working', 'Unregistered torrent').healthy).toBe(false);
    expect(assessTracker('working', 'Request timed out').healthy).toBe(false);
  });
});

describe('rule matching', () => {
  const other: RuleConfig = { ...rule, id: 2, name: 'Other', hosts: ['tracker.other.net'] };
  it('matches by exact hostname only', () => {
    expect(matchRule([rule], ['tracker.example.org']).kind).toBe('match');
    expect(matchRule([rule], ['evil-tracker.example.org.attacker.net']).kind).toBe('none');
    expect(matchRule([rule], ['example.org']).kind).toBe('none');
  });
  it('is case-insensitive and ignores disabled rules', () => {
    expect(matchRule([rule], ['TRACKER.EXAMPLE.ORG']).kind).toBe('match');
    expect(matchRule([{ ...rule, enabled: false }], ['tracker.example.org']).kind).toBe('none');
  });
  it('reports ambiguity when several rules match', () => {
    expect(matchRule([rule, other], ['tracker.example.org', 'tracker.other.net']).kind).toBe('ambiguous');
    expect(matchRule([rule, { ...other, hosts: ['tracker.example.org'] }], ['tracker.example.org']).kind).toBe('ambiguous');
  });
});

describe('helpers', () => {
  it('uses the lower of reported ratio and uploaded/size', () => {
    expect(effectiveRatio({ ratio: 9999, uploaded: 500, size: 1000 })).toBe(0.5);
    expect(effectiveRatio({ ratio: 0.8, uploaded: 1000, size: 1000 })).toBe(0.8);
  });
  it('requires full progress', () => {
    expect(isComplete({ progress: 1, amountLeft: 0 })).toBe(true);
    expect(isComplete({ progress: 0.999, amountLeft: 5 })).toBe(false);
    expect(isComplete({ progress: 1, amountLeft: 5 })).toBe(false);
  });
  it('redacts passkeys and URLs from tracker messages', () => {
    const m = redactMessage('bad key https://tracker.example.org/a1b2c3d4e5f6a7b8c9d0e1f2/announce and 0123456789abcdef0123456789abcdef');
    expect(m).not.toContain('a1b2c3d4');
    expect(m).not.toContain('0123456789abcdef');
  });
  it('extracts hostnames and ignores pseudo trackers', () => {
    expect(hostOf('https://Tracker.Example.org:443/PASSKEY/announce')).toBe('tracker.example.org');
    expect(hostOf('** [DHT] **')).toBeNull();
    expect(hostOf('not a url')).toBeNull();
  });
  it('starts with empty evidence', () => expect(emptyEvidence().announceSeenAt).toBeNull());
});
