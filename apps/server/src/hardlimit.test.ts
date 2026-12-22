import { describe, expect, it } from 'vitest';
import { buildMetrics } from './metrics.js';
import { setup, torrent } from './testkit.js';

const DAY = 86_400;
const limitRule = { action: 'stop' as const, hardLimitSeconds: 10 * DAY };
const only = (s: ReturnType<typeof setup>) => s.store.listTracked(s.client.id);

describe('hard limit', () => {
  it('deletes the torrent and its files once it has seeded long enough, without any announce evidence', async () => {
    const s = setup({ rule: limitRule, client: { includeCategories: ['tv'] } });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ seedingSeconds: 11 * DAY, size: 5_000 }));
    await s.step(0);
    expect(s.fake.calls).toEqual(['remove:aaaa:true']); // the rule's own action is "stop"
    expect(only(s)[0]).toMatchObject({ state: 'COMPLETED', action: 'remove_with_files' });
    const h = s.store.listHistory(5, 0).entries[0]!;
    expect(h).toMatchObject({ result: 'success', action: 'remove_with_files', ruleName: 'Example (hard limit)', sizeBytes: 5_000 });
    const m = buildMetrics(s.store, s.poller, '24h', s.clock.t);
    expect(m.cleanup.totals).toMatchObject({ removed: 1, removedWithFiles: 1, hardLimit: 1, bytesFreed: 5_000 });
    expect(m.cleanup.timeToCleanup.samples).toBe(0); // bypasses the announce lifecycle
  });

  it('does nothing below the limit', async () => {
    const s = setup({ rule: limitRule, client: { includeCategories: ['tv'] } });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ seedingSeconds: 9 * DAY }));
    await s.step(0);
    expect(s.fake.calls).toEqual([]);
    expect(only(s)[0]!.state).not.toBe('COMPLETED');
  });

  it('still needs the file-deletion safeguards and is blocked, never downgraded', async () => {
    const s = setup({ rule: limitRule }); // no include category, deletion not enabled
    s.fake.add(torrent({ seedingSeconds: 11 * DAY }));
    await s.step(0);
    expect(only(s)[0]).toMatchObject({ state: 'BLOCKED' });
    expect(only(s)[0]!.blockedReason).toContain('not enabled');
    s.store.updateSettings({ allowDeleteFiles: true });
    await s.step(60);
    expect(only(s)[0]!.blockedReason).toContain('include category or tag');
    expect(s.fake.calls).toEqual([]);
    s.store.updateClient(s.client.id, { ...clientPatch(s), allowUnscopedDeletion: true });
    await s.step(60);
    expect(s.fake.calls).toEqual(['remove:aaaa:true']);
  });

  it('respects dry-run and logs the decision once', async () => {
    const s = setup({ rule: limitRule, dryRun: true, client: { includeCategories: ['tv'] } });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ seedingSeconds: 11 * DAY }));
    await s.step(0);
    await s.step(60);
    expect(s.fake.calls).toEqual([]);
    const h = s.store.listHistory(5, 0).entries;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ result: 'dry-run', action: 'remove_with_files', ruleName: 'Example (hard limit)' });
  });

  it('does not act if the live seeding time dropped below the limit before cleanup', async () => {
    const s = setup({ rule: limitRule, client: { includeCategories: ['tv'] } });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ seedingSeconds: 11 * DAY }));
    const realGet = s.fake.getTorrent.bind(s.fake);
    s.fake.getTorrent = async (hash: string) => {
      const t = await realGet(hash);
      return t ? { ...t, seedingSeconds: 2 * DAY } : t;
    };
    await s.step(0);
    expect(s.fake.calls).toEqual([]);
    expect(s.store.eventCountsSince(0).revalidation_veto).toBe(1);
  });

  it('leaves rules without a limit unchanged', async () => {
    const s = setup({ rule: { action: 'stop' } });
    s.fake.add(torrent({ seedingSeconds: 400 * DAY }));
    await s.step(0);
    expect(s.fake.calls).toEqual([]); // still waits for announce evidence
  });
});

function clientPatch(s: ReturnType<typeof setup>) {
  return { name: s.client.name, url: s.client.url, username: s.client.username, authMode: s.client.authMode, enabled: true, includeCategories: [], excludeCategories: [], includeTags: [], excludeTags: [] };
}
