import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { hashPassword } from './security.js';
import { clientInput, setup } from './testkit.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(opts: { users?: boolean; authDisabled?: boolean; setupToken?: string | null } = {}) {
  const s = setup();
  if (opts.users !== false) s.store.upsertUser('admin', await hashPassword('correct horse battery'));
  app = await buildApp({ store: s.store, poller: s.poller, version: '9.9.9', logLevel: 'silent', authDisabled: opts.authDisabled, setupToken: opts.setupToken ?? null });
  return { s, app };
}

async function login(a: FastifyInstance): Promise<string> {
  const res = await a.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct horse battery' } });
  expect(res.statusCode).toBe(200);
  const cookie = String(res.headers['set-cookie']);
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/SameSite=Strict/);
  return cookie.split(';')[0]!;
}

describe('authentication', () => {
  it('requires a session for everything but health and auth endpoints', async () => {
    const { app } = await start();
    for (const url of ['/api/activity', '/api/clients', '/api/rules', '/api/settings', '/api/history', '/api/status']) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/auth/status' })).json()).toMatchObject({ authenticated: false, setupRequired: false });
  });

  it('logs in, serves the API, and logs out', async () => {
    const { app } = await start();
    const cookie = await login(app);
    expect((await app.inject({ url: '/api/activity', headers: { cookie } })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect((await app.inject({ url: '/api/activity', headers: { cookie } })).statusCode).toBe(401);
  });

  it('rejects bad passwords and throttles repeated failures', async () => {
    const { app } = await start();
    const bad = () => app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'nope' } });
    for (let i = 0; i < 5; i++) expect((await bad()).statusCode).toBe(401);
    expect((await bad()).statusCode).toBe(429);
  });

  it('refuses cross-origin state changes', async () => {
    const { app } = await start();
    const cookie = await login(app);
    const res = await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie, origin: 'https://evil.example', host: 'announcarr.local' }, payload: { dryRun: false } });
    expect(res.statusCode).toBe(403);
  });

  it('first-run setup needs the one-time token and works only once', async () => {
    const { app, s } = await start({ users: false, setupToken: 'tok123' });
    expect((await app.inject({ url: '/api/auth/status' })).json().setupRequired).toBe(true);
    const bad = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { token: 'wrong', username: 'me', password: 'a-long-password' } });
    expect(bad.statusCode).toBe(403);
    const weak = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { token: 'tok123', username: 'me', password: 'short' } });
    expect(weak.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { token: 'tok123', username: 'me', password: 'a-long-password' } });
    expect(ok.statusCode).toBe(200);
    expect(s.store.hasUsers()).toBe(true);
    const again = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { token: 'tok123', username: 'x', password: 'another-long-password' } });
    expect(again.statusCode).toBe(409);
  });

  it('does not store the password in plain text', async () => {
    const { s } = await start();
    expect(s.store.getPasswordHash('admin')).toMatch(/^scrypt:/);
    expect(s.store.getPasswordHash('admin')).not.toContain('correct horse');
  });
});

describe('safe defaults and credential handling', () => {
  it('defaults to dry-run with file deletion disabled', async () => {
    const { Store } = await import('./store.js');
    const { Secrets } = await import('./security.js');
    const { openMemoryDatabase } = await import('./db.js');
    const fresh = new Store(openMemoryDatabase(), Secrets.fromKey(Buffer.alloc(32, 1)));
    expect(fresh.getSettings()).toMatchObject({ dryRun: true, allowDeleteFiles: false, defaultCleanupAction: 'stop' });
  });

  it('never returns client passwords, and stores them encrypted', async () => {
    const { app, s } = await start();
    const cookie = await login(app);
    const created = await app.inject({ method: 'POST', url: '/api/clients', headers: { cookie }, payload: clientInput({ name: 'seedbox', password: 'topsecret-pw' }) });
    expect(created.statusCode).toBe(201);
    const list = await app.inject({ url: '/api/clients', headers: { cookie } });
    expect(list.body).not.toContain('topsecret-pw');
    expect(list.body).not.toMatch(/password_enc|api_key_enc|"password":|"apiKey":/);
    const raw = s.db.prepare('SELECT password_enc FROM clients WHERE name = ?').get('seedbox') as { password_enc: string };
    expect(raw.password_enc).not.toContain('topsecret-pw');
    expect(s.store.getClientPassword(created.json().id)).toBe('topsecret-pw');
  });

  it('keeps the stored password when an update omits it', async () => {
    const { app, s } = await start();
    const cookie = await login(app);
    const id = s.client.id;
    const before = s.store.getClientPassword(id);
    const res = await app.inject({ method: 'PUT', url: `/api/clients/${id}`, headers: { cookie }, payload: { ...clientInput({ name: 'renamed' }), password: undefined } });
    expect(res.statusCode).toBe(200);
    expect(s.store.getClientPassword(id)).toBe(before);
  });

  it('validates rules: bare hostnames only, positive thresholds', async () => {
    const { app, s } = await start();
    const cookie = await login(app);
    const base = { clientId: s.client.id, name: 'R', minRatio: 1, minSeedSeconds: 3600, graceSeconds: 0, action: 'stop', enabled: true };
    const post = (hosts: string[], extra = {}) => app!.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...base, hosts, ...extra } });
    expect((await post(['https://tracker.example.org/announce'])).statusCode).toBe(400);
    expect((await post(['tracker.example.org:2710'])).statusCode).toBe(400);
    expect((await post(['tracker.example.org'], { minRatio: 0 })).statusCode).toBe(400);
    expect((await post(['tracker.example.org'], { action: 'nuke' })).statusCode).toBe(400);
    const ok = await post(['Tracker.Example.org', 'tracker.example.org']);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().hosts).toEqual(['tracker.example.org']);
    // A rule must belong to an existing client.
    expect((await post(['tracker.example.org'], { clientId: 9999 })).statusCode).toBe(400);
    expect((await post(['tracker.example.org'], { clientId: undefined })).statusCode).toBe(400);
  });

  it('does not expose tracker URLs or hashes in the activity list', async () => {
    const { app, s } = await start();
    const cookie = await login(app);
    s.fake.add({ ...(await import('./testkit.js')).torrent({ ratio: 1.2, uploaded: 1200 }) });
    await s.step(0);
    const body = (await app.inject({ url: '/api/activity', headers: { cookie } })).body;
    expect(body).toContain('tracker.example.org');
    expect(body).not.toMatch(/https?:\/\/|\/announce|passkey/i);
    expect(JSON.parse(body).torrents[0]).toHaveProperty('state', 'AWAITING_ANNOUNCE');
  });

  it('includes a checklist in the torrent detail, reflecting dry-run', async () => {
    const { app, s } = await start();
    const cookie = await login(app);
    s.fake.add((await import('./testkit.js')).torrent({ ratio: 1.2, uploaded: 1200 }));
    await s.step(0);
    const id = (await app.inject({ url: '/api/activity', headers: { cookie } })).json().torrents[0].id;
    const detail = (await app.inject({ url: `/api/activity/${id}`, headers: { cookie } })).json();
    expect(detail.checklist.map((x: { id: string; status: string }) => `${x.id}:${x.status}`)).toEqual([
      'requirement:done', 'blockers:done', 'announce:current', 'confirmation:pending', 'grace:pending', 'cleanup:pending',
    ]);
  });

  it('settings changes persist and validate', async () => {
    const { app } = await start();
    const cookie = await login(app);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: { pollIntervalSeconds: 1 } })).statusCode).toBe(400);
    const res = await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: { dryRun: false, historyRetentionDays: 30 } });
    expect(res.json()).toMatchObject({ dryRun: false, historyRetentionDays: 30 });
  });
});

describe('API key clients', () => {
  it('stores the key encrypted, never returns it, and keeps it when omitted on update', async () => {
    const { app, s } = await start();
    const cookie = await login(app);
    const created = await app.inject({ method: 'POST', url: '/api/clients', headers: { cookie }, payload: clientInput({ name: 'key', authMode: 'apiKey', apiKey: 'qbt_supersecret' }) });
    expect(created.statusCode).toBe(201);
    expect(created.json().authMode).toBe('apiKey');
    expect(created.body).not.toContain('qbt_supersecret');
    const id = created.json().id;
    expect(s.store.getClientApiKey(id)).toBe('qbt_supersecret');
    const raw = s.db.prepare('SELECT api_key_enc FROM clients WHERE id = ?').get(id) as { api_key_enc: string };
    expect(raw.api_key_enc).not.toContain('qbt_supersecret');
    await app.inject({ method: 'PUT', url: `/api/clients/${id}`, headers: { cookie }, payload: clientInput({ name: 'key', authMode: 'apiKey' }) });
    expect(s.store.getClientApiKey(id)).toBe('qbt_supersecret');
    await app.inject({ method: 'PUT', url: `/api/clients/${id}`, headers: { cookie }, payload: clientInput({ name: 'key', authMode: 'password' }) });
    expect(s.store.getClientApiKey(id)).toBe('');
  });
});

describe('manual removal endpoint', () => {
  it('requires a session and validates input', async () => {
    const { app } = await start();
    expect((await app.inject({ method: 'POST', url: '/api/activity/remove', payload: { ids: [1] } })).statusCode).toBe(401);
    const cookie = await login(app);
    const bad = await app.inject({ method: 'POST', url: '/api/activity/remove', headers: { cookie }, payload: { ids: [] } });
    expect(bad.statusCode).toBe(400);
    const none = await app.inject({ method: 'POST', url: '/api/activity/remove', headers: { cookie }, payload: { ids: [42] } });
    expect(none.json()).toEqual({ results: [{ id: 42, name: null, ok: false, error: 'Torrent is no longer tracked.' }] });
  });
});

describe('metrics endpoint', () => {
  it('requires a session and validates the range', async () => {
    const { app } = await start();
    expect((await app.inject({ url: '/api/metrics' })).statusCode).toBe(401);
    const cookie = await login(app);
    expect((await app.inject({ url: '/api/metrics?range=1y', headers: { cookie } })).statusCode).toBe(400);
    const ok = await app.inject({ url: '/api/metrics?range=7d', headers: { cookie } });
    expect(ok.json()).toMatchObject({ range: '7d', cleanup: { totals: { removed: 0 } } });
  });
});

describe('rule hard limit validation', () => {
  it('requires the hard limit to exceed the minimum seeding time', async () => {
    const { s, app } = await start();
    const cookie = await login(app);
    const body = { clientId: s.client.id, name: 'HL', hosts: ['t.example.org'], minRatio: 1, minSeedSeconds: 3600, graceSeconds: 0, action: 'stop' };
    const bad = await app.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...body, hardLimitSeconds: 3600 } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...body, hardLimitSeconds: 7200 } });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ hardLimitSeconds: 7200 });
    const none = await app.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...body, name: 'HL2' } });
    expect(none.json()).toMatchObject({ hardLimitSeconds: null });
  });
});

describe('rule disk guard validation', () => {
  it('stores an optional disk guard threshold', async () => {
    const { s, app } = await start();
    const cookie = await login(app);
    const body = { clientId: s.client.id, name: 'G', hosts: ['t.example.org'], minRatio: 1, minSeedSeconds: 3600, graceSeconds: 0, action: 'stop' };
    const ok = await app.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...body, diskGuardBytes: 200 * 1024 ** 3 } });
    expect(ok.json()).toMatchObject({ diskGuardBytes: 200 * 1024 ** 3 });
    expect((await app.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...body, name: 'G2', diskGuardBytes: -5 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/rules', headers: { cookie }, payload: { ...body, name: 'G3' } })).json()).toMatchObject({ diskGuardBytes: null });
  });
});
