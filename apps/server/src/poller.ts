import { ClientError, type TorrentClient, type TorrentInfo, type TrackerInfo } from './qbit.js';
import {
  ACTIVE_STATES,
  assessTracker,
  effectiveRatio,
  evaluate,
  formatDuration,
  isComplete,
  matchRule,
  type CleanupAction,
  type Observation,
  type RuleConfig,
  type Tracking,
  type TrackerHealth,
} from './engine.js';
import type { ClientRecord, Settings, Store, TrackedTorrent } from './store.js';

export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface ClientStatus {
  clientId: number;
  state: 'ok' | 'error' | 'disabled' | 'unknown';
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  torrentCount: number | null;
  /** Individual torrents that could not be evaluated in the last cycle. */
  failedTorrents: number;
}

export interface PollerDeps {
  store: Store;
  createClient: (client: ClientRecord) => TorrentClient;
  log: Logger;
  now?: () => number;
}

export interface ManualRemoveResult {
  id: number;
  name: string | null;
  ok: boolean;
  error: string | null;
}

export const MANUAL_RULE_NAME = 'Manual removal';
export const HARD_LIMIT_SUFFIX = ' (hard limit)';
export const DISK_GUARD_SUFFIX = ' (disk guard)';
/** A tripped guard only releases once free space is this much above its threshold, so it does not flap. */
export const GUARD_RELEASE_FACTOR = 1.1;
const CONCURRENCY = 4;
const MAX_BACKOFF_MS = 3_600_000;
const SNAPSHOT_EVERY_MS = 300_000;
/** How often held torrents are checked, independently of the polling interval. */
export const HOLD_INTERVAL_MS = 10_000;

const errorText = (err: unknown) => (err instanceof ClientError ? err.message : err instanceof Error ? err.message : 'Unexpected error');

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  await Promise.all(workers);
}

export function passesFilters(client: ClientRecord, t: Pick<TorrentInfo, 'category' | 'tags'>): boolean {
  if (client.excludeCategories.includes(t.category)) return false;
  if (client.includeCategories.length > 0 && !client.includeCategories.includes(t.category)) return false;
  if (t.tags.some((tag) => client.excludeTags.includes(tag))) return false;
  if (client.includeTags.length > 0 && !t.tags.some((tag) => client.includeTags.includes(tag))) return false;
  return true;
}

/** Lifecycle context recorded with every cleanup, for metrics. `live` is the torrent as just re-read from the client. */
function cleanupContext(row: TrackedTorrent, live: TorrentInfo | null) {
  return {
    sizeBytes: live?.size ?? null,
    uploadedBytes: live?.uploaded ?? null,
    eligibleAt: row.eligibility?.at ?? null,
    requiredRatio: row.requiredRatio,
    requiredSeedSeconds: row.requiredSeedSeconds,
  };
}

/** Only the exclusions: held torrents are exempt from the include filters (autobrr tags them regardless of category). */
function isExcluded(client: ClientRecord, t: Pick<TorrentInfo, 'category' | 'tags'>): boolean {
  return client.excludeCategories.includes(t.category) || t.tags.some((tag) => client.excludeTags.includes(tag));
}

const isPaused = (state: string) => /^(stopped|paused)/i.test(state);

function toTracking(row: TrackedTorrent): Tracking {
  return {
    state: row.state === 'COMPLETED' ? 'READY' : row.state,
    reason: row.reason,
    blockedReason: row.blockedReason,
    eligibility: row.eligibility,
    evidence: row.evidence,
  };
}

export class Poller {
  private readonly statuses = new Map<number, ClientStatus>();
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<unknown> = Promise.resolve();
  private lastPrune = 0;
  lastPollStartedAt: number | null = null;
  lastPollCompletedAt: number | null = null;
  lastPollError: string | null = null;
  lastPollDurationMs: number | null = null;
  private readonly lastSnapshotAt = new Map<number, number>();
  private holdRunning = false;
  private holdTimer: NodeJS.Timeout | undefined;
  private holdCurrent: Promise<unknown> = Promise.resolve();
  private readonly guardLogged = new Set<string>();
  private readonly guardRetry = new Map<string, { attempts: number; nextAt: number }>();
  private readonly now: () => number;

  constructor(private readonly deps: PollerDeps) {
    this.now = deps.now ?? Date.now;
  }

  // ---- scheduling ----

  start(): void {
    this.stopped = false;
    const loop = async () => {
      this.current = this.pollOnce();
      await this.current;
      if (!this.stopped) this.timer = setTimeout(() => void loop(), this.deps.store.getSettings().pollIntervalSeconds * 1000);
    };
    void loop();
    const holdLoop = async () => {
      this.holdCurrent = this.holdOnce();
      await this.holdCurrent;
      if (!this.stopped) this.holdTimer = setTimeout(() => void holdLoop(), HOLD_INTERVAL_MS);
    };
    void holdLoop();
  }

  /** Graceful stop: lets an in-flight cycle finish so no cleanup is interrupted halfway through bookkeeping. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.holdTimer);
    await this.current;
    await this.holdCurrent;
  }

  getClientStatuses(): ClientStatus[] {
    return [...this.statuses.values()];
  }

  getClientStatus(id: number): ClientStatus | undefined {
    return this.statuses.get(id);
  }

  /** Runs one polling cycle. Returns false (and does nothing) if one is already running. */
  async pollOnce(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    const startedAt = this.now();
    this.lastPollStartedAt = startedAt;
    try {
      const { store, log } = this.deps;
      const settings = store.getSettings();
      const rules = store.listRules();
      const clients = store.listClients();
      for (const id of this.statuses.keys()) if (!clients.some((c) => c.id === id)) this.statuses.delete(id);

      // Clients are independent: one being down must never stop the others.
      await Promise.all(
        clients.map(async (client) => {
          if (!client.enabled) {
            this.setStatus(client.id, { state: 'disabled', failedTorrents: 0 });
            return;
          }
          try {
            // A client only ever uses its own rules.
            await this.pollClient(client, rules.filter((r) => r.clientId === client.id), settings);
          } catch (err) {
            log.error({ client: client.name, err: errorText(err) }, 'Unexpected failure while polling client');
            this.setStatus(client.id, { state: 'error', lastError: errorText(err) });
          }
        }),
      );
      this.housekeeping(settings);
      this.lastPollError = null;
      return true;
    } catch (err) {
      this.lastPollError = errorText(err);
      this.deps.log.error({ err: this.lastPollError }, 'Polling cycle failed');
      return true;
    } finally {
      this.lastPollCompletedAt = this.now();
      this.lastPollDurationMs = this.lastPollCompletedAt - startedAt;
      this.running = false;
    }
  }

  private housekeeping(settings: Settings): void {
    const now = this.now();
    if (now - this.lastPrune < 3_600_000) return;
    this.lastPrune = now;
    const pruned = this.deps.store.pruneHistory(settings.historyRetentionDays, now);
    this.deps.store.pruneSessions(now);
    if (pruned > 0) this.deps.log.info({ pruned }, 'Pruned old history entries');
  }

  private setStatus(clientId: number, patch: Partial<ClientStatus>): ClientStatus {
    const prev = this.statuses.get(clientId) ?? {
      clientId,
      state: 'unknown' as const,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      torrentCount: null,
      failedTorrents: 0,
    };
    const next = { ...prev, ...patch };
    this.statuses.set(clientId, next);
    return next;
  }

  // ---- per-client ----

  private async pollClient(client: ClientRecord, rules: RuleConfig[], settings: Settings): Promise<void> {
    const { store, log } = this.deps;
    const api = this.deps.createClient(client);
    const attemptAt = this.now();
    let torrents: TorrentInfo[];
    try {
      torrents = await api.listTorrents();
    } catch (err) {
      // Nothing is touched: tracked state is kept as-is, and the next successful
      // observation will detect the gap and require fresh evidence.
      this.setStatus(client.id, { state: 'error', lastAttemptAt: attemptAt, lastError: errorText(err) });
      await this.snapshot(client, api, false, null);
      log.warn({ client: client.name, err: errorText(err) }, 'Client unavailable; skipping this cycle');
      return;
    }

    const existing = new Map(store.listTracked(client.id).map((r) => [`${r.hash}:${r.addedOn}`, r]));
    const keep = new Set<number>();
    let failures = 0;
    const ruleHosts = new Set(rules.filter((r) => r.enabled).flatMap((r) => r.hosts.map((h) => h.toLowerCase())));

    await mapLimit(torrents, CONCURRENCY, async (t) => {
      const prev = existing.get(`${t.hash}:${t.addedOn}`) ?? null;
      try {
        const id = await this.processTorrent(client, api, t, prev, rules, ruleHosts, settings);
        if (id !== null) keep.add(id);
      } catch (err) {
        failures++;
        if (prev) keep.add(prev.id);
        log.warn({ client: client.name, torrent: t.name, err: errorText(err) }, 'Could not evaluate torrent; leaving its state unchanged');
      }
    });

    // Tracked torrents that are gone (removed externally, re-added under a new
    // identity, or now excluded) are forgotten. History is kept.
    for (const row of existing.values()) {
      if (keep.has(row.id)) continue;
      store.deleteTracked(row.id);
      log.info({ client: client.name, torrent: row.name }, 'Torrent is no longer present or managed; dropped its lifecycle record');
    }

    try {
      await this.updateGuards(client, api, rules);
    } catch (err) {
      log.warn({ client: client.name, err: errorText(err) }, 'Disk space guard failed; will retry next cycle');
    }

    this.setStatus(client.id, {
      state: 'ok',
      lastAttemptAt: attemptAt,
      lastSuccessAt: this.now(),
      lastError: null,
      torrentCount: torrents.length,
      failedTorrents: failures,
    });
    await this.snapshot(client, api, true, this.now() - attemptAt);
  }

  // ---- disk space guard ----

  /**
   * Keeps each guarded rule's tripped state in step with the client's free space, so the Metrics page stays accurate
   * even when nothing is held. The guard itself only ever acts on held torrents (see runHold).
   */
  private async updateGuards(client: ClientRecord, api: TorrentClient, rules: RuleConfig[]): Promise<void> {
    const { store, log } = this.deps;
    const active = rules.filter((r) => r.enabled && r.diskGuardBytes !== null);
    for (const r of rules) if (!active.includes(r)) store.releaseGuard(r.id); // limit removed or rule disabled
    if (active.length === 0) return;
    const free = await api.getFreeSpace().catch(() => null);
    if (free === null) {
      log.warn({ client: client.name }, 'Client does not report free disk space; the disk space guard cannot run');
      return;
    }
    this.guardStates(client, rules, free);
  }

  /** Trips or releases each guarded rule for the given free space and returns the ids of the tripped ones. */
  private guardStates(client: ClientRecord, rules: RuleConfig[], free: number): Set<number> {
    const { store, log } = this.deps;
    const tripped = new Set<number>();
    for (const rule of rules.filter((r) => r.enabled && r.diskGuardBytes !== null)) {
      const limit = rule.diskGuardBytes!;
      const state = store.getGuard(rule.id);
      if (!state) {
        if (free < limit) {
          store.tripGuard(rule.id, this.now());
          tripped.add(rule.id);
          log.warn({ client: client.name, rule: rule.name, freeBytes: free, limitBytes: limit }, 'Disk space guard tripped: held torrents matching this rule will be removed');
        }
      } else if (free >= limit * GUARD_RELEASE_FACTOR) {
        store.releaseGuard(rule.id);
        log.info({ client: client.name, rule: rule.name, freeBytes: free }, 'Disk space guard released');
      } else {
        tripped.add(rule.id);
      }
    }
    return tripped;
  }

  // ---- held torrents (added paused, e.g. by autobrr) ----

  /** Checks every client's held torrents once. Runs on its own short timer, separate from the polling cycle. */
  async holdOnce(): Promise<void> {
    if (this.holdRunning) return;
    this.holdRunning = true;
    try {
      for (const client of this.deps.store.listClients()) {
        if (!client.enabled || !client.holdTag) continue;
        try {
          await this.runHold(client);
        } catch (err) {
          this.deps.log.warn({ client: client.name, err: errorText(err) }, 'Could not process held torrents; will retry');
        }
      }
    } finally {
      this.holdRunning = false;
    }
  }

  /**
   * Torrents tagged with the client's hold tag were added paused. If a tripped disk space guard covers one it is
   * removed before it ever contacts the tracker; otherwise it is started and the tag is removed.
   */
  private async runHold(client: ClientRecord): Promise<void> {
    const { store, log } = this.deps;
    const api = this.deps.createClient(client);
    const held = (await api.listTorrents(client.holdTag)).filter((t) => !isExcluded(client, t));
    if (held.length === 0) return;
    const settings = store.getSettings();
    const rules = store.listRules(client.id);

    let tripped = new Set<number>();
    if (rules.some((r) => r.enabled && r.diskGuardBytes !== null)) {
      const free = await api.getFreeSpace().catch(() => null);
      if (free === null) log.warn({ client: client.name }, 'Client does not report free disk space; held torrents are started without the disk space guard');
      else tripped = this.guardStates(client, rules, free);
    }

    for (const t of held) {
      const trackers = await api.getTrackers(t.hash);
      const match = matchRule(rules, [...new Set([...trackers.map((x) => x.host), t.trackerHost].filter((h): h is string => !!h))]);
      if (match.kind === 'match' && tripped.has(match.rule.id)) await this.guardRemove(client, api, match.rule, t, settings);
      else await this.releaseHeld(client, api, t, settings);
    }
  }

  private async releaseHeld(client: ClientRecord, api: TorrentClient, t: TorrentInfo, settings: Settings): Promise<void> {
    const { store, log } = this.deps;
    const key = `hold:${client.id}:${t.hash}:${t.addedOn}`;
    if (settings.dryRun) {
      if (!this.guardLogged.has(key)) {
        this.guardLogged.add(key);
        log.info({ client: client.name, torrent: t.name }, 'Dry run: would start this held torrent (it stays paused while dry-run is on)');
      }
      return;
    }
    try {
      const live = await api.getTorrent(t.hash);
      if (!live || live.addedOn !== t.addedOn || !live.tags.includes(client.holdTag) || isExcluded(client, live)) return;
      if (isPaused(live.state)) await api.start(live.hash);
      await api.removeTag(live.hash, client.holdTag);
    } catch (err) {
      log.warn({ client: client.name, torrent: t.name, err: errorText(err) }, 'Could not release a held torrent; will retry');
      return;
    }
    store.addEvent(this.now(), client.id, 'hold_released');
    log.info({ client: client.name, torrent: t.name }, 'Started a held torrent');
  }

  private async guardRemove(client: ClientRecord, api: TorrentClient, rule: RuleConfig, t: TorrentInfo, settings: Settings): Promise<void> {
    const { store, log } = this.deps;
    const key = `${client.id}:${t.hash}:${t.addedOn}`;
    const record = (live: TorrentInfo, result: 'success' | 'failed' | 'dry-run', error: string | null) =>
      store.addHistory({
        at: this.now(),
        clientId: client.id,
        clientName: client.name,
        torrentName: live.name,
        hash: live.hash,
        trackerHost: live.trackerHost,
        ruleName: `${rule.name}${DISK_GUARD_SUFFIX}`,
        ratio: live.ratio,
        seedingSeconds: null,
        eligibilityReason: null,
        evidence: null,
        action: 'remove_with_files',
        dryRun: result === 'dry-run',
        result,
        error,
        // What is freed is the partial download, not the full size.
        sizeBytes: Math.max(0, live.size - (live.amountLeft ?? live.size)),
        eligibleAt: null,
        requiredRatio: null,
        requiredSeedSeconds: null,
        uploadedBytes: live.uploaded,
      });

    if (settings.dryRun) {
      if (!this.guardLogged.has(key)) {
        this.guardLogged.add(key);
        record(t, 'dry-run', null);
        log.info({ client: client.name, torrent: t.name }, 'Dry run: disk space guard would remove this held torrent');
      }
      return;
    }
    if (!settings.allowDeleteFiles) {
      if (!this.guardLogged.has(key)) {
        this.guardLogged.add(key);
        record(t, 'failed', 'Deleting files is not enabled in Settings, so the disk space guard did not remove this download.');
        log.warn({ client: client.name, torrent: t.name }, 'Disk space guard needs "Allow deleting downloaded files" in Settings');
      }
      return;
    }
    const retry = this.guardRetry.get(key);
    if (retry && this.now() < retry.nextAt) return;

    // Revalidate against the live client immediately before acting.
    const live = await api.getTorrent(t.hash);
    if (!live || live.addedOn !== t.addedOn || isComplete(live) || !live.tags.includes(client.holdTag) || isExcluded(client, live)) return;
    try {
      await api.remove(live.hash, true);
    } catch (err) {
      const attempts = (retry?.attempts ?? 0) + 1;
      this.guardRetry.set(key, { attempts, nextAt: this.now() + Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (attempts - 1)) });
      record(live, 'failed', errorText(err));
      log.error({ client: client.name, torrent: live.name, err: errorText(err) }, 'Disk space guard could not remove a download; will retry');
      return;
    }
    this.guardRetry.delete(key);
    record(live, 'success', null);
    log.info({ client: client.name, torrent: live.name }, 'Disk space guard removed a held torrent before it started');
  }

  /** Records state counts and health for trend charts, at most every few minutes per client. */
  private async snapshot(client: ClientRecord, api: TorrentClient, ok: boolean, pollMs: number | null): Promise<void> {
    const at = this.now();
    if (at - (this.lastSnapshotAt.get(client.id) ?? 0) < SNAPSHOT_EVERY_MS) return;
    this.lastSnapshotAt.set(client.id, at);
    const count = (state: string, rows: TrackedTorrent[]) => rows.filter((r) => r.state === state).length;
    const rows = ok ? this.deps.store.listTracked(client.id) : [];
    const freeBytes = ok ? await api.getFreeSpace().catch(() => null) : null;
    this.deps.store.addSnapshot({
      at, clientId: client.id, ok, pollMs,
      seeding: count('SEEDING', rows), awaiting: count('AWAITING_ANNOUNCE', rows), observed: count('ANNOUNCE_OBSERVED', rows),
      ready: count('READY', rows), blocked: count('BLOCKED', rows), completed: count('COMPLETED', rows), freeBytes,
    });
  }

  // ---- per-torrent ----

  /** Returns the id of the tracked row to keep, or null if the torrent is not managed. */
  private async processTorrent(
    client: ClientRecord,
    api: TorrentClient,
    t: TorrentInfo,
    prev: TrackedTorrent | null,
    rules: RuleConfig[],
    ruleHosts: Set<string>,
    settings: Settings,
  ): Promise<number | null> {
    const { store } = this.deps;
    const now = this.now();
    if (!passesFilters(client, t)) return null;

    if (prev?.completedAt != null) return prev.id; // cleanup already performed: never repeat it

    const complete = isComplete(t);
    if (!prev && !complete) return null;
    // Cheap pre-filter: skip tracker lookups for torrents using a tracker no rule covers.
    if (!prev && t.trackerHost && !ruleHosts.has(t.trackerHost)) return null;

    const trackers = await api.getTrackers(t.hash);
    const hosts = [...new Set([...trackers.map((x) => x.host), t.trackerHost].filter((h): h is string => !!h))];
    const match = matchRule(rules, hosts);
    if (match.kind === 'none') return null;

    const base = {
      clientId: client.id,
      hash: t.hash,
      addedOn: t.addedOn,
      name: t.name,
      trackerHost: t.trackerHost ?? hosts[0] ?? null,
      category: t.category,
      torrentState: t.state,
      ratio: effectiveRatio(t),
      seedingSeconds: t.seedingSeconds,
      countdownSeconds: t.reannounceSeconds,
      sizeBytes: t.size,
      completedAt: null,
      firstSeenAt: prev?.firstSeenAt ?? now,
      lastObservedAt: now,
    };

    if (match.kind === 'ambiguous') {
      const row = store.saveTracked({
        ...base,
        ruleId: null,
        ruleName: null,
        requiredRatio: null,
        requiredSeedSeconds: null,
        graceSeconds: null,
        action: null,
        state: 'BLOCKED',
        reason: 'This torrent matches more than one tracker rule, so Announcarr will not act on it.',
        blockedReason: `Ambiguous rules: ${match.ruleNames.join(', ')}`,
        eligibility: null,
        evidence: prev?.evidence ?? { lastAt: null, lastCountdown: null, announceSeenAt: null, announceSeenCountdown: null, confirmations: 0, note: null },
        dryRunLogged: false,
        cleanupAttempts: 0,
        nextAttemptAt: null,
      });
      return row.id;
    }

    const rule = match.rule;
    const obs = await this.observe(api, t, trackers, rule, now);
    base.countdownSeconds = obs.countdownSeconds;
    const maxGapMs = settings.pollIntervalSeconds * 2500;
    const evaluated = evaluate(prev ? toTracking(prev) : null, obs, rule, { maxGapMs });
    // The hard limit ignores announce evidence (that is its purpose) but keeps every file-deletion safeguard.
    const hardLimit = rule.hardLimitSeconds !== null && obs.complete && obs.seedingSeconds >= rule.hardLimitSeconds;
    const tracking = hardLimit
      ? this.applyGuards(
          {
            ...evaluated,
            state: 'READY',
            blockedReason: null,
            reason:
              `Hard limit reached: seeded ${formatDuration(obs.seedingSeconds)} (limit ${formatDuration(rule.hardLimitSeconds!)}). ` +
              'The torrent and its files will be deleted regardless of announce evidence.',
          },
          { ...rule, action: 'remove_with_files' },
          client,
          settings,
        )
      : this.applyGuards(evaluated, rule, client, settings);

    this.recordEvents(client, prev, tracking, obs, maxGapMs);

    const row = store.saveTracked({
      ...base,
      ruleId: rule.id,
      ruleName: rule.name,
      requiredRatio: rule.minRatio,
      requiredSeedSeconds: rule.minSeedSeconds,
      graceSeconds: rule.graceSeconds,
      action: hardLimit ? 'remove_with_files' : rule.action,
      state: tracking.state,
      reason: tracking.reason,
      blockedReason: tracking.blockedReason,
      eligibility: tracking.eligibility,
      evidence: tracking.evidence,
      dryRunLogged: tracking.state === 'READY' ? (prev?.dryRunLogged ?? false) : false,
      cleanupAttempts: tracking.state === 'READY' ? (prev?.cleanupAttempts ?? 0) : 0,
      nextAttemptAt: tracking.state === 'READY' ? (prev?.nextAttemptAt ?? null) : null,
    });

    if (tracking.state === 'READY') await this.attemptCleanup(client, api, row, rule, hardLimit);
    return row.id;
  }

  /** Lifecycle events for metrics, derived by comparing the persisted record with the new evaluation. */
  private recordEvents(client: ClientRecord, prev: TrackedTorrent | null, next: Tracking, obs: Observation, maxGapMs: number): void {
    const { store } = this.deps;
    const at = this.now();
    if (!prev?.eligibility) {
      if (next.state === 'BLOCKED' && !obs.tracker.healthy && prev?.state !== 'BLOCKED') store.addEvent(at, client.id, 'tracker_blocked');
      return;
    }
    if (prev.evidence.announceSeenAt === null && next.evidence.announceSeenAt !== null) store.addEvent(at, client.id, 'announce_observed');
    const unexpected = (n: string | null) => n?.startsWith('Announce countdown reset at an unexpected time') ?? false;
    if (unexpected(next.evidence.note) && next.evidence.note !== prev.evidence.note) store.addEvent(at, client.id, 'reset_rejected');
    if (prev.evidence.lastAt !== null && at - prev.evidence.lastAt > maxGapMs) store.addEvent(at, client.id, 'gap_reset');
    if (next.state === 'BLOCKED' && !obs.tracker.healthy && prev.state !== 'BLOCKED') store.addEvent(at, client.id, 'tracker_blocked');
  }

  private async observe(api: TorrentClient, t: TorrentInfo, trackers: TrackerInfo[], rule: RuleConfig, now: number): Promise<Observation> {
    let countdown = t.reannounceSeconds;
    if (countdown === null && isComplete(t)) countdown = await api.getReannounceSeconds(t.hash);
    return {
      now,
      complete: isComplete(t),
      active: ACTIVE_STATES.has(t.state),
      torrentState: t.state,
      ratio: effectiveRatio(t),
      seedingSeconds: t.seedingSeconds,
      countdownSeconds: countdown,
      tracker: trackerHealth(t, trackers, rule),
    };
  }

  /** Safeguards that depend on settings and client scope, applied to every READY result. */
  private applyGuards(tracking: Tracking, rule: RuleConfig, client: ClientRecord, settings: Settings): Tracking {
    if (tracking.state !== 'READY' || rule.action !== 'remove_with_files') return tracking;
    if (!settings.allowDeleteFiles) {
      return { ...tracking, state: 'BLOCKED', blockedReason: 'The rule deletes downloaded files, but file deletion is not enabled in Settings.' };
    }
    if (client.includeCategories.length === 0 && client.includeTags.length === 0 && !client.allowUnscopedDeletion) {
      return {
        ...tracking,
        state: 'BLOCKED',
        blockedReason:
          'Deleting files requires this client to have an include category or tag (for example the Sonarr/Radarr post-import category), so downloads that have not been imported are never deleted. You can turn this safeguard off for the client in Clients → Edit.',
      };
    }
    return tracking;
  }

  // ---- manual removal ----

  /**
   * Removes managed torrents on the user's request. Dry-run does not apply (the user asked for it),
   * but the file-deletion safeguards do, and every torrent is re-read from the client first.
   */
  async removeManually(ids: number[], deleteFiles: boolean): Promise<ManualRemoveResult[]> {
    const { store, log } = this.deps;
    const results: ManualRemoveResult[] = [];
    for (const id of [...new Set(ids)]) {
      const row = store.getTracked(id);
      if (!row) {
        results.push({ id, name: null, ok: false, error: 'Torrent is no longer tracked.' });
        continue;
      }
      const fail = (error: string) => results.push({ id, name: row.name, ok: false, error });
      const client = store.listClients().find((c) => c.id === row.clientId);
      if (!client) {
        fail('Client no longer exists.');
        continue;
      }
      if (deleteFiles) {
        const settings = store.getSettings();
        if (!settings.allowDeleteFiles) {
          fail('Deleting files is not enabled in Settings.');
          continue;
        }
        if (client.includeCategories.length === 0 && client.includeTags.length === 0 && !client.allowUnscopedDeletion) {
          fail('Deleting files requires this client to have an include category or tag (or the opt-out in Clients → Edit).');
          continue;
        }
      }
      const api = this.deps.createClient(client);
      const action: CleanupAction = deleteFiles ? 'remove_with_files' : 'remove';
      let live: TorrentInfo | null = null;
      try {
        live = await api.getTorrent(row.hash);
        if (!live || live.addedOn !== row.addedOn) {
          fail('Torrent changed or is no longer in the client; nothing was removed.');
          continue;
        }
        if (!passesFilters(client, live)) {
          fail('Torrent no longer passes this client\'s category/tag filters; nothing was removed.');
          continue;
        }
        await api.remove(row.hash, deleteFiles);
      } catch (err) {
        const error = errorText(err);
        this.recordManual(client, row, action, 'failed', error, live);
        log.error({ client: client.name, torrent: row.name, action, err: error }, 'Manual removal failed');
        fail(error);
        continue;
      }
      store.saveTracked({
        ...row,
        state: 'COMPLETED',
        reason: `Removed manually (${action}).`,
        blockedReason: null,
        completedAt: this.now(),
        nextAttemptAt: null,
      });
      this.recordManual(client, row, action, 'success', null, live);
      log.info({ client: client.name, torrent: row.name, action }, 'Torrent removed manually');
      results.push({ id, name: row.name, ok: true, error: null });
    }
    return results;
  }

  private recordManual(client: ClientRecord, row: TrackedTorrent, action: CleanupAction, result: 'success' | 'failed', error: string | null, live: TorrentInfo | null = null): void {
    this.deps.store.addHistory({
      at: this.now(),
      clientId: client.id,
      clientName: client.name,
      torrentName: row.name,
      hash: row.hash,
      trackerHost: row.trackerHost,
      ruleName: MANUAL_RULE_NAME,
      ratio: row.ratio,
      seedingSeconds: row.seedingSeconds,
      eligibilityReason: row.eligibility?.reason ?? null,
      evidence: row.evidence,
      action,
      dryRun: false,
      result,
      error,
      ...cleanupContext(row, live),
    });
  }

  // ---- cleanup ----

  private async attemptCleanup(client: ClientRecord, api: TorrentClient, row: TrackedTorrent, rule: RuleConfig, hardLimit = false): Promise<void> {
    const { store, log } = this.deps;
    const settings = store.getSettings(); // re-read: dry-run may have just been switched
    const action: CleanupAction = hardLimit ? 'remove_with_files' : rule.action;
    const record = (result: 'success' | 'failed' | 'dry-run', error: string | null, act: CleanupAction, live: TorrentInfo | null = null) =>
      store.addHistory({
        at: this.now(),
        clientId: client.id,
        clientName: client.name,
        torrentName: row.name,
        hash: row.hash,
        trackerHost: row.trackerHost,
        ruleName: hardLimit ? `${row.ruleName}${HARD_LIMIT_SUFFIX}` : row.ruleName,
        ratio: row.ratio,
        seedingSeconds: row.seedingSeconds,
        eligibilityReason: row.eligibility?.reason ?? null,
        evidence: row.evidence,
        action: act,
        dryRun: result === 'dry-run',
        result,
        error,
        ...cleanupContext(row, live),
      });

    if (settings.dryRun) {
      if (!row.dryRunLogged) {
        record('dry-run', null, action);
        store.saveTracked({ ...row, dryRunLogged: true });
        log.info({ client: client.name, torrent: row.name, action, hardLimit }, 'Dry run: would clean up torrent');
      }
      return;
    }
    if (row.nextAttemptAt !== null && this.now() < row.nextAttemptAt) return;

    // Revalidate against the live client immediately before acting.
    const live = await api.getTorrent(row.hash);
    if (!live || live.addedOn !== row.addedOn || !passesFilters(client, live)) {
      store.addEvent(this.now(), client.id, 'revalidation_veto');
      log.info({ client: client.name, torrent: row.name }, 'Torrent changed or disappeared before cleanup; not acting');
      return;
    }
    const trackers = await api.getTrackers(row.hash);
    const obs = await this.observe(api, live, trackers, rule, this.now());
    const stillOver = isComplete(live) && rule.hardLimitSeconds !== null && live.seedingSeconds >= rule.hardLimitSeconds;
    const recheck = hardLimit
      ? this.applyGuards(
          { ...toTracking(row), state: stillOver ? 'READY' : 'SEEDING', blockedReason: null, reason: stillOver ? row.reason : 'The hard limit is no longer reached.' },
          { ...rule, action },
          client,
          settings,
        )
      : this.applyGuards(evaluate(toTracking(row), obs, rule, { maxGapMs: settings.pollIntervalSeconds * 2500 }), rule, client, settings);
    if (recheck.state !== 'READY') {
      store.saveTracked({
        ...row,
        state: recheck.state,
        reason: recheck.reason,
        blockedReason: recheck.blockedReason,
        evidence: recheck.evidence,
        eligibility: recheck.eligibility,
        dryRunLogged: false,
      });
      store.addEvent(this.now(), client.id, 'revalidation_veto');
      log.info({ client: client.name, torrent: row.name, state: recheck.state }, 'Revalidation before cleanup did not confirm readiness; not acting');
      return;
    }

    try {
      if (action === 'stop') await api.stop(row.hash);
      else await api.remove(row.hash, action === 'remove_with_files');
    } catch (err) {
      const attempts = row.cleanupAttempts + 1;
      const delay = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (attempts - 1));
      store.saveTracked({ ...row, cleanupAttempts: attempts, nextAttemptAt: this.now() + delay });
      record('failed', errorText(err), action, live);
      log.error({ client: client.name, torrent: row.name, action, err: errorText(err), retryInSeconds: delay / 1000 }, 'Cleanup failed; will retry');
      return;
    }
    store.saveTracked({
      ...row,
      state: 'COMPLETED',
      reason: hardLimit ? 'Removed by the hard limit (torrent and files).' : `Cleanup performed (${action}).`,
      blockedReason: null,
      completedAt: this.now(),
      nextAttemptAt: null,
    });
    record('success', null, action, live);
    log.info({ client: client.name, torrent: row.name, action, hardLimit }, 'Cleanup performed');
  }
}

/** Health of the tracker currently in use, restricted to hosts covered by the rule. */
export function trackerHealth(t: Pick<TorrentInfo, 'trackerHost'>, trackers: TrackerInfo[], rule: RuleConfig): TrackerHealth {
  if (!t.trackerHost) return { healthy: false, status: 'none', problem: 'The client reports no working tracker.' };
  if (!rule.hosts.some((h) => h.toLowerCase() === t.trackerHost)) {
    return { healthy: false, status: 'other', problem: 'The tracker currently in use is not covered by the matching rule.' };
  }
  const entries = trackers.filter((x) => x.host === t.trackerHost);
  if (entries.length === 0) return { healthy: false, status: 'unknown', problem: 'The tracker list does not include the active tracker.' };
  const assessed = entries.map((e) => assessTracker(e.status, e.message));
  const bad = assessed.find((a) => !a.healthy && a.status === 'not_working');
  const good = assessed.find((a) => a.healthy);
  if (good && !bad) return good;
  return bad ?? assessed[0]!;
}
