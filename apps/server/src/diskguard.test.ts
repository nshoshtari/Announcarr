import { describe, expect, it } from 'vitest';
import { buildMetrics } from './metrics.js';
import { setup, torrent } from './testkit.js';

const GIB = 1024 ** 3;
const LIMIT = 100 * GIB;
const downloading = (hash: string, extra = {}) =>
  torrent({ hash, name: `dl-${hash}`, progress: 0.4, amountLeft: 600, size: 1000, state: 'downloading', reannounceSeconds: null, ...extra });

function guarded(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup({ ...opts, rule: { diskGuardBytes: LIMIT, ...opts.rule } });
  s.store.updateSettings({ allowDeleteFiles: true });
  s.fake.freeSpace = 500 * GIB;
  return s;
}

// The guard only ever gates held (added-paused) torrents; see hold.test.ts. These tests cover its tripped state.
describe('disk space guard state', () => {
  it('trips when free space drops below the limit, is shown in metrics, and never touches started downloads', async () => {
    const s = guarded();
    s.fake.add(downloading('old1'));
    await s.step(0);
    expect(s.store.listGuards()).toEqual([]);
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(downloading('new1')); // started, not held: left alone
    await s.step(60);
    await s.step(60);
    expect(s.store.listGuards()).toHaveLength(1);
    expect(s.fake.calls).toEqual([]);
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.current.guards).toEqual([{ ruleId: s.rule.id, ruleName: 'Example', clientName: 'local', trippedAt: expect.any(Number), thresholdBytes: LIMIT }]);
  });

  it('does nothing while there is enough free space', async () => {
    const s = guarded();
    await s.step(0);
    await s.step(60);
    expect(s.store.listGuards()).toEqual([]);
  });

  it('releases only once free space is comfortably above the limit, then trips again', async () => {
    const s = guarded();
    await s.step(0);
    s.fake.freeSpace = 50 * GIB;
    await s.step(60);
    s.fake.freeSpace = 105 * GIB; // above the limit but inside the margin: still tripped
    await s.step(60);
    expect(s.store.listGuards()).toHaveLength(1);
    s.fake.freeSpace = 120 * GIB; // above limit * 1.1
    await s.step(60);
    expect(s.store.listGuards()).toEqual([]);
    s.fake.freeSpace = 10 * GIB;
    await s.step(60);
    expect(s.store.listGuards()).toHaveLength(1);
  });

  it('does not run when the client reports no free space figure', async () => {
    const s = guarded();
    s.fake.freeSpace = null;
    await s.step(0);
    await s.step(60);
    expect(s.store.listGuards()).toEqual([]);
  });

  it('forgets a tripped guard when the rule drops its limit', async () => {
    const s = guarded();
    await s.step(0);
    s.fake.freeSpace = 50 * GIB;
    await s.step(60);
    expect(s.store.listGuards()).toHaveLength(1);
    s.store.updateRule(s.rule.id, { clientId: s.client.id, name: 'Example', hosts: s.rule.hosts, minRatio: 1, minSeedSeconds: 6 * 86400, graceSeconds: 0, action: 'stop', enabled: true, hardLimitSeconds: null, diskGuardBytes: null });
    await s.step(60);
    expect(s.store.listGuards()).toEqual([]);
  });
});
