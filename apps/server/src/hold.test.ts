import { describe, expect, it } from 'vitest';
import { buildMetrics } from './metrics.js';
import { setup, torrent } from './testkit.js';

const GIB = 1024 ** 3;
const LIMIT = 100 * GIB;
const held = (hash: string, extra = {}) =>
  torrent({ hash, name: `held-${hash}`, progress: 0, amountLeft: 1000, size: 1000, state: 'stoppedDL', tags: ['hold'], reannounceSeconds: null, ...extra });

function withHold(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup({ ...opts, client: { holdTag: 'hold', ...opts.client }, rule: { diskGuardBytes: LIMIT, ...opts.rule } });
  s.store.updateSettings({ allowDeleteFiles: true });
  s.fake.freeSpace = 500 * GIB;
  return s;
}

describe('held torrents', () => {
  it('starts a held torrent when there is room, and removes the hold tag', async () => {
    const s = withHold();
    s.fake.add(held('h1'));
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['start:h1', 'untag:h1:hold']);
    expect(s.fake.torrents.get('h1')).toMatchObject({ state: 'downloading', tags: [] });
    expect(buildMetrics(s.store, s.poller, '24h', s.clock.t).lifecycle.heldReleased).toBe(1);
    s.fake.calls.length = 0;
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual([]); // no longer tagged: left alone
  });

  it('removes a held torrent with its files, before it ever starts, when the guard is tripped', async () => {
    const s = withHold();
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(held('h1')); // present when the guard trips: removed, since it never started
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['remove:h1:true']);
    expect(s.store.listHistory(5, 0).entries[0]).toMatchObject({ result: 'success', ruleName: 'Example (disk guard)', action: 'remove_with_files' });
  });

  it('starts held torrents that match no rule, even while a guard is tripped', async () => {
    const s = withHold();
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(held('h1', { trackerHost: 'other.example.net' }), [{ host: 'other.example.net', status: 'working', message: '' }]);
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['start:h1', 'untag:h1:hold']);
  });

  it('starts held torrents whose rule has no guard', async () => {
    const s = withHold({ rule: { diskGuardBytes: null } });
    s.fake.freeSpace = 1 * GIB;
    s.fake.add(held('h1'));
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['start:h1', 'untag:h1:hold']);
  });

  it('only removes the tag from a held torrent that is already running', async () => {
    const s = withHold();
    s.fake.add(held('h1', { state: 'downloading' }));
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['untag:h1:hold']);
  });

  it('does nothing in dry-run: held torrents stay paused', async () => {
    const s = withHold({ dryRun: true });
    s.fake.add(held('h1'));
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(held('h2'));
    await s.poller.holdOnce();
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual([]);
    expect(s.fake.torrents.get('h1')!.tags).toEqual(['hold']);
    expect(s.store.listHistory(10, 0).entries.filter((e) => e.dryRun)).toHaveLength(2); // one dry-run record each, once
  });

  it('keeps a held torrent paused when the guard is tripped but file deletion is not enabled', async () => {
    const s = withHold();
    s.store.updateSettings({ allowDeleteFiles: false });
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(held('h1'));
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual([]);
    expect(s.store.listHistory(5, 0).entries[0]).toMatchObject({ result: 'failed', error: expect.stringContaining('not enabled') });
  });

  it('ignores untagged paused torrents and excluded ones, and clients without a hold tag', async () => {
    const s = withHold({ client: { excludeCategories: ['keep'] } });
    s.fake.add(held('h1', { category: 'keep' }));
    s.fake.add(torrent({ hash: 'p1', state: 'stoppedDL', progress: 0, amountLeft: 1000, tags: [] }));
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual([]);
    const plain = setup();
    plain.fake.add(held('h1'));
    await plain.poller.holdOnce();
    expect(plain.fake.calls).toEqual([]);
  });

  it('starts held torrents when the client reports no free space figure', async () => {
    const s = withHold();
    s.fake.freeSpace = null;
    s.fake.add(held('h1'));
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['start:h1', 'untag:h1:hold']);
  });

  it('retries when starting fails, without losing the tag', async () => {
    const s = withHold();
    s.fake.add(held('h1'));
    s.fake.stopError = new Error('boom');
    await s.poller.holdOnce();
    expect(s.fake.torrents.get('h1')!.tags).toEqual(['hold']);
    s.fake.stopError = null;
    await s.poller.holdOnce();
    expect(s.fake.torrents.get('h1')).toMatchObject({ state: 'downloading', tags: [] });
  });

  it('retries a failed removal with backoff', async () => {
    const s = withHold();
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(held('h1'));
    s.fake.stopError = new Error('boom');
    await s.poller.holdOnce();
    await s.poller.holdOnce(); // inside the backoff
    expect(s.fake.calls).toEqual(['remove:h1:true']);
    expect(s.store.listHistory(10, 0).entries.filter((e) => e.result === 'failed')).toHaveLength(1);
    s.fake.stopError = null;
    s.clock.t += 120_000;
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual(['remove:h1:true', 'remove:h1:true']);
    expect(s.fake.torrents.has('h1')).toBe(false);
  });

  it('does not remove started downloads or untagged torrents even while the guard is tripped', async () => {
    const s = withHold();
    s.fake.freeSpace = 50 * GIB;
    s.fake.add(held('h1', { state: 'downloading', tags: [] })); // already started and untagged
    await s.step(0);
    await s.poller.holdOnce();
    expect(s.fake.calls).toEqual([]);
  });
});
