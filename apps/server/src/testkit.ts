import { openMemoryDatabase } from './db.js';
import { Poller } from './poller.js';
import type { TorrentClient, TorrentInfo, TrackerInfo } from './qbit.js';
import { Secrets } from './security.js';
import { Store, type ClientInput } from './store.js';
import type { RuleInput } from './store.js';

export const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

export const HOST = 'tracker.example.org';

export function torrent(patch: Partial<TorrentInfo> = {}): TorrentInfo {
  return {
    hash: 'aaaa',
    name: 'Some.Release.1080p',
    progress: 1,
    amountLeft: 0,
    ratio: 0.1,
    uploaded: 100,
    downloaded: 1000,
    size: 1000,
    seedingSeconds: 100,
    state: 'stalledUP',
    category: 'tv',
    tags: [],
    addedOn: 1_700_000_000,
    trackerHost: HOST,
    reannounceSeconds: 1800,
    ...patch,
  };
}

/** In-memory stand-in for qBittorrent, with switches for failure injection. */
export class FakeClient implements TorrentClient {
  torrents = new Map<string, TorrentInfo>();
  trackers = new Map<string, TrackerInfo[]>();
  down = false;
  stopError: Error | null = null;
  freeSpace: number | null = null;
  calls: string[] = [];

  add(t: TorrentInfo, trackers: TrackerInfo[] = [{ host: HOST, status: 'working', message: '' }]): void {
    this.torrents.set(t.hash, t);
    this.trackers.set(t.hash, trackers);
  }
  patch(hash: string, p: Partial<TorrentInfo>): void {
    this.torrents.set(hash, { ...this.torrents.get(hash)!, ...p });
  }
  private check(): void {
    if (this.down) throw new Error('connection refused');
  }
  async testConnection() {
    this.check();
    return { version: 'v5.0.0', apiVersion: '2.11.0' };
  }
  async listTorrents(tag?: string) {
    this.check();
    const all = [...this.torrents.values()];
    return tag ? all.filter((t) => t.tags.includes(tag)) : all;
  }
  async getTorrent(hash: string) {
    this.check();
    return this.torrents.get(hash) ?? null;
  }
  async getTrackers(hash: string) {
    this.check();
    return this.trackers.get(hash) ?? [];
  }
  async getReannounceSeconds(hash: string) {
    this.check();
    return this.torrents.get(hash)?.reannounceSeconds ?? null;
  }
  async getFreeSpace() {
    this.check();
    return this.freeSpace;
  }
  async start(hash: string) {
    this.check();
    this.calls.push(`start:${hash}`);
    if (this.stopError) throw this.stopError;
    const t = this.torrents.get(hash);
    if (t) this.torrents.set(hash, { ...t, state: 'downloading' });
  }
  async removeTag(hash: string, tag: string) {
    this.check();
    this.calls.push(`untag:${hash}:${tag}`);
    const t = this.torrents.get(hash);
    if (t) this.torrents.set(hash, { ...t, tags: t.tags.filter((x) => x !== tag) });
  }
  async stop(hash: string) {
    this.check();
    this.calls.push(`stop:${hash}`);
    if (this.stopError) throw this.stopError;
  }
  async remove(hash: string, deleteFiles: boolean) {
    this.check();
    this.calls.push(`remove:${hash}:${deleteFiles}`);
    if (this.stopError) throw this.stopError;
    this.torrents.delete(hash);
  }
}

export const clientInput = (over: Partial<ClientInput> = {}): ClientInput => ({
  name: 'local',
  url: 'http://qbit.local:8080',
  username: 'admin',
  password: 'secret-password',
  authMode: 'password' as const,
  enabled: true,
  includeCategories: [],
  excludeCategories: [],
  includeTags: [],
  excludeTags: [],
  ...over,
});

export const ruleInput = (over: Partial<RuleInput> = {}): RuleInput => ({
  clientId: 0,
  name: 'Example',
  hosts: [HOST],
  minRatio: 1,
  minSeedSeconds: 6 * 86400,
  graceSeconds: 0,
  action: 'stop',
  enabled: true,
  hardLimitSeconds: null,
  diskGuardBytes: null,
  ...over,
});

export function setup(opts: { dryRun?: boolean; client?: Partial<ClientInput>; rule?: Partial<RuleInput> } = {}) {
  const db = openMemoryDatabase();
  const store = new Store(db, Secrets.fromKey(Buffer.alloc(32, 7)));
  store.updateSettings({ dryRun: opts.dryRun ?? false, pollIntervalSeconds: 60 });
  const client = store.createClient(clientInput(opts.client));
  const rule = store.createRule(ruleInput({ clientId: client.id, ...opts.rule }));
  const fake = new FakeClient();
  const clock = { t: 1_000_000_000_000 };
  const fakes = new Map<number, FakeClient>([[client.id, fake]]);
  const makePoller = () => new Poller({ store, createClient: (c) => fakes.get(c.id)!, log: silentLog, now: () => clock.t });
  const poller = makePoller();
  /** Advance the clock, optionally patch the torrent, then run one polling cycle. */
  const step = async (seconds: number, patch: Partial<TorrentInfo> = {}, hash = 'aaaa', p: Poller = poller) => {
    clock.t += seconds * 1000;
    if (Object.keys(patch).length) fake.patch(hash, patch);
    await p.pollOnce();
  };
  return { db, store, client, rule, fake, fakes, clock, poller, makePoller, step };
}
