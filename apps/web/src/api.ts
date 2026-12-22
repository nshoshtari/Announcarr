export type LifecycleState = 'SEEDING' | 'AWAITING_ANNOUNCE' | 'ANNOUNCE_OBSERVED' | 'READY' | 'COMPLETED' | 'BLOCKED';
export type CleanupAction = 'stop' | 'remove' | 'remove_with_files';

export interface Torrent {
  id: number;
  clientId: number;
  client: string;
  clientHealthy: boolean;
  name: string;
  trackerHost: string | null;
  category: string;
  ratio: number | null;
  requiredRatio: number | null;
  seedingSeconds: number | null;
  requiredSeedSeconds: number | null;
  countdownSeconds: number | null;
  state: LifecycleState;
  reason: string;
  blockedReason: string | null;
  eligibleReason: string | null;
  lastObservedAt: number;
}

export interface Evidence {
  lastAt: number | null;
  lastCountdown: number | null;
  announceSeenAt: number | null;
  announceSeenCountdown: number | null;
  confirmations: number;
  note: string | null;
}

export interface ChecklistStep {
  id: string;
  label: string;
  status: 'done' | 'current' | 'pending' | 'failed';
  detail: string;
  at: number | null;
}

export interface TorrentDetail extends Torrent {
  hash: string;
  ruleName: string | null;
  action: CleanupAction | null;
  graceSeconds: number | null;
  torrentState: string | null;
  eligibility: { at: number; reason: string; ratio: number; seedingSeconds: number; countdownSeconds: number | null; trackerStatus: string } | null;
  evidence: Evidence;
  checklist: ChecklistStep[];
  dryRunLogged: boolean;
  cleanupAttempts: number;
  nextAttemptAt: number | null;
  completedAt: number | null;
  firstSeenAt: number;
}

export interface Activity {
  dryRun: boolean;
  lastPollCompletedAt: number | null;
  summary: { seeding: number; awaitingAnnounce: number; announceObserved: number; ready: number; blocked: number; completed: number };
  torrents: Torrent[];
}

export interface HistoryEntry {
  id: number;
  at: number;
  clientName: string;
  torrentName: string;
  trackerHost: string | null;
  ruleName: string | null;
  ratio: number | null;
  seedingSeconds: number | null;
  eligibilityReason: string | null;
  evidence: Evidence | null;
  action: CleanupAction;
  dryRun: boolean;
  result: 'success' | 'failed' | 'dry-run';
  error: string | null;
}

export interface ClientHealth {
  state: 'ok' | 'error' | 'disabled' | 'unknown';
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  torrentCount: number | null;
  failedTorrents: number;
}

export interface Client {
  id: number;
  name: string;
  url: string;
  username: string;
  authMode: 'password' | 'apiKey' | 'basic';
  allowUnscopedDeletion: boolean;
  holdTag: string;
  enabled: boolean;
  includeCategories: string[];
  excludeCategories: string[];
  includeTags: string[];
  excludeTags: string[];
  health: ClientHealth;
}

export interface Rule {
  id: number;
  clientId: number;
  name: string;
  hosts: string[];
  minRatio: number;
  minSeedSeconds: number;
  graceSeconds: number;
  action: CleanupAction;
  enabled: boolean;
  hardLimitSeconds: number | null;
  diskGuardBytes: number | null;
}

export interface Settings {
  dryRun: boolean;
  pollIntervalSeconds: number;
  defaultCleanupAction: CleanupAction;
  logLevel: string;
  historyRetentionDays: number;
  allowDeleteFiles: boolean;
}

export interface Status {
  version: string;
  node: string;
  uptimeSeconds: number;
  dryRun: boolean;
  authDisabled: boolean;
  health: string;
  lastPollStartedAt: number | null;
  lastPollCompletedAt: number | null;
  lastPollError: string | null;
  clients: Array<{ id: number; name: string } & ClientHealth>;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? 'GET',
    headers: init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('announcarr:unauthorized'));
    throw new ApiError(data.error ?? `Request failed (${res.status})`, res.status);
  }
  return data as T;
}

export type MetricsRange = '24h' | '7d' | '30d' | '90d';
export type StateCounts = { seeding: number; awaiting: number; observed: number; ready: number; blocked: number; completed: number };
export interface Bucket { label: string; count: number }
export interface Breakdown { key: string; removed: number; stopped: number; failed: number; bytesFreed: number; avgSeedSeconds: number | null }
export interface Metrics {
  range: MetricsRange;
  clientId: number | null;
  clientOptions: Array<{ id: number; name: string }>;
  since: number;
  now: number;
  bucketMs: number;
  current: {
    states: StateCounts;
    clients: Array<{ id: number; name: string; state: string; torrentCount: number | null; lastSuccessAt: number | null; states: StateCounts; freeBytes: number | null }>;
    lastPollCompletedAt: number | null;
    lastPollDurationMs: number | null;
    waitingBytes: { awaiting: number; observed: number; ready: number; blocked: number };
    blocked: Bucket[];
    pendingRetry: number;
    guards: Array<{ ruleId: number; ruleName: string; clientName: string; trippedAt: number; thresholdBytes: number }>;
  };
  cleanup: {
    totals: { removed: number; removedWithFiles: number; stopped: number; manual: number; hardLimit: number; diskGuard: number; failed: number; dryRun: number; bytesFreed: number };
    series: Array<{ t: number; removed: number; stopped: number; failed: number; bytesFreed: number }>;
    uploadedBytes: number;
    timeToCleanup: { samples: number; medianSeconds: number | null; avgSeconds: number | null; buckets: Bucket[] };
    overSeeding: { samples: number; medianRatioMultiple: number | null; medianTimeMultiple: number | null; buckets: Bucket[] };
    finalRatio: Bucket[];
    byTracker: Breakdown[];
    byRule: Breakdown[];
    failures: { byError: Bucket[]; retriedThenSucceeded: number };
  };
  lifecycle: { announcesObserved: number; resetsRejected: number; gapResets: number; trackerBlocks: number; revalidationVetoes: number; heldReleased: number };
  trends: {
    states: Array<{ t: number } & StateCounts>;
    pollMs: Array<{ t: number; avg: number }>;
    freeBytes: Array<{ t: number; bytes: number }>;
    uptime: Array<{ clientId: number; name: string; samples: number; uptimePct: number | null }>;
  };
}
