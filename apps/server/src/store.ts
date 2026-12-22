import type { DatabaseSync } from 'node:sqlite';
import type { CleanupAction, Evidence, EligibilitySnapshot, LifecycleState, RuleConfig } from './engine.js';
import type { Secrets } from './security.js';

type Row = Record<string, unknown>;

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Settings {
  /** When true, no destructive operation is ever performed. Default: true. */
  dryRun: boolean;
  pollIntervalSeconds: number;
  /** Pre-selected action when creating a rule. */
  defaultCleanupAction: CleanupAction;
  logLevel: LogLevel;
  historyRetentionDays: number;
  /** Explicit opt-in required before any rule may delete downloaded files. */
  allowDeleteFiles: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  dryRun: true,
  pollIntervalSeconds: 60,
  defaultCleanupAction: 'stop',
  logLevel: 'info',
  historyRetentionDays: 90,
  allowDeleteFiles: false,
};

/** password: qBittorrent login. apiKey: Bearer token. basic: HTTP Basic auth for a reverse proxy in front of qBittorrent. */
export type AuthMode = 'password' | 'apiKey' | 'basic';

export interface ClientRecord {
  id: number;
  name: string;
  url: string;
  username: string;
  authMode: AuthMode;
  /** Opt-out of the rule that file deletion needs an include category/tag on this client. */
  allowUnscopedDeletion: boolean;
  /** Tag marking torrents that were added paused and are waiting for Announcarr to start (or remove) them. Empty = off. */
  holdTag: string;
  enabled: boolean;
  includeCategories: string[];
  excludeCategories: string[];
  includeTags: string[];
  excludeTags: string[];
}

export interface ClientInput {
  name: string;
  url: string;
  username: string;
  /** Omit on update to keep the stored password. */
  password?: string;
  authMode?: AuthMode;
  allowUnscopedDeletion?: boolean;
  holdTag?: string;
  /** Omit on update to keep the stored key. */
  apiKey?: string;
  enabled: boolean;
  includeCategories: string[];
  excludeCategories: string[];
  includeTags: string[];
  excludeTags: string[];
}

export type RuleInput = Omit<RuleConfig, 'id'>;

export interface TrackedTorrent {
  id: number;
  clientId: number;
  hash: string;
  addedOn: number;
  name: string;
  trackerHost: string | null;
  category: string;
  ruleId: number | null;
  ruleName: string | null;
  requiredRatio: number | null;
  requiredSeedSeconds: number | null;
  graceSeconds: number | null;
  action: CleanupAction | null;
  torrentState: string | null;
  ratio: number | null;
  seedingSeconds: number | null;
  countdownSeconds: number | null;
  state: LifecycleState;
  reason: string;
  blockedReason: string | null;
  eligibility: EligibilitySnapshot | null;
  evidence: Evidence;
  dryRunLogged: boolean;
  cleanupAttempts: number;
  nextAttemptAt: number | null;
  completedAt: number | null;
  firstSeenAt: number;
  lastObservedAt: number;
  /** Content size as last reported by the client. */
  sizeBytes: number | null;
}

export type NewTracked = Omit<TrackedTorrent, 'id'>;

export interface HistoryEntry {
  id: number;
  at: number;
  clientId: number | null;
  clientName: string;
  torrentName: string;
  hash: string;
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
  /** Size of the torrent's content, recorded at cleanup time (null for older entries or dry-runs). */
  sizeBytes: number | null;
  /** When the torrent first met its requirements locally (null for older entries). */
  eligibleAt: number | null;
  requiredRatio: number | null;
  requiredSeedSeconds: number | null;
  uploadedBytes: number | null;
}

export type EventKind = 'hold_released' | 'announce_observed' | 'reset_rejected' | 'gap_reset' | 'tracker_blocked' | 'revalidation_veto';

export interface Snapshot {
  at: number;
  clientId: number;
  ok: boolean;
  pollMs: number | null;
  seeding: number;
  awaiting: number;
  observed: number;
  ready: number;
  blocked: number;
  completed: number;
  /** Free disk space reported by the client (null if unknown). */
  freeBytes: number | null;
}

const json = (v: unknown) => JSON.stringify(v);
const arr = (v: unknown): string[] => JSON.parse(String(v)) as string[];
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export class Store {
  constructor(
    private readonly db: DatabaseSync,
    private readonly secrets: Secrets,
    private readonly envDefaults: Partial<Settings> = {},
  ) {}

  // ---- settings ----

  getSettings(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Row[];
    const stored: Record<string, unknown> = {};
    for (const r of rows) stored[String(r.key)] = JSON.parse(String(r.value));
    return { ...DEFAULT_SETTINGS, ...this.envDefaults, ...stored } as Settings;
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const stmt = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) stmt.run(k, json(v));
    return this.getSettings();
  }

  // ---- clients ----

  private toClient(r: Row): ClientRecord {
    return {
      id: Number(r.id),
      name: String(r.name),
      url: String(r.url),
      username: String(r.username),
      authMode: String(r.auth_mode) as AuthMode,
      allowUnscopedDeletion: r.allow_unscoped_deletion === 1,
      holdTag: String(r.hold_tag ?? ''),
      enabled: r.enabled === 1,
      includeCategories: arr(r.include_categories),
      excludeCategories: arr(r.exclude_categories),
      includeTags: arr(r.include_tags),
      excludeTags: arr(r.exclude_tags),
    };
  }

  listClients(): ClientRecord[] {
    return (this.db.prepare('SELECT * FROM clients ORDER BY name').all() as Row[]).map((r) => this.toClient(r));
  }

  getClient(id: number): ClientRecord | null {
    const r = this.db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toClient(r) : null;
  }

  /** Decrypted only at the moment a connection is made. */
  getClientPassword(id: number): string | null {
    const r = this.db.prepare('SELECT password_enc FROM clients WHERE id = ?').get(id) as Row | undefined;
    return r ? this.secrets.decrypt(String(r.password_enc)) : null;
  }

  getClientApiKey(id: number): string {
    const r = this.db.prepare('SELECT api_key_enc FROM clients WHERE id = ?').get(id) as Row | undefined;
    return r && r.api_key_enc ? this.secrets.decrypt(String(r.api_key_enc)) : '';
  }

  createClient(input: ClientInput): ClientRecord {
    const res = this.db
      .prepare(
        `INSERT INTO clients (name, url, username, password_enc, api_key_enc, auth_mode, allow_unscoped_deletion, hold_tag, enabled, include_categories, exclude_categories, include_tags, exclude_tags, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.url,
        input.username,
        this.secrets.encrypt(input.authMode === 'apiKey' ? '' : (input.password ?? '')),
        input.authMode === 'apiKey' && input.apiKey ? this.secrets.encrypt(input.apiKey) : '',
        input.authMode ?? 'password',
        input.allowUnscopedDeletion ? 1 : 0,
        input.holdTag ?? '',
        input.enabled ? 1 : 0,
        json(input.includeCategories),
        json(input.excludeCategories),
        json(input.includeTags),
        json(input.excludeTags),
        Date.now(),
      );
    return this.getClient(Number(res.lastInsertRowid))!;
  }

  updateClient(id: number, input: ClientInput): ClientRecord | null {
    if (!this.getClient(id)) return null;
    this.db
      .prepare(
        `UPDATE clients SET name = ?, url = ?, username = ?, enabled = ?, include_categories = ?, exclude_categories = ?, include_tags = ?, exclude_tags = ? WHERE id = ?`,
      )
      .run(
        input.name,
        input.url,
        input.username,
        input.enabled ? 1 : 0,
        json(input.includeCategories),
        json(input.excludeCategories),
        json(input.includeTags),
        json(input.excludeTags),
        id,
      );
    this.db.prepare('UPDATE clients SET auth_mode = ?, allow_unscoped_deletion = ?, hold_tag = ? WHERE id = ?').run(input.authMode ?? 'password', input.allowUnscopedDeletion ? 1 : 0, input.holdTag ?? '', id);
    if (input.authMode !== 'apiKey') {
      this.db.prepare("UPDATE clients SET api_key_enc = '' WHERE id = ?").run(id);
    } else if (input.authMode === 'apiKey' && input.apiKey) {
      this.db.prepare('UPDATE clients SET api_key_enc = ? WHERE id = ?').run(this.secrets.encrypt(input.apiKey), id);
    }
    if (input.authMode !== 'apiKey' && input.password !== undefined && input.password !== '') {
      this.db.prepare('UPDATE clients SET password_enc = ? WHERE id = ?').run(this.secrets.encrypt(input.password), id);
    }
    return this.getClient(id);
  }

  deleteClient(id: number): boolean {
    return this.db.prepare('DELETE FROM clients WHERE id = ?').run(id).changes > 0;
  }

  // ---- rules ----

  private toRule(r: Row): RuleConfig {
    return {
      id: Number(r.id),
      clientId: Number(r.client_id),
      name: String(r.name),
      hosts: arr(r.hosts),
      minRatio: Number(r.min_ratio),
      minSeedSeconds: Number(r.min_seed_seconds),
      graceSeconds: Number(r.grace_seconds),
      action: String(r.action) as CleanupAction,
      enabled: r.enabled === 1,
      hardLimitSeconds: num(r.hard_limit_seconds),
      diskGuardBytes: num(r.disk_guard_bytes),
    };
  }

  listRules(clientId?: number): RuleConfig[] {
    const rows = (
      clientId === undefined
        ? this.db.prepare('SELECT * FROM rules ORDER BY name').all()
        : this.db.prepare('SELECT * FROM rules WHERE client_id = ? ORDER BY name').all(clientId)
    ) as Row[];
    return rows.map((r) => this.toRule(r));
  }

  createRule(input: RuleInput): RuleConfig {
    const res = this.db
      .prepare('INSERT INTO rules (client_id, name, hosts, min_ratio, min_seed_seconds, grace_seconds, action, enabled, hard_limit_seconds, disk_guard_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.clientId, input.name, json(input.hosts), input.minRatio, input.minSeedSeconds, input.graceSeconds, input.action, input.enabled ? 1 : 0, input.hardLimitSeconds, input.diskGuardBytes);
    return { id: Number(res.lastInsertRowid), ...input };
  }

  updateRule(id: number, input: RuleInput): RuleConfig | null {
    const res = this.db
      .prepare('UPDATE rules SET client_id = ?, name = ?, hosts = ?, min_ratio = ?, min_seed_seconds = ?, grace_seconds = ?, action = ?, enabled = ?, hard_limit_seconds = ?, disk_guard_bytes = ? WHERE id = ?')
      .run(input.clientId, input.name, json(input.hosts), input.minRatio, input.minSeedSeconds, input.graceSeconds, input.action, input.enabled ? 1 : 0, input.hardLimitSeconds, input.diskGuardBytes, id);
    return res.changes > 0 ? { id, ...input } : null;
  }

  // ---- disk guards ----

  getGuard(ruleId: number): { trippedAt: number } | null {
    const r = this.db.prepare('SELECT tripped_at FROM disk_guards WHERE rule_id = ?').get(ruleId) as Row | undefined;
    return r ? { trippedAt: Number(r.tripped_at) } : null;
  }

  tripGuard(ruleId: number, at: number): void {
    this.db.prepare('INSERT OR REPLACE INTO disk_guards (rule_id, tripped_at) VALUES (?, ?)').run(ruleId, at);
  }

  releaseGuard(ruleId: number): void {
    this.db.prepare('DELETE FROM disk_guards WHERE rule_id = ?').run(ruleId);
  }

  listGuards(): Array<{ ruleId: number; trippedAt: number }> {
    return (this.db.prepare('SELECT rule_id, tripped_at FROM disk_guards').all() as Row[]).map((r) => ({ ruleId: Number(r.rule_id), trippedAt: Number(r.tripped_at) }));
  }

  deleteRule(id: number): boolean {
    return this.db.prepare('DELETE FROM rules WHERE id = ?').run(id).changes > 0;
  }

  // ---- tracked torrents ----

  private toTracked(r: Row): TrackedTorrent {
    return {
      id: Number(r.id),
      clientId: Number(r.client_id),
      hash: String(r.hash),
      addedOn: Number(r.added_on),
      name: String(r.name),
      trackerHost: str(r.tracker_host),
      category: String(r.category),
      ruleId: num(r.rule_id),
      ruleName: str(r.rule_name),
      requiredRatio: num(r.required_ratio),
      requiredSeedSeconds: num(r.required_seed_seconds),
      graceSeconds: num(r.grace_seconds),
      action: str(r.action) as CleanupAction | null,
      torrentState: str(r.torrent_state),
      ratio: num(r.ratio),
      seedingSeconds: num(r.seeding_seconds),
      countdownSeconds: num(r.countdown_seconds),
      state: String(r.state) as LifecycleState,
      reason: String(r.reason),
      blockedReason: str(r.blocked_reason),
      eligibility: r.eligibility ? (JSON.parse(String(r.eligibility)) as EligibilitySnapshot) : null,
      evidence: JSON.parse(String(r.evidence)) as Evidence,
      dryRunLogged: r.dry_run_logged === 1,
      cleanupAttempts: Number(r.cleanup_attempts),
      nextAttemptAt: num(r.next_attempt_at),
      completedAt: num(r.completed_at),
      firstSeenAt: Number(r.first_seen_at),
      lastObservedAt: Number(r.last_observed_at),
      sizeBytes: num(r.size_bytes),
    };
  }

  listTracked(clientId?: number): TrackedTorrent[] {
    const rows = (
      clientId === undefined
        ? this.db.prepare('SELECT * FROM torrents ORDER BY name').all()
        : this.db.prepare('SELECT * FROM torrents WHERE client_id = ? ORDER BY name').all(clientId)
    ) as Row[];
    return rows.map((r) => this.toTracked(r));
  }

  getTracked(id: number): TrackedTorrent | null {
    const r = this.db.prepare('SELECT * FROM torrents WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toTracked(r) : null;
  }

  findTracked(clientId: number, hash: string, addedOn: number): TrackedTorrent | null {
    const r = this.db.prepare('SELECT * FROM torrents WHERE client_id = ? AND hash = ? AND added_on = ?').get(clientId, hash, addedOn) as Row | undefined;
    return r ? this.toTracked(r) : null;
  }

  /** Insert or update by (client, hash, added_on); returns the stored row. */
  saveTracked(t: NewTracked): TrackedTorrent {
    this.db
      .prepare(
        `INSERT INTO torrents (client_id, hash, added_on, name, tracker_host, category, rule_id, rule_name, required_ratio, required_seed_seconds,
           grace_seconds, action, torrent_state, ratio, seeding_seconds, countdown_seconds, state, reason, blocked_reason, eligibility, evidence,
           dry_run_logged, cleanup_attempts, next_attempt_at, completed_at, first_seen_at, last_observed_at, size_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(client_id, hash, added_on) DO UPDATE SET
           name = excluded.name, tracker_host = excluded.tracker_host, category = excluded.category, rule_id = excluded.rule_id,
           rule_name = excluded.rule_name, required_ratio = excluded.required_ratio, required_seed_seconds = excluded.required_seed_seconds,
           grace_seconds = excluded.grace_seconds, action = excluded.action, torrent_state = excluded.torrent_state, ratio = excluded.ratio,
           seeding_seconds = excluded.seeding_seconds, countdown_seconds = excluded.countdown_seconds, state = excluded.state,
           reason = excluded.reason, blocked_reason = excluded.blocked_reason, eligibility = excluded.eligibility, evidence = excluded.evidence,
           dry_run_logged = excluded.dry_run_logged, cleanup_attempts = excluded.cleanup_attempts, next_attempt_at = excluded.next_attempt_at,
           completed_at = excluded.completed_at, last_observed_at = excluded.last_observed_at, size_bytes = excluded.size_bytes`,
      )
      .run(
        t.clientId, t.hash, t.addedOn, t.name, t.trackerHost, t.category, t.ruleId, t.ruleName, t.requiredRatio, t.requiredSeedSeconds,
        t.graceSeconds, t.action, t.torrentState, t.ratio, t.seedingSeconds, t.countdownSeconds, t.state, t.reason, t.blockedReason,
        t.eligibility ? json(t.eligibility) : null, json(t.evidence), t.dryRunLogged ? 1 : 0, t.cleanupAttempts, t.nextAttemptAt,
        t.completedAt, t.firstSeenAt, t.lastObservedAt, t.sizeBytes,
      );
    return this.findTracked(t.clientId, t.hash, t.addedOn)!;
  }

  deleteTracked(id: number): void {
    this.db.prepare('DELETE FROM torrents WHERE id = ?').run(id);
  }

  // ---- history ----

  addHistory(e: Omit<HistoryEntry, 'id'>): void {
    this.db
      .prepare(
        `INSERT INTO history (at, client_id, client_name, torrent_name, hash, tracker_host, rule_name, ratio, seeding_seconds,
           eligibility_reason, evidence, action, dry_run, result, error, size_bytes, eligible_at, required_ratio, required_seed_seconds, uploaded_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.at, e.clientId, e.clientName, e.torrentName, e.hash, e.trackerHost, e.ruleName, e.ratio, e.seedingSeconds,
        e.eligibilityReason, e.evidence ? json(e.evidence) : null, e.action, e.dryRun ? 1 : 0, e.result, e.error, e.sizeBytes,
        e.eligibleAt, e.requiredRatio, e.requiredSeedSeconds, e.uploadedBytes,
      );
  }

  listHistory(limit: number, offset: number): { total: number; entries: HistoryEntry[] } {
    const total = Number((this.db.prepare('SELECT COUNT(*) AS n FROM history').get() as Row).n);
    const rows = this.db.prepare('SELECT * FROM history ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset) as Row[];
    return { total, entries: rows.map((r) => this.toHistory(r)) };
  }

  /** All history entries at or after `since`, oldest first (for metrics). */
  historySince(since: number): HistoryEntry[] {
    return (this.db.prepare('SELECT * FROM history WHERE at >= ? ORDER BY at ASC').all(since) as Row[]).map((r) => this.toHistory(r));
  }

  private toHistory(r: Row): HistoryEntry {
    return {
      id: Number(r.id),
      at: Number(r.at),
      clientId: num(r.client_id),
      clientName: String(r.client_name),
      torrentName: String(r.torrent_name),
      hash: String(r.hash),
      trackerHost: str(r.tracker_host),
      ruleName: str(r.rule_name),
      ratio: num(r.ratio),
      seedingSeconds: num(r.seeding_seconds),
      eligibilityReason: str(r.eligibility_reason),
      evidence: r.evidence ? (JSON.parse(String(r.evidence)) as Evidence) : null,
      action: String(r.action) as CleanupAction,
      dryRun: r.dry_run === 1,
      result: String(r.result) as HistoryEntry['result'],
      error: str(r.error),
      sizeBytes: num(r.size_bytes),
      eligibleAt: num(r.eligible_at),
      requiredRatio: num(r.required_ratio),
      requiredSeedSeconds: num(r.required_seed_seconds),
      uploadedBytes: num(r.uploaded_bytes),
    };
  }

  // ---- events ----

  addEvent(at: number, clientId: number, kind: EventKind): void {
    this.db.prepare('INSERT INTO events (at, client_id, kind) VALUES (?, ?, ?)').run(at, clientId, kind);
  }

  eventCountsSince(since: number, clientId?: number): Record<string, number> {
    const rows = (clientId === undefined
      ? this.db.prepare('SELECT kind, COUNT(*) AS n FROM events WHERE at >= ? GROUP BY kind').all(since)
      : this.db.prepare('SELECT kind, COUNT(*) AS n FROM events WHERE at >= ? AND client_id = ? GROUP BY kind').all(since, clientId)) as Row[];
    return Object.fromEntries(rows.map((r) => [String(r.kind), Number(r.n)]));
  }

  // ---- snapshots ----

  addSnapshot(s: Snapshot): void {
    this.db
      .prepare('INSERT INTO snapshots (at, client_id, ok, poll_ms, seeding, awaiting, observed, ready, blocked, completed, free_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.at, s.clientId, s.ok ? 1 : 0, s.pollMs, s.seeding, s.awaiting, s.observed, s.ready, s.blocked, s.completed, s.freeBytes);
  }

  snapshotsSince(since: number): Snapshot[] {
    const rows = this.db.prepare('SELECT * FROM snapshots WHERE at >= ? ORDER BY at ASC').all(since) as Row[];
    return rows.map((r) => ({
      at: Number(r.at), clientId: Number(r.client_id), ok: r.ok === 1, pollMs: num(r.poll_ms),
      seeding: Number(r.seeding), awaiting: Number(r.awaiting), observed: Number(r.observed),
      ready: Number(r.ready), blocked: Number(r.blocked), completed: Number(r.completed), freeBytes: num(r.free_bytes),
    }));
  }

  pruneHistory(retentionDays: number, now: number): number {
    if (retentionDays <= 0) return 0;
    this.db.prepare('DELETE FROM snapshots WHERE at < ?').run(now - retentionDays * 86_400_000);
    this.db.prepare('DELETE FROM events WHERE at < ?').run(now - retentionDays * 86_400_000);
    return Number(this.db.prepare('DELETE FROM history WHERE at < ?').run(now - retentionDays * 86_400_000).changes);
  }

  // ---- users and sessions ----

  hasUsers(): boolean {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as Row).n) > 0;
  }

  getPasswordHash(username: string): string | null {
    const r = this.db.prepare('SELECT password_hash FROM users WHERE username = ?').get(username) as Row | undefined;
    return r ? String(r.password_hash) : null;
  }

  upsertUser(username: string, passwordHash: string): void {
    this.db
      .prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash')
      .run(username, passwordHash, Date.now());
  }

  createSession(tokenHash: string, username: string, expiresAt: number): void {
    this.db.prepare('INSERT INTO sessions (token_hash, username, expires_at) VALUES (?, ?, ?)').run(tokenHash, username, expiresAt);
  }

  getSession(tokenHash: string, now: number): string | null {
    const r = this.db.prepare('SELECT username, expires_at FROM sessions WHERE token_hash = ?').get(tokenHash) as Row | undefined;
    if (!r || Number(r.expires_at) < now) return null;
    return String(r.username);
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteSessionsFor(username: string): void {
    this.db.prepare('DELETE FROM sessions WHERE username = ?').run(username);
  }

  pruneSessions(now: number): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  }
}
