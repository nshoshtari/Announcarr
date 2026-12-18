import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrate } from './db.js';

describe('migrations', () => {
  it('copies existing global rules to every client and drops the originals', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    // Build the schema as it was before rules belonged to a client.
    const beforeRules = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN client_id'));
    for (let v = 0; v < beforeRules; v++) db.exec(MIGRATIONS[v]!);
    db.exec(`PRAGMA user_version = ${beforeRules}`);
    const addClient = db.prepare("INSERT INTO clients (name, url, username, password_enc, created_at) VALUES (?, 'http://x', 'u', 'x', 0)");
    addClient.run('a');
    addClient.run('b');
    db.prepare("INSERT INTO rules (name, hosts, min_ratio, min_seed_seconds, grace_seconds, action, enabled) VALUES ('TL', '[\"t.example.org\"]', 1, 3600, 0, 'stop', 1)").run();

    migrate(db);

    const rows = db.prepare('SELECT client_id, name, min_ratio FROM rules ORDER BY client_id').all() as Array<{ client_id: number; name: string; min_ratio: number }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.name)).toEqual(['TL', 'TL']);
    expect(new Set(rows.map((r) => r.client_id)).size).toBe(2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM rules WHERE client_id IS NULL').get()).toEqual({ n: 0 });
  });

  it('removes a client\'s rules when the client is deleted', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
    db.exec("INSERT INTO clients (name, url, username, password_enc, created_at) VALUES ('a', 'http://x', 'u', 'x', 0)");
    db.exec("INSERT INTO rules (client_id, name, hosts, min_ratio, min_seed_seconds, grace_seconds, action, enabled) VALUES (1, 'TL', '[]', 1, 3600, 0, 'stop', 1)");
    db.exec('DELETE FROM clients WHERE id = 1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM rules').get()).toEqual({ n: 0 });
  });
});
