import { describe, expect, it } from 'vitest';
import { FakeClient, HOST, ruleInput, setup, torrent } from './testkit.js';


/** Drive a torrent through: baseline -> announce due -> announce observed -> confirmation. */
async function reachReady(s: ReturnType<typeof setup>) {
  await s.step(0); // baseline (already eligible)
  await s.step(60, { reannounceSeconds: 20 });
  await s.step(60, { reannounceSeconds: 3600 }); // countdown reset exactly when due
  await s.step(60, { reannounceSeconds: 3540 }); // confirming observation
}

const eligible = { ratio: 1.04, uploaded: 1040 };
const only = (s: ReturnType<typeof setup>) => s.store.listTracked(s.client.id);

describe('lifecycle through the poller', () => {
  it('stops a torrent only after a subsequent announce has been observed', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    expect(only(s)[0]!.state).toBe('AWAITING_ANNOUNCE');
    await s.step(60, { reannounceSeconds: 3180 });
    expect(s.fake.calls).toEqual([]);
    await s.step(60, { reannounceSeconds: 20 });
    await s.step(60, { reannounceSeconds: 3600 });
    expect(s.fake.calls).toEqual([]); // announce seen, not yet confirmed
    expect(only(s)[0]!.state).toBe('ANNOUNCE_OBSERVED');
    await s.step(60, { reannounceSeconds: 3540 });
    expect(s.fake.calls).toEqual(['stop:aaaa']);
    expect(only(s)[0]!.state).toBe('COMPLETED');
    const h = s.store.listHistory(10, 0).entries[0]!;
    expect(h).toMatchObject({ result: 'success', dryRun: false, action: 'stop', trackerHost: HOST });
    expect(h.evidence?.announceSeenAt).not.toBeNull();
  });

  it('keeps seeding when neither requirement is met', async () => {
    const s = setup();
    s.fake.add(torrent({ ratio: 0.3, uploaded: 300, seedingSeconds: 1000 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 5 });
    await s.step(60, { reannounceSeconds: 1800 });
    expect(only(s)[0]!.state).toBe('SEEDING');
    expect(s.fake.calls).toEqual([]);
  });

  it('does not use an announce that happened before eligibility', async () => {
    const s = setup();
    s.fake.add(torrent({ ratio: 0.99, uploaded: 990, reannounceSeconds: 5 }));
    await s.step(0);
    // Ratio crosses 1.0 and the announce (carrying the old stats) happens between polls.
    await s.step(60, { ratio: 1.01, uploaded: 1010, reannounceSeconds: 1790 });
    await s.step(60, { reannounceSeconds: 1730 });
    await s.step(60, { reannounceSeconds: 1670 });
    expect(only(s)[0]!.state).toBe('AWAITING_ANNOUNCE');
    expect(s.fake.calls).toEqual([]);
  });

  it('ignores an unexpected countdown reset', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 1800 }));
    await s.step(0);
    await s.step(30, { reannounceSeconds: 3600 }); // e.g. someone pressed "force reannounce"
    await s.step(60, { reannounceSeconds: 3540 });
    await s.step(60, { reannounceSeconds: 3480 });
    expect(s.fake.calls).toEqual([]);
    expect(only(s)[0]!.evidence.note).toContain('not counted');
  });

  it('blocks on a failed announce and never cleans up while the tracker is unhealthy', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    s.fake.trackers.set('aaaa', [{ host: HOST, status: 'not_working', message: 'Connection timed out' }]);
    await s.step(60, { reannounceSeconds: 60 }); // short retry countdown after failure
    expect(only(s)[0]!.state).toBe('BLOCKED');
    await s.step(60, { reannounceSeconds: 3600 });
    expect(s.fake.calls).toEqual([]);
    // Tracker recovers: fresh evidence is needed.
    s.fake.trackers.set('aaaa', [{ host: HOST, status: 'working', message: '' }]);
    await s.step(60, { reannounceSeconds: 3540 });
    expect(only(s)[0]!.state).toBe('AWAITING_ANNOUNCE');
    expect(s.fake.calls).toEqual([]);
  });

  it('survives an application restart while awaiting an announce', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    const restarted = s.makePoller(); // new process, same database
    await s.step(60, { reannounceSeconds: 3600 }, 'aaaa', restarted);
    await s.step(60, { reannounceSeconds: 3540 }, 'aaaa', restarted);
    expect(s.fake.calls).toEqual(['stop:aaaa']);
  });

  it('does not act on a long restart gap that merely looks like an announce', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    await s.step(1200, { reannounceSeconds: 3000 }); // app was down for 20 minutes
    await s.step(60, { reannounceSeconds: 2940 });
    await s.step(60, { reannounceSeconds: 2880 });
    expect(s.fake.calls).toEqual([]);
  });

  it('does not count a qBittorrent restart (checking state, mid-interval reset)', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 1500 }));
    await s.step(0);
    await s.step(30, { state: 'checkingUP', reannounceSeconds: 0 });
    await s.step(30, { state: 'stalledUP', reannounceSeconds: 1800 }); // fresh start announce, not on schedule
    await s.step(60, { reannounceSeconds: 1740 });
    await s.step(60, { reannounceSeconds: 1680 });
    expect(s.fake.calls).toEqual([]);
  });

  it('tolerates a temporary client outage without acting and without blocking other clients', async () => {
    const s = setup();
    const second = s.store.createClient({ name: 'seedbox', url: 'http://seedbox.example', username: 'u', password: 'p', enabled: true, includeCategories: [], excludeCategories: [], includeTags: [], excludeTags: [] });
    s.store.createRule(ruleInput({ clientId: second.id }));
    const fake2 = new FakeClient();
    s.fakes.set(second.id, fake2);
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    fake2.add(torrent({ hash: 'bbbb', ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    s.fake.down = true;
    fake2.patch('bbbb', { reannounceSeconds: 20 });
    await s.step(60);
    expect(s.poller.getClientStatus(s.client.id)!.state).toBe('error');
    expect(s.poller.getClientStatus(second.id)!.state).toBe('ok');
    expect(s.store.listTracked(second.id)).toHaveLength(1); // other client still processed
    expect(only(s)).toHaveLength(1); // outage did not erase state
    // Back after a long outage: countdown looks reset, but that is not evidence.
    s.fake.down = false;
    await s.step(900, { reannounceSeconds: 3000 });
    await s.step(60, { reannounceSeconds: 2940 });
    expect(s.fake.calls).toEqual([]);
    expect(only(s)[0]!.state).toBe('AWAITING_ANNOUNCE');
  });

  it('keeps duplicate hashes on separate clients independent', async () => {
    const s = setup();
    const second = s.store.createClient({ name: 'seedbox', url: 'http://seedbox.example', username: 'u', password: 'p', enabled: true, includeCategories: [], excludeCategories: [], includeTags: [], excludeTags: [] });
    s.store.createRule(ruleInput({ clientId: second.id }));
    const fake2 = new FakeClient();
    s.fakes.set(second.id, fake2);
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    fake2.add(torrent({ ratio: 0.2, uploaded: 200, seedingSeconds: 10 })); // same hash, not eligible there
    await s.step(0);
    expect(only(s)[0]!.state).toBe('AWAITING_ANNOUNCE');
    expect(s.store.listTracked(second.id)[0]!.state).toBe('SEEDING');
    expect(s.store.listTracked()).toHaveLength(2);
  });

  it('forgets a torrent removed externally and takes no action', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible }));
    await s.step(0);
    s.fake.torrents.clear();
    await s.step(60);
    expect(only(s)).toHaveLength(0);
    expect(s.fake.calls).toEqual([]);
  });

  it('treats a re-added torrent as new and requires fresh evidence', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    s.fake.torrents.clear();
    s.fake.add(torrent({ ...eligible, addedOn: 1_700_005_000, reannounceSeconds: 3600 })); // re-added: new identity
    await s.step(60);
    await s.step(60, { reannounceSeconds: 3540 });
    const rows = only(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.addedOn).toBe(1_700_005_000);
    expect(rows[0]!.evidence.announceSeenAt).toBeNull();
    expect(s.fake.calls).toEqual([]);
  });

  it('never modifies anything in dry-run mode, and logs the decision once', async () => {
    const s = setup({ dryRun: true });
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await reachReady(s);
    await s.step(60, { reannounceSeconds: 3480 });
    expect(s.fake.calls).toEqual([]);
    expect(only(s)[0]!.state).toBe('READY');
    const history = s.store.listHistory(10, 0).entries;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ result: 'dry-run', dryRun: true });
    // Turning dry-run off allows the (re-validated) action on the next cycle.
    s.store.updateSettings({ dryRun: false });
    await s.step(60, { reannounceSeconds: 3420 });
    expect(s.fake.calls).toEqual(['stop:aaaa']);
  });

  it('ignores torrents that match no rule', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, trackerHost: 'tracker.unknown.net' }), [{ host: 'tracker.unknown.net', status: 'working', message: '' }]);
    await s.step(0);
    expect(only(s)).toHaveLength(0);
    expect(s.fake.calls).toEqual([]);
  });

  it('keeps rules separate per client, even for the same tracker', async () => {
    const s = setup({ rule: { minRatio: 1 } });
    const second = s.store.createClient({ name: 'seedbox', url: 'http://seedbox.example', username: 'u', password: 'p', enabled: true, includeCategories: [], excludeCategories: [], includeTags: [], excludeTags: [] });
    // Same tracker, but the second client's rule needs a much higher ratio.
    s.store.createRule(ruleInput({ clientId: second.id, minRatio: 5 }));
    const fake2 = new FakeClient();
    s.fakes.set(second.id, fake2);
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    fake2.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    expect(only(s)[0]!.state).toBe('AWAITING_ANNOUNCE');
    expect(s.store.listTracked(second.id)[0]!.state).toBe('SEEDING');
  });

  it('never applies one client\'s rule to another client\'s torrents', async () => {
    const s = setup();
    const second = s.store.createClient({ name: 'seedbox', url: 'http://seedbox.example', username: 'u', password: 'p', enabled: true, includeCategories: [], excludeCategories: [], includeTags: [], excludeTags: [] });
    const fake2 = new FakeClient();
    s.fakes.set(second.id, fake2);
    fake2.add(torrent({ ...eligible, reannounceSeconds: 3240 })); // second client has no rule of its own
    await s.step(0);
    expect(s.store.listTracked(second.id)).toHaveLength(0);
    expect(fake2.calls).toEqual([]);
  });

  it('blocks torrents that match multiple rules', async () => {
    const s = setup();
    s.store.createRule(ruleInput({ clientId: s.client.id, name: 'Duplicate', hosts: [HOST] }));
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await reachReady(s);
    expect(only(s)[0]!.state).toBe('BLOCKED');
    expect(only(s)[0]!.blockedReason).toContain('Ambiguous');
    expect(s.fake.calls).toEqual([]);
  });

  it('respects category and tag include/exclude filters', async () => {
    const s = setup({ client: { excludeCategories: ['keep'], excludeTags: ['pinned'], includeCategories: [] } });
    s.fake.add(torrent({ hash: 'k1', category: 'keep', ...eligible }));
    s.fake.add(torrent({ hash: 'k2', tags: ['pinned', 'x'], ...eligible }));
    s.fake.add(torrent({ hash: 'ok', ...eligible }));
    await s.step(0);
    expect(only(s).map((r) => r.hash)).toEqual(['ok']);

    const s2 = setup({ client: { includeCategories: ['tv-imported'] } });
    s2.fake.add(torrent({ hash: 'a1', category: 'tv', ...eligible }));
    s2.fake.add(torrent({ hash: 'a2', category: 'tv-imported', ...eligible }));
    await s2.step(0);
    expect(only(s2).map((r) => r.hash)).toEqual(['a2']);
  });

  it('records failed cleanups, backs off, and retries safely', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    s.fake.stopError = new Error('boom');
    await reachReady(s);
    expect(only(s)[0]!.state).toBe('READY');
    expect(only(s)[0]!.cleanupAttempts).toBe(1);
    expect(s.store.listHistory(10, 0).entries[0]).toMatchObject({ result: 'failed' });
    const callsAfterFailure = s.fake.calls.length;
    await s.step(10, { reannounceSeconds: 3500 }); // inside the backoff window
    expect(s.fake.calls.length).toBe(callsAfterFailure);
    s.fake.stopError = null;
    await s.step(120, { reannounceSeconds: 3400 });
    expect(only(s)[0]!.state).toBe('COMPLETED');
    expect(s.fake.calls.at(-1)).toBe('stop:aaaa');
  });

  it('never repeats a completed cleanup, even across restarts', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await reachReady(s);
    const restarted = s.makePoller();
    await s.step(60, { reannounceSeconds: 3480, state: 'stoppedUP' }, 'aaaa', restarted);
    await s.step(60, { reannounceSeconds: 3420, state: 'stalledUP' }, 'aaaa', restarted); // user restarted it
    await s.step(60, { reannounceSeconds: 3360 });
    expect(s.fake.calls.filter((c) => c.startsWith('stop'))).toHaveLength(1);
    expect(s.store.listHistory(10, 0).total).toBe(1);
  });

  it('does not overlap polling cycles', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible }));
    const slow = new Promise<void>((r) => setTimeout(r, 30));
    const orig = s.fake.listTorrents.bind(s.fake);
    s.fake.listTorrents = async () => {
      await slow;
      return orig();
    };
    const [a, b] = await Promise.all([s.poller.pollOnce(), s.poller.pollOnce()]);
    expect([a, b].sort()).toEqual([false, true]);
  });

  it('skips disabled clients', async () => {
    const s = setup({ client: { enabled: false } });
    s.fake.add(torrent({ ...eligible }));
    await s.step(0);
    expect(only(s)).toHaveLength(0);
    expect(s.poller.getClientStatus(s.client.id)!.state).toBe('disabled');
  });
});

describe('file deletion safeguards', () => {
  const fileRule = { action: 'remove_with_files' as const };

  it('is blocked unless deleting files is explicitly enabled', async () => {
    const s = setup({ rule: fileRule, client: { includeCategories: ['tv-imported'] } });
    s.fake.add(torrent({ ...eligible, category: 'tv-imported', reannounceSeconds: 3240 }));
    await reachReady(s);
    expect(only(s)[0]!.state).toBe('BLOCKED');
    expect(only(s)[0]!.blockedReason).toContain('not enabled');
    expect(s.fake.calls).toEqual([]);
  });

  it('is blocked on clients without an include category or tag', async () => {
    const s = setup({ rule: fileRule });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await reachReady(s);
    expect(only(s)[0]!.state).toBe('BLOCKED');
    expect(only(s)[0]!.blockedReason).toContain('include category or tag');
    expect(s.fake.calls).toEqual([]);
  });

  it('lets a client opt out of the include-filter requirement, but still needs the global opt-in', async () => {
    const s = setup({ rule: fileRule, client: { allowUnscopedDeletion: true } });
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await reachReady(s);
    expect(only(s)[0]!.blockedReason).toContain('not enabled'); // global setting still off
    expect(s.fake.calls).toEqual([]);
    s.store.updateSettings({ allowDeleteFiles: true });
    await s.step(60, { reannounceSeconds: 3480 });
    expect(s.fake.calls).toEqual(['remove:aaaa:true']);
  });

  it('deletes files only when everything is explicitly enabled', async () => {
    const s = setup({ rule: fileRule, client: { includeCategories: ['tv-imported'] } });
    s.store.updateSettings({ allowDeleteFiles: true });
    s.fake.add(torrent({ ...eligible, category: 'tv-imported', reannounceSeconds: 3240 }));
    await reachReady(s);
    expect(s.fake.calls).toEqual(['remove:aaaa:true']);
  });

  it('"remove" retains the downloaded files', async () => {
    const s = setup({ rule: { action: 'remove' } });
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await reachReady(s);
    expect(s.fake.calls).toEqual(['remove:aaaa:false']);
  });
});

describe('revalidation before cleanup', () => {
  it('does not act if the live torrent changed since the last poll', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    await s.step(60, { reannounceSeconds: 3600 });
    // Make the live lookup disagree with the list (e.g. the torrent was re-added in between).
    const getTorrent = s.fake.getTorrent.bind(s.fake);
    s.fake.getTorrent = async (h: string) => {
      const t = await getTorrent(h);
      return t ? { ...t, addedOn: t.addedOn + 1 } : t;
    };
    await s.step(60, { reannounceSeconds: 3540 });
    expect(s.fake.calls).toEqual([]);
  });

  it('does not act if the tracker turns unhealthy during revalidation', async () => {
    const s = setup();
    s.fake.add(torrent({ ...eligible, reannounceSeconds: 3240 }));
    await s.step(0);
    await s.step(60, { reannounceSeconds: 20 });
    await s.step(60, { reannounceSeconds: 3600 });
    let calls = 0;
    const getTrackers = s.fake.getTrackers.bind(s.fake);
    s.fake.getTrackers = async (h: string) => {
      calls++;
      // First call (list evaluation) healthy; second (revalidation) unhealthy.
      if (calls >= 2) return [{ host: HOST, status: 'not_working' as const, message: '' }];
      return getTrackers(h);
    };
    await s.step(60, { reannounceSeconds: 3540 });
    expect(s.fake.calls).toEqual([]);
    expect(only(s)[0]!.state).toBe('BLOCKED');
  });
});

describe('status reporting', () => {
  it('records health, last success and failures per client', async () => {
    const s = setup();
    s.fake.add(torrent());
    await s.step(0);
    const ok = s.poller.getClientStatus(s.client.id)!;
    expect(ok).toMatchObject({ state: 'ok', torrentCount: 1, lastError: null });
    expect(s.poller.lastPollCompletedAt).not.toBeNull();
    s.fake.down = true;
    await s.step(60);
    const bad = s.poller.getClientStatus(s.client.id)!;
    expect(bad.state).toBe('error');
    expect(bad.lastSuccessAt).toBe(ok.lastSuccessAt);
    expect(bad.lastError).toBeTruthy();
    
    
  });
});

describe('manual removal', () => {
  async function tracked(opts: Parameters<typeof setup>[0] = {}, patch = {}) {
    const s = setup(opts);
    s.fake.add(torrent({ category: 'tv-imported', ...patch }));
    await s.step(0);
    return s;
  }

  it('removes a managed torrent keeping files, records history, and works in dry-run', async () => {
    const s = await tracked({ dryRun: true });
    const id = only(s)[0]!.id;
    const res = await s.poller.removeManually([id], false);
    expect(res).toEqual([{ id, name: 'Some.Release.1080p', ok: true, error: null }]);
    expect(s.fake.calls).toEqual(['remove:aaaa:false']);
    expect(only(s)[0]!.state).toBe('COMPLETED');
    expect(s.store.listHistory(10, 0).entries[0]).toMatchObject({ result: 'success', action: 'remove', ruleName: 'Manual removal', dryRun: false });
  });

  it('refuses to delete files unless everything is enabled', async () => {
    const s = await tracked({});
    const id = only(s)[0]!.id;
    expect((await s.poller.removeManually([id], true))[0]).toMatchObject({ ok: false, error: expect.stringContaining('not enabled') });
    s.store.updateSettings({ allowDeleteFiles: true });
    expect((await s.poller.removeManually([id], true))[0]).toMatchObject({ ok: false, error: expect.stringContaining('include category') });
    expect(s.fake.calls).toEqual([]);
  });

  it('deletes files when allowed, and handles several torrents with partial failure', async () => {
    const s = await tracked({ client: { includeCategories: ['tv-imported'] } });
    s.fake.add(torrent({ hash: 'bbbb', name: 'Other', category: 'movies' }));
    s.store.updateSettings({ allowDeleteFiles: true });
    await s.step(0);
    const ids = only(s).map((r) => r.id);
    expect(ids).toHaveLength(1); // 'movies' is outside the include filter, so it is not managed
    const res = await s.poller.removeManually([ids[0]!, 9999], true);
    expect(res.map((r) => r.ok)).toEqual([true, false]);
    expect(s.fake.calls).toEqual(['remove:aaaa:true']);
  });

  it('does nothing if the torrent was replaced in the client, and records client errors', async () => {
    const s = await tracked({});
    const id = only(s)[0]!.id;
    s.fake.patch('aaaa', { addedOn: 1_800_000_000 });
    expect((await s.poller.removeManually([id], false))[0]!.ok).toBe(false);
    s.fake.patch('aaaa', { addedOn: 1_700_000_000 });
    s.fake.stopError = new Error('boom');
    expect((await s.poller.removeManually([id], false))[0]).toMatchObject({ ok: false, error: 'boom' });
    expect(s.store.listHistory(10, 0).entries[0]).toMatchObject({ result: 'failed' });
    expect(only(s)[0]!.state).not.toBe('COMPLETED');
  });
});
