import { DISK_GUARD_SUFFIX, HARD_LIMIT_SUFFIX, MANUAL_RULE_NAME, type Poller } from './poller.js';
import type { Store } from './store.js';

export const RANGES = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, '90d': 90 * 86_400_000 } as const;
export type Range = keyof typeof RANGES;

const BUCKET_MS: Record<Range, number> = { '24h': 3_600_000, '7d': 6 * 3_600_000, '30d': 86_400_000, '90d': 86_400_000 };

const STATE_KEYS = ['seeding', 'awaiting', 'observed', 'ready', 'blocked', 'completed'] as const;
type StateCounts = Record<(typeof STATE_KEYS)[number], number>;
const zeroStates = (): StateCounts => ({ seeding: 0, awaiting: 0, observed: 0, ready: 0, blocked: 0, completed: 0 });

export interface Bucket { label: string; count: number }
export interface Breakdown { key: string; removed: number; stopped: number; failed: number; bytesFreed: number; avgSeedSeconds: number | null }

export interface Metrics {
  range: Range;
  /** The client these figures are limited to, or null for all clients. */
  clientId: number | null;
  /** Every client, for the selector (unaffected by the filter). */
  clientOptions: Array<{ id: number; name: string }>;
  since: number;
  now: number;
  bucketMs: number;
  current: {
    states: StateCounts;
    clients: Array<{ id: number; name: string; state: string; torrentCount: number | null; lastSuccessAt: number | null; states: StateCounts; freeBytes: number | null }>;
    lastPollCompletedAt: number | null;
    lastPollDurationMs: number | null;
    /** Sizes of torrents that have a delete-files rule, by lifecycle state: space that will be freed (or is held up). */
    waitingBytes: { awaiting: number; observed: number; ready: number; blocked: number };
    /** Why torrents are blocked right now, most common first. */
    blocked: Bucket[];
    /** Torrents whose cleanup has failed at least once and is waiting to retry. */
    pendingRetry: number;
    /** Disk space guards that are tripped right now. */
    guards: Array<{ ruleId: number; ruleName: string; clientName: string; trippedAt: number; thresholdBytes: number }>;
  };
  cleanup: {
    totals: { removed: number; removedWithFiles: number; stopped: number; manual: number; hardLimit: number; diskGuard: number; failed: number; dryRun: number; bytesFreed: number };
    series: Array<{ t: number; removed: number; stopped: number; failed: number; bytesFreed: number }>;
    /** Total uploaded by torrents at the moment they were removed. */
    uploadedBytes: number;
    /** Hours-scale delay between becoming eligible and the automatic cleanup. */
    timeToCleanup: { samples: number; medianSeconds: number | null; avgSeconds: number | null; buckets: Bucket[] };
    /** How far past its requirement each torrent was when cleaned up (best of ratio and time multiples). */
    overSeeding: { samples: number; medianRatioMultiple: number | null; medianTimeMultiple: number | null; buckets: Bucket[] };
    finalRatio: Bucket[];
    byTracker: Breakdown[];
    byRule: Breakdown[];
    failures: { byError: Bucket[]; retriedThenSucceeded: number };
  };
  lifecycle: {
    announcesObserved: number;
    resetsRejected: number;
    gapResets: number;
    trackerBlocks: number;
    revalidationVetoes: number;
    heldReleased: number;
  };
  trends: {
    states: Array<{ t: number } & StateCounts>;
    pollMs: Array<{ t: number; avg: number }>;
    freeBytes: Array<{ t: number; bytes: number }>;
    uptime: Array<{ clientId: number; name: string; samples: number; uptimePct: number | null }>;
  };
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : null);
const round = (n: number | null, d = 2): number | null => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);

/** Counts values into `[upper bound, label]` bins (ascending); values at or above the last bound go in the final bin. */
function histogram(values: number[], bins: Array<[number, string]>, overflow: string): Bucket[] {
  const out: Bucket[] = [...bins.map(([, label]) => ({ label, count: 0 })), { label: overflow, count: 0 }];
  for (const v of values) {
    const i = bins.findIndex(([upper]) => v < upper);
    out[i === -1 ? bins.length : i]!.count++;
  }
  return out;
}

const topN = (m: Map<string, number>, n = 8): Bucket[] =>
  [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([label, count]) => ({ label, count }));

/** Groups the many blocked-reason texts into stable categories. */
export function blockedCategory(reason: string | null): string {
  const r = reason ?? '';
  if (/more than one rule|Ambiguous/i.test(r)) return 'Ambiguous rules';
  if (/not covered by the matching rule/i.test(r)) return 'Tracker host not covered by the rule';
  if (/did not report an announce countdown/i.test(r)) return 'Client reports no announce countdown';
  if (/file deletion is not enabled/i.test(r)) return 'File deletion not enabled in Settings';
  if (/include category or tag/i.test(r)) return 'Deleting files needs an include category or tag';
  if (/tracker/i.test(r)) return 'Tracker unhealthy or unreachable';
  return 'Other';
}

const HOUR = 3600;
const bucketOf = (at: number, ms: number) => Math.floor(at / ms) * ms;

export function buildMetrics(store: Store, poller: Poller, range: Range, now: number, clientId: number | null = null): Metrics {
  const bucketMs = BUCKET_MS[range];
  const since = now - RANGES[range];
  const allClients = store.listClients();
  const clients = clientId === null ? allClients : allClients.filter((c) => c.id === clientId);
  const tracked = clientId === null ? store.listTracked() : store.listTracked(clientId);

  // ---- current ----
  const statesFor = (rows: typeof tracked): StateCounts => {
    const c = zeroStates();
    for (const r of rows) {
      const key = { SEEDING: 'seeding', AWAITING_ANNOUNCE: 'awaiting', ANNOUNCE_OBSERVED: 'observed', READY: 'ready', BLOCKED: 'blocked', COMPLETED: 'completed' }[r.state] as keyof StateCounts | undefined;
      if (key) c[key]++;
    }
    return c;
  };
  const current: Metrics['current'] = {
    states: statesFor(tracked),
    clients: clients.map((c) => {
      const st = poller.getClientStatus(c.id);
      return { id: c.id, name: c.name, state: c.enabled ? (st?.state ?? 'unknown') : 'disabled', torrentCount: st?.torrentCount ?? null, lastSuccessAt: st?.lastSuccessAt ?? null, states: statesFor(tracked.filter((r) => r.clientId === c.id)), freeBytes: null };
    }),
    lastPollCompletedAt: poller.lastPollCompletedAt,
    lastPollDurationMs: poller.lastPollDurationMs,
    waitingBytes: { awaiting: 0, observed: 0, ready: 0, blocked: 0 },
    blocked: [],
    pendingRetry: tracked.filter((r) => r.state !== 'COMPLETED' && r.cleanupAttempts > 0).length,
    guards: store.listGuards().flatMap((g) => {
      const rule = store.listRules().find((r) => r.id === g.ruleId);
      const client = rule && clients.find((c) => c.id === rule.clientId);
      return rule && client && rule.diskGuardBytes !== null ? [{ ruleId: rule.id, ruleName: rule.name, clientName: client.name, trippedAt: g.trippedAt, thresholdBytes: rule.diskGuardBytes }] : [];
    }),
  };
  const blockedCounts = new Map<string, number>();
  for (const r of tracked) {
    if (r.state === 'BLOCKED') blockedCounts.set(blockedCategory(r.blockedReason), (blockedCounts.get(blockedCategory(r.blockedReason)) ?? 0) + 1);
    if (r.action !== 'remove_with_files' || r.sizeBytes === null) continue;
    const key = { AWAITING_ANNOUNCE: 'awaiting', ANNOUNCE_OBSERVED: 'observed', READY: 'ready', BLOCKED: 'blocked' }[r.state as string] as keyof Metrics['current']['waitingBytes'] | undefined;
    if (key) current.waitingBytes[key] += r.sizeBytes;
  }
  current.blocked = topN(blockedCounts, 20);

  // ---- cleanup outcomes (real actions only; dry-run is counted separately) ----
  const totals = { removed: 0, removedWithFiles: 0, stopped: 0, manual: 0, hardLimit: 0, diskGuard: 0, failed: 0, dryRun: 0, bytesFreed: 0 };
  const series = new Map<number, { removed: number; stopped: number; failed: number; bytesFreed: number }>();
  const slot = (t: number) => {
    let s = series.get(t);
    if (!s) series.set(t, (s = { removed: 0, stopped: 0, failed: 0, bytesFreed: 0 }));
    return s;
  };
  for (let t = bucketOf(since, bucketMs); t <= now; t += bucketMs) slot(t);
  let uploadedBytes = 0;
  const cleanupSeconds: number[] = [];
  const ratioMultiples: number[] = [];
  const timeMultiples: number[] = [];
  const bestMultiples: number[] = [];
  const finalRatios: number[] = [];
  const errors = new Map<string, number>();
  const failedHashes = new Set<string>();
  const succeededAfterFailure = new Set<string>();
  const byTracker = new Map<string, { removed: number; stopped: number; failed: number; bytesFreed: number; seeds: number[] }>();
  const byRule = new Map<string, { removed: number; stopped: number; failed: number; bytesFreed: number; seeds: number[] }>();
  const group = (m: typeof byTracker, key: string) => {
    let g = m.get(key);
    if (!g) m.set(key, (g = { removed: 0, stopped: 0, failed: 0, bytesFreed: 0, seeds: [] }));
    return g;
  };
  for (const h of store.historySince(since).filter((e) => clientId === null || e.clientId === clientId)) {
    if (h.dryRun) {
      totals.dryRun++;
      continue;
    }
    const s = slot(bucketOf(h.at, bucketMs));
    const gt = group(byTracker, h.trackerHost ?? 'unknown');
    const gr = group(byRule, `${h.clientName} / ${h.ruleName ?? 'no rule'}`);
    const key = `${h.clientId}:${h.hash}`;
    if (h.result === 'failed') {
      totals.failed++;
      s.failed++;
      gt.failed++;
      gr.failed++;
      failedHashes.add(key);
      errors.set(h.error ?? 'Unknown error', (errors.get(h.error ?? 'Unknown error') ?? 0) + 1);
      continue;
    }
    if (failedHashes.has(key)) succeededAfterFailure.add(key);
    const freed = h.action === 'remove_with_files' ? (h.sizeBytes ?? 0) : 0;
    if (h.action === 'stop') {
      totals.stopped++;
      s.stopped++;
      gt.stopped++;
      gr.stopped++;
    } else {
      totals.removed++;
      s.removed++;
      gt.removed++;
      gr.removed++;
      if (h.ruleName === MANUAL_RULE_NAME) totals.manual++;
      if (h.ruleName?.endsWith(HARD_LIMIT_SUFFIX)) totals.hardLimit++;
      if (h.ruleName?.endsWith(DISK_GUARD_SUFFIX)) totals.diskGuard++;
      if (h.action === 'remove_with_files') {
        totals.removedWithFiles++;
        totals.bytesFreed += freed;
        s.bytesFreed += freed;
        gt.bytesFreed += freed;
        gr.bytesFreed += freed;
      }
    }
    if (h.ruleName?.endsWith(DISK_GUARD_SUFFIX)) continue; // a partial download removed to save space: not part of any seeding lifecycle
    uploadedBytes += h.uploadedBytes ?? 0;
    if (h.seedingSeconds !== null) {
      gt.seeds.push(h.seedingSeconds);
      gr.seeds.push(h.seedingSeconds);
    }
    if (h.ratio !== null) finalRatios.push(h.ratio);
    // Manual removals and hard-limit removals bypass the announce lifecycle, so they say nothing about it.
    if (h.ruleName === MANUAL_RULE_NAME || h.ruleName?.endsWith(HARD_LIMIT_SUFFIX)) continue;
    if (h.eligibleAt !== null) cleanupSeconds.push(Math.max(0, (h.at - h.eligibleAt) / 1000));
    const rm = h.ratio !== null && h.requiredRatio ? h.ratio / h.requiredRatio : null;
    const tm = h.seedingSeconds !== null && h.requiredSeedSeconds ? h.seedingSeconds / h.requiredSeedSeconds : null;
    if (rm !== null) ratioMultiples.push(rm);
    if (tm !== null) timeMultiples.push(tm);
    if (rm !== null || tm !== null) bestMultiples.push(Math.max(rm ?? 0, tm ?? 0));
  }
  const breakdown = (m: typeof byTracker): Breakdown[] =>
    [...m.entries()]
      .map(([key, g]) => ({ key, removed: g.removed, stopped: g.stopped, failed: g.failed, bytesFreed: g.bytesFreed, avgSeedSeconds: round(mean(g.seeds), 0) }))
      .sort((a, b) => b.removed + b.stopped - (a.removed + a.stopped) || a.key.localeCompare(b.key));

  // ---- trends from snapshots ----
  const snaps = store.snapshotsSince(since).filter((x) => clientId === null || x.clientId === clientId);
  const perBucket = new Map<number, Map<number, { n: number; sums: StateCounts }>>();
  const poll = new Map<number, { n: number; sum: number }>();
  const uptime = new Map<number, { ok: number; n: number }>();
  const free = new Map<number, Map<number, { n: number; sum: number }>>();
  const latestFree = new Map<number, number>();
  for (const s of snaps) {
    const b = bucketOf(s.at, bucketMs);
    const u = uptime.get(s.clientId) ?? { ok: 0, n: 0 };
    u.n++;
    if (s.ok) u.ok++;
    uptime.set(s.clientId, u);
    if (!s.ok) continue; // counts from a failed poll are meaningless
    if (s.freeBytes !== null) {
      latestFree.set(s.clientId, s.freeBytes);
      const fb = free.get(b) ?? new Map();
      const f = fb.get(s.clientId) ?? { n: 0, sum: 0 };
      f.n++;
      f.sum += s.freeBytes;
      fb.set(s.clientId, f);
      free.set(b, fb);
    }
    const byClient = perBucket.get(b) ?? new Map();
    const c = byClient.get(s.clientId) ?? { n: 0, sums: zeroStates() };
    c.n++;
    for (const k of STATE_KEYS) c.sums[k] += s[k];
    byClient.set(s.clientId, c);
    perBucket.set(b, byClient);
    if (s.pollMs !== null) {
      const p = poll.get(b) ?? { n: 0, sum: 0 };
      p.n++;
      p.sum += s.pollMs;
      poll.set(b, p);
    }
  }
  const states = [...perBucket.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, byClient]) => {
      const total = zeroStates();
      for (const c of byClient.values()) for (const k of STATE_KEYS) total[k] += c.sums[k] / c.n; // mean per client, summed across clients
      for (const k of STATE_KEYS) total[k] = Math.round(total[k] * 10) / 10;
      return { t, ...total };
    });

  for (const c of current.clients) c.freeBytes = latestFree.get(c.id) ?? null;

  return {
    range,
    clientId,
    clientOptions: allClients.map((c) => ({ id: c.id, name: c.name })),
    since,
    now,
    bucketMs,
    current,
    cleanup: {
      totals,
      series: [...series.entries()].sort((a, b) => a[0] - b[0]).map(([t, s]) => ({ t, ...s })),
      uploadedBytes,
      timeToCleanup: {
        samples: cleanupSeconds.length,
        medianSeconds: round(median(cleanupSeconds), 0),
        avgSeconds: round(mean(cleanupSeconds), 0),
        buckets: histogram(cleanupSeconds, [[HOUR, '< 1 h'], [6 * HOUR, '1–6 h'], [24 * HOUR, '6–24 h'], [3 * 24 * HOUR, '1–3 d']], '> 3 d'),
      },
      overSeeding: {
        samples: bestMultiples.length,
        medianRatioMultiple: round(median(ratioMultiples)),
        medianTimeMultiple: round(median(timeMultiples)),
        buckets: histogram(bestMultiples, [[1.25, '< 1.25×'], [2, '1.25–2×'], [3, '2–3×'], [5, '3–5×']], '≥ 5×'),
      },
      finalRatio: histogram(finalRatios, [[1, '< 1'], [1.5, '1–1.5'], [2, '1.5–2'], [3, '2–3']], '≥ 3'),
      byTracker: breakdown(byTracker),
      byRule: breakdown(byRule),
      failures: { byError: topN(errors), retriedThenSucceeded: succeededAfterFailure.size },
    },
    lifecycle: (() => {
      const e = store.eventCountsSince(since, clientId ?? undefined);
      return {
        announcesObserved: e.announce_observed ?? 0,
        resetsRejected: e.reset_rejected ?? 0,
        gapResets: e.gap_reset ?? 0,
        trackerBlocks: e.tracker_blocked ?? 0,
        revalidationVetoes: e.revalidation_veto ?? 0,
        heldReleased: e.hold_released ?? 0,
      };
    })(),
    trends: {
      states,
      freeBytes: [...free.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([t, byClient]) => ({ t, bytes: Math.round([...byClient.values()].reduce((n, c) => n + c.sum / c.n, 0)) })),
      pollMs: [...poll.entries()].sort((a, b) => a[0] - b[0]).map(([t, p]) => ({ t, avg: Math.round(p.sum / p.n) })),
      uptime: clients.map((c) => {
        const u = uptime.get(c.id);
        return { clientId: c.id, name: c.name, samples: u?.n ?? 0, uptimePct: u && u.n > 0 ? Math.round((u.ok / u.n) * 1000) / 10 : null };
      }),
    },
  };
}
