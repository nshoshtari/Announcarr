import { describe, expect, it } from 'vitest';
import { blockedCategory, buildMetrics } from './metrics.js';
import { setup, torrent } from './testkit.js';

describe('metrics', () => {
  it('records snapshots at most every five minutes and builds state trends', async () => {
    const s = setup();
    s.fake.add(torrent());
    await s.step(0);
    await s.step(60); // throttled
    await s.step(300);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(s.store.snapshotsSince(0)).toHaveLength(2);
    expect(m.current.states.seeding).toBe(1);
    expect(m.current.clients[0]).toMatchObject({ name: 'local', state: 'ok', torrentCount: 1 });
    expect(m.trends.states.at(-1)).toMatchObject({ seeding: 1 });
    expect(m.trends.uptime[0]).toMatchObject({ samples: 2, uptimePct: 100 });
  });

  it('tracks client downtime as reduced uptime', async () => {
    const s = setup();
    s.fake.add(torrent());
    await s.step(0);
    s.fake.down = true;
    await s.step(300);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.trends.uptime[0]).toMatchObject({ samples: 2, uptimePct: 50 });
    expect(m.current.clients[0]!.state).toBe('error');
  });

  it('counts removals, failures and only deleted-file sizes as space freed', async () => {
    const s = setup({ client: { allowUnscopedDeletion: true } });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ hash: 'a1', size: 5_000 }));
    s.fake.add(torrent({ hash: 'b2', size: 700 }));
    s.fake.add(torrent({ hash: 'c3', size: 11 }));
    await s.step(0);
    const [a, b, c] = s.store.listTracked(s.client.id).map((r) => r.id);
    await s.poller.removeManually([a!], true);
    await s.poller.removeManually([b!], false);
    s.fake.stopError = new Error('boom');
    await s.poller.removeManually([c!], false);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.cleanup.totals).toMatchObject({ removed: 2, removedWithFiles: 1, manual: 2, failed: 1, bytesFreed: 5_000, dryRun: 0 });
    expect(m.cleanup.series.reduce((n, x) => n + x.bytesFreed, 0)).toBe(5_000);
  });

  it('keeps dry-run decisions out of the real totals', async () => {
    const s = setup({ dryRun: true });
    s.fake.add(torrent({ ratio: 1.04, uploaded: 1040, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    await s.step(60, { reannounceSeconds: 3600 });
    await s.step(60, { reannounceSeconds: 3540 });
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.cleanup.totals).toMatchObject({ dryRun: 1, removed: 0, stopped: 0, bytesFreed: 0 });
  });
});


const eligibleFor = (size: number) => ({ ratio: 1.04, uploaded: Math.round(size * 1.04), size });
const eligible = eligibleFor(1_000);
async function reachReady(s: ReturnType<typeof setup>) {
  await s.step(0, { reannounceSeconds: 3240 });
  await s.step(60, { reannounceSeconds: 20 });
  await s.step(60, { reannounceSeconds: 3600 });
  await s.step(60, { reannounceSeconds: 3540 });
}

describe('lifecycle metrics', () => {
  it('measures time to cleanup, over-seeding, uploads and per-tracker and per-rule results', async () => {
    const s = setup({ rule: { action: 'remove', name: 'Tracker rule' } });
    s.fake.add(torrent({ ...eligible }));
    await reachReady(s);
    expect(s.fake.calls).toEqual(['remove:aaaa:false']);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    const c = m.cleanup;
    expect(c.timeToCleanup).toMatchObject({ samples: 1, medianSeconds: 180 });
    expect(c.timeToCleanup.buckets[0]).toEqual({ label: '< 1 h', count: 1 });
    expect(c.overSeeding).toMatchObject({ samples: 1, medianRatioMultiple: 1.04 });
    expect(c.uploadedBytes).toBe(1040);
    expect(c.byTracker[0]).toMatchObject({ key: 'tracker.example.org', removed: 1, bytesFreed: 0 });
    expect(c.byRule[0]).toMatchObject({ key: 'local / Tracker rule', removed: 1 });
    expect(c.finalRatio.find((b) => b.label === '1–1.5')!.count).toBe(1);
  });

  it('records announce, rejected-reset and gap events', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible }));
    await s.step(0, { reannounceSeconds: 3240 });
    await s.step(60, { reannounceSeconds: 3600 }); // reset far from due: rejected
    await s.step(60, { reannounceSeconds: 20 });
    await s.step(60, { reannounceSeconds: 3600 }); // scheduled announce
    await s.step(600, { reannounceSeconds: 3000 }); // long gap
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.lifecycle).toMatchObject({ announcesObserved: 1, resetsRejected: 1, gapResets: 1 });
  });

  it('reports space waiting to be freed and groups blocked reasons', async () => {
    const s = setup({ rule: { action: 'remove_with_files' }, client: { allowUnscopedDeletion: true } });
    s.fake.add(torrent({ ...eligibleFor(4_000) }));
    await reachReady(s); // deleting files is not enabled, so it blocks
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.current.waitingBytes).toMatchObject({ blocked: 4_000, ready: 0 });
    expect(m.current.blocked).toEqual([{ label: 'File deletion not enabled in Settings', count: 1 }]);
    expect(blockedCategory('Ambiguous rules: a, b')).toBe('Ambiguous rules');
    expect(blockedCategory('The tracker currently in use is not covered by the matching rule.')).toBe('Tracker host not covered by the rule');
    expect(blockedCategory(null)).toBe('Other');
  });

  it('records client free space in snapshots', async () => {
    const s = setup();
    s.fake.freeSpace = 9_000_000;
    s.fake.add(torrent());
    await s.step(0);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.current.clients[0]!.freeBytes).toBe(9_000_000);
    expect(m.trends.freeBytes.at(-1)).toMatchObject({ bytes: 9_000_000 });
  });

  it('summarises failures and torrents that succeeded after a retry', async () => {
    const s = setup({ rule: { action: 'remove' } });
    s.fake.add(torrent({ ...eligible }));
    s.fake.stopError = new Error('connection refused');
    await reachReady(s);
    s.fake.stopError = null;
    await s.step(120);
    await s.step(120);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.cleanup.failures.byError).toEqual([{ label: 'connection refused', count: 1 }]);
    expect(m.cleanup.failures.retriedThenSucceeded).toBe(1);
    expect(m.cleanup.totals).toMatchObject({ failed: 1, removed: 1 });
  });
});

describe('metrics per client', () => {
  it('limits every figure to the selected client and lists all clients as options', async () => {
    const a = setup({ rule: { action: 'remove' } });
    const other = a.store.createClient({ name: 'seedbox', url: 'http://other:8080', username: 'u', password: 'p-secret-1', authMode: 'password', enabled: true, includeCategories: [], excludeCategories: [], includeTags: [], excludeTags: [] });
    a.store.createRule({ clientId: other.id, name: 'Other rule', hosts: ['tracker.example.org'], minRatio: 1, minSeedSeconds: 6 * 86400, graceSeconds: 0, action: 'remove', enabled: true, hardLimitSeconds: null, diskGuardBytes: null });
    const second = new (await import('./testkit.js')).FakeClient();
    a.fakes.set(other.id, second);
    a.fake.add(torrent({ ...eligible }));
    second.add(torrent({ ...eligible, hash: 'bbbb' }));
    await a.step(0, { reannounceSeconds: 3240 });
    second.patch('bbbb', { reannounceSeconds: 3240 });
    await a.step(60, { reannounceSeconds: 20 });
    await a.step(60, { reannounceSeconds: 3600 });
    await a.step(60, { reannounceSeconds: 3540 });
    const all = buildMetrics(a.store, a.poller, '24h', a.clock.t);
    const one = buildMetrics(a.store, a.poller, '24h', a.clock.t, a.client.id);
    expect(all.cleanup.totals.removed + all.cleanup.totals.stopped).toBeGreaterThanOrEqual(1);
    expect(one.clientId).toBe(a.client.id);
    expect(one.clientOptions.map((c) => c.name).sort()).toEqual(['local', 'seedbox']);
    expect(one.current.clients.map((c) => c.name)).toEqual(['local']);
    expect(one.trends.uptime.map((u) => u.name)).toEqual(['local']);
    expect(one.cleanup.byRule.every((r) => r.key.startsWith('local /'))).toBe(true);
    const none = buildMetrics(a.store, a.poller, '24h', a.clock.t, 9999);
    expect(none.cleanup.totals.removed).toBe(0);
    expect(none.current.clients).toEqual([]);
  });
});
