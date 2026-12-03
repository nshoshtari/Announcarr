import { describe, expect, it } from 'vitest';
import { buildChecklist, type ChecklistInput } from './checklist.js';
import { emptyEvidence } from './engine.js';

const NOW = 2_000_000_000_000;
const elig = { at: NOW - 1_000_000, reason: 'ratio 1.05 ≥ 1.00', ratio: 1.05, seedingSeconds: 4000, countdownSeconds: 700, trackerStatus: 'working' };

const base = (p: Partial<ChecklistInput> = {}): ChecklistInput => ({
  now: NOW,
  state: 'AWAITING_ANNOUNCE',
  ratio: 1.05,
  requiredRatio: 1,
  seedingSeconds: 4000,
  requiredSeedSeconds: 518400,
  countdownSeconds: 600,
  lastObservedAt: NOW - 10_000,
  eligibility: elig,
  evidence: emptyEvidence(),
  graceSeconds: 600,
  blockedReason: null,
  action: 'stop',
  dryRun: true,
  dryRunLogged: false,
  completedAt: null,
  cleanupAttempts: 0,
  nextAttemptAt: null,
  ...p,
});
const status = (i: ChecklistInput) => buildChecklist(i).map((s) => `${s.id}:${s.status}`);

describe('buildChecklist', () => {
  it('not eligible: only the first step is current', () => {
    expect(status(base({ eligibility: null, state: 'SEEDING', ratio: 0.4 }))).toEqual([
      'requirement:current', 'blockers:pending', 'announce:pending', 'confirmation:pending', 'grace:pending', 'cleanup:pending',
    ]);
  });

  it('eligible, waiting for an announce', () => {
    const steps = buildChecklist(base());
    expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'current', 'pending', 'pending', 'pending']);
    expect(steps[2]!.detail).toContain('expected');
    expect(steps[2]!.at).toBe(NOW - 10_000 + 600_000); // an absolute time, not a stale "N seconds"
  });

  it('announce seen, waiting for the confirming poll (grace already running)', () => {
    const seen = NOW - 60_000;
    const steps = buildChecklist(base({ evidence: { ...emptyEvidence(), announceSeenAt: seen, confirmations: 0 } }));
    expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'done', 'current', 'pending', 'pending']);
    expect(steps[4]!.at).toBe(seen + 600_000); // grace end is already known
  });

  it('confirmed, inside the grace period', () => {
    const seen = NOW - 60_000;
    const steps = buildChecklist(base({ evidence: { ...emptyEvidence(), announceSeenAt: seen, confirmations: 2 } }));
    expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'done', 'done', 'current', 'pending']);
    expect(steps[4]!.detail).toContain('after the observed announce');
    expect(steps[4]!.detail).not.toMatch(/from now/);
  });

  it('ready: grace done, cleanup pending and explains dry-run', () => {
    const seen = NOW - 700_000;
    const steps = buildChecklist(base({ state: 'READY', evidence: { ...emptyEvidence(), announceSeenAt: seen, confirmations: 3 } }));
    expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'current']);
    expect(steps[5]!.detail).toContain('dry run is on');
  });

  it('dry-run decision recorded, then completed', () => {
    const ev = { ...emptyEvidence(), announceSeenAt: NOW - 700_000, confirmations: 3 };
    expect(buildChecklist(base({ state: 'READY', evidence: ev, dryRunLogged: true })).at(-1)).toMatchObject({ status: 'done', detail: expect.stringContaining('nothing was changed') });
    expect(buildChecklist(base({ state: 'COMPLETED', evidence: ev, completedAt: NOW - 5 })).at(-1)).toMatchObject({ status: 'done', at: NOW - 5 });
  });

  it('blocked shows the reason as a failed step and does not mark later steps current', () => {
    const steps = buildChecklist(base({ state: 'BLOCKED', blockedReason: 'The tracker currently in use is not covered by the matching rule.' }));
    expect(steps[1]).toMatchObject({ id: 'blockers', status: 'failed', detail: expect.stringContaining('not covered') });
    expect(steps.some((s) => s.status === 'current')).toBe(false);
  });

  it('failed cleanup is shown with its retry time', () => {
    const ev = { ...emptyEvidence(), announceSeenAt: NOW - 700_000, confirmations: 3 };
    expect(buildChecklist(base({ state: 'READY', evidence: ev, cleanupAttempts: 2, nextAttemptAt: NOW + 1000 })).at(-1)).toMatchObject({ status: 'failed', at: NOW + 1000 });
  });
});
