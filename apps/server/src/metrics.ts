import { MANUAL_RULE_NAME, type Poller } from './poller.js';
import type { Store } from './store.js';

export const RANGES = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, '90d': 90 * 86_400_000 } as const;
export type Range = keyof typeof RANGES;

const BUCKET_MS: Record<Range, number> = { '24h': 3_600_000, '7d': 6 * 3_600_000, '30d': 86_400_000, '90d': 86_400_000 };

const STATE_KEYS = ['seeding', 'awaiting', 'observed', 'ready', 'blocked', 'completed'] as const;
type StateCounts = Record<(typeof STATE_KEYS)[number], number>;
const zeroStates = (): StateCounts => ({ seeding: 0, awaiting: 0, observed: 0, ready: 0, blocked: 0, completed: 0 });

export interface Metrics {
  range: Range;
  since: number;
  now: number;
  bucketMs: number;
  current: {
    states: StateCounts;
    clients: Array<{ id: number; name: string; state: string; torrentCount: number | null; lastSuccessAt: number | null; states: StateCounts }>;
    lastPollCompletedAt: number | null;
    lastPollDurationMs: number | null;
  };
  cleanup: {
    totals: { removed: number; removedWithFiles: number; stopped: number; manual: number; failed: number; dryRun: number; bytesFreed: number };
    series: Array<{ t: number; removed: number; stopped: number; failed: number; bytesFreed: number }>;
  };
  trends: {
    states: Array<{ t: number } & StateCounts>;
    pollMs: Array<{ t: number; avg: number }>;
    uptime: Array<{ clientId: number; name: string; samples: number; uptimePct: number | null }>;
  };
}

const bucketOf = (at: number, ms: number) => Math.floor(at / ms) * ms;

export function buildMetrics(store: Store, poller: Poller, range: Range, now: number): Metrics {
  const bucketMs = BUCKET_MS[range];
  const since = now - RANGES[range];
  const clients = store.listClients();
  const tracked = store.listTracked();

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
      return { id: c.id, name: c.name, state: c.enabled ? (st?.state ?? 'unknown') : 'disabled', torrentCount: st?.torrentCount ?? null, lastSuccessAt: st?.lastSuccessAt ?? null, states: statesFor(tracked.filter((r) => r.clientId === c.id)) };
    }),
    lastPollCompletedAt: poller.lastPollCompletedAt,
    lastPollDurationMs: poller.lastPollDurationMs,
  };

  // ---- cleanup outcomes (real actions only; dry-run is counted separately) ----
  const totals = { removed: 0, removedWithFiles: 0, stopped: 0, manual: 0, failed: 0, dryRun: 0, bytesFreed: 0 };
  const series = new Map<number, { removed: number; stopped: number; failed: number; bytesFreed: number }>();
  const slot = (t: number) => {
    let s = series.get(t);
    if (!s) series.set(t, (s = { removed: 0, stopped: 0, failed: 0, bytesFreed: 0 }));
    return s;
  };
  for (let t = bucketOf(since, bucketMs); t <= now; t += bucketMs) slot(t);
  for (const h of store.historySince(since)) {
    if (h.dryRun) {
      totals.dryRun++;
      continue;
    }
    const s = slot(bucketOf(h.at, bucketMs));
    if (h.result === 'failed') {
      totals.failed++;
      s.failed++;
    } else if (h.action === 'stop') {
      totals.stopped++;
      s.stopped++;
    } else {
      totals.removed++;
      s.removed++;
      if (h.ruleName === MANUAL_RULE_NAME) totals.manual++;
      if (h.action === 'remove_with_files') {
        totals.removedWithFiles++;
        const bytes = h.sizeBytes ?? 0;
        totals.bytesFreed += bytes;
        s.bytesFreed += bytes;
      }
    }
  }

  // ---- trends from snapshots ----
  const snaps = store.snapshotsSince(since);
  const perBucket = new Map<number, Map<number, { n: number; sums: StateCounts }>>();
  const poll = new Map<number, { n: number; sum: number }>();
  const uptime = new Map<number, { ok: number; n: number }>();
  for (const s of snaps) {
    const b = bucketOf(s.at, bucketMs);
    const u = uptime.get(s.clientId) ?? { ok: 0, n: 0 };
    u.n++;
    if (s.ok) u.ok++;
    uptime.set(s.clientId, u);
    if (!s.ok) continue; // counts from a failed poll are meaningless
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

  return {
    range,
    since,
    now,
    bucketMs,
    current,
    cleanup: { totals, series: [...series.entries()].sort((a, b) => a[0] - b[0]).map(([t, s]) => ({ t, ...s })) },
    trends: {
      states,
      pollMs: [...poll.entries()].sort((a, b) => a[0] - b[0]).map(([t, p]) => ({ t, avg: Math.round(p.sum / p.n) })),
      uptime: clients.map((c) => {
        const u = uptime.get(c.id);
        return { clientId: c.id, name: c.name, samples: u?.n ?? 0, uptimePct: u && u.n > 0 ? Math.round((u.ok / u.n) * 1000) / 10 : null };
      }),
    },
  };
}
