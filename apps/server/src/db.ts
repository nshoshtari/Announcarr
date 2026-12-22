import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Forward-only migrations, applied in order and tracked with PRAGMA user_version.
 * Never edit a released migration; append a new one.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    url TEXT NOT NULL,
    username TEXT NOT NULL,
    password_enc TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    include_categories TEXT NOT NULL DEFAULT '[]',
    exclude_categories TEXT NOT NULL DEFAULT '[]',
    include_tags TEXT NOT NULL DEFAULT '[]',
    exclude_tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    hosts TEXT NOT NULL,
    min_ratio REAL NOT NULL,
    min_seed_seconds INTEGER NOT NULL,
    grace_seconds INTEGER NOT NULL DEFAULT 0,
    action TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE torrents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    added_on INTEGER NOT NULL,
    name TEXT NOT NULL,
    tracker_host TEXT,
    category TEXT NOT NULL DEFAULT '',
    rule_id INTEGER,
    rule_name TEXT,
    required_ratio REAL,
    required_seed_seconds INTEGER,
    grace_seconds INTEGER,
    action TEXT,
    torrent_state TEXT,
    ratio REAL,
    seeding_seconds INTEGER,
    countdown_seconds INTEGER,
    state TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    blocked_reason TEXT,
    eligibility TEXT,
    evidence TEXT NOT NULL,
    dry_run_logged INTEGER NOT NULL DEFAULT 0,
    cleanup_attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    completed_at INTEGER,
    first_seen_at INTEGER NOT NULL,
    last_observed_at INTEGER NOT NULL,
    UNIQUE (client_id, hash, added_on)
  );

  CREATE TABLE history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    client_id INTEGER,
    client_name TEXT NOT NULL,
    torrent_name TEXT NOT NULL,
    hash TEXT NOT NULL,
    tracker_host TEXT,
    rule_name TEXT,
    ratio REAL,
    seeding_seconds INTEGER,
    eligibility_reason TEXT,
    evidence TEXT,
    action TEXT NOT NULL,
    dry_run INTEGER NOT NULL,
    result TEXT NOT NULL,
    error TEXT
  );
  CREATE INDEX history_at ON history (at);

  CREATE TABLE users (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `ALTER TABLE clients ADD COLUMN api_key_enc TEXT NOT NULL DEFAULT '';`,
  `ALTER TABLE clients ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'password';
   UPDATE clients SET auth_mode = 'apiKey' WHERE api_key_enc != '';`,
  `ALTER TABLE clients ADD COLUMN allow_unscoped_deletion INTEGER NOT NULL DEFAULT 0;`,
  // Rules now belong to a client. Existing (global) rules are copied to every existing client,
  // so behaviour is unchanged; the global originals are then removed.
  `ALTER TABLE rules ADD COLUMN client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE;
   INSERT INTO rules (name, hosts, min_ratio, min_seed_seconds, grace_seconds, action, enabled, client_id)
     SELECT r.name, r.hosts, r.min_ratio, r.min_seed_seconds, r.grace_seconds, r.action, r.enabled, c.id
     FROM rules r CROSS JOIN clients c WHERE r.client_id IS NULL;
   DELETE FROM rules WHERE client_id IS NULL;
   CREATE INDEX rules_client ON rules (client_id);`,
  // Metrics: torrent size at removal, and periodic per-client snapshots for trends.
  `ALTER TABLE history ADD COLUMN size_bytes INTEGER;
   CREATE TABLE snapshots (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     ok INTEGER NOT NULL,
     poll_ms INTEGER,
     seeding INTEGER NOT NULL DEFAULT 0,
     awaiting INTEGER NOT NULL DEFAULT 0,
     observed INTEGER NOT NULL DEFAULT 0,
     ready INTEGER NOT NULL DEFAULT 0,
     blocked INTEGER NOT NULL DEFAULT 0,
     completed INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX snapshots_at ON snapshots (at);`,
  // More metrics: lifecycle context on history, torrent size on tracked rows, client free space, and lifecycle events.
  `ALTER TABLE history ADD COLUMN eligible_at INTEGER;
   ALTER TABLE history ADD COLUMN required_ratio REAL;
   ALTER TABLE history ADD COLUMN required_seed_seconds INTEGER;
   ALTER TABLE history ADD COLUMN uploaded_bytes INTEGER;
   ALTER TABLE torrents ADD COLUMN size_bytes INTEGER;
   ALTER TABLE snapshots ADD COLUMN free_bytes INTEGER;
   CREATE TABLE events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
     kind TEXT NOT NULL
   );
   CREATE INDEX events_at ON events (at);`,
  // Optional hard limit: delete the torrent and its files once it has seeded this long, regardless of announce evidence.
  `ALTER TABLE rules ADD COLUMN hard_limit_seconds INTEGER;`,
  // Disk space guard: per-rule free-space threshold, and the persisted tripped state.
  `ALTER TABLE rules ADD COLUMN disk_guard_bytes INTEGER;
   CREATE TABLE disk_guards (
     rule_id INTEGER PRIMARY KEY REFERENCES rules(id) ON DELETE CASCADE,
     tripped_at INTEGER NOT NULL
   );`,
  // Torrents carrying this tag were added paused (e.g. by autobrr) and are released, or removed by the disk space guard, by Announcarr.
  `ALTER TABLE clients ADD COLUMN hold_tag TEXT NOT NULL DEFAULT '';`,
];

export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(dataDir, 'announcarr.db'));
  configure(db);
  return db;
}

export function openMemoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  configure(db);
  return db;
}

function configure(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
}

export function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (row.user_version > MIGRATIONS.length) {
    throw new Error(`Database schema version ${row.user_version} is newer than this build supports (${MIGRATIONS.length}).`);
  }
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
