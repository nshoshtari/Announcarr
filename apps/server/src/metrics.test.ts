import { describe, expect, it } from 'vitest';
import { buildMetrics } from './metrics.js';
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
