import { describe, expect, it } from 'vitest';
import { ClientError, QbitClient, normalizeBaseUrl } from './qbit.js';

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** Minimal mocked qBittorrent Web API. */
function mockQbit(handlers: Record<string, Handler>, log: string[] = []) {
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const key = url.pathname.slice(url.pathname.indexOf('/api/v2/') + '/api/v2/'.length);
    log.push(`${init.method} ${key}${url.search}`);
    const h = handlers[key];
    if (!h) return new Response('not found', { status: 404 });
    return h(url, init);
  }) as typeof fetch;
  return { fetchImpl, log };
}

const login: Handler = () => new Response('Ok.', { headers: { 'set-cookie': 'SID=abc123; HttpOnly; path=/' } });
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
const client = (m: ReturnType<typeof mockQbit>, retries = 0) =>
  new QbitClient('http://qbit.local:8080/', 'admin', 'pw', { fetchImpl: m.fetchImpl, readRetries: retries, retryDelayMs: 1 });

describe('QbitClient', () => {
  it('logs in, sends the session cookie, and parses torrents (tags, tracker host, reannounce)', async () => {
    let cookie = '';
    const m = mockQbit({
      'auth/login': login,
      'torrents/info': (_u, init) => {
        cookie = String((init.headers as Record<string, string>).Cookie);
        return json([{ hash: 'ABCD', name: 'x', progress: 1, ratio: 1.2, seeding_time: 99, state: 'stalledUP', category: 'tv', tags: 'a, b', added_on: 5,
          tracker: 'https://Tracker.Example.org/SECRETPASSKEY1234567890/announce', reannounce: 120, amount_left: 0, size: 10, uploaded: 12, downloaded: 10 }]);
      },
    });
    const [t] = await client(m).listTorrents();
    expect(cookie).toBe('SID=abc123');
    expect(t).toMatchObject({ hash: 'abcd', tags: ['a', 'b'], trackerHost: 'tracker.example.org', reannounceSeconds: 120, seedingSeconds: 99 });
    expect(JSON.stringify(t)).not.toContain('SECRETPASSKEY');
  });

  it('reports a wrong password clearly', async () => {
    const m = mockQbit({ 'auth/login': () => new Response('Fails.') });
    await expect(client(m).testConnection()).rejects.toMatchObject({ kind: 'auth' });
  });

  it('re-logs in when the session expires (403)', async () => {
    let first = true;
    const m = mockQbit({
      'auth/login': login,
      'torrents/info': () => {
        if (first) {
          first = false;
          return new Response('Forbidden', { status: 403 });
        }
        return json([]);
      },
    });
    await expect(client(m).listTorrents()).resolves.toEqual([]);
    expect(m.log.filter((l) => l.includes('auth/login'))).toHaveLength(2);
  });

  it('never exposes tracker URLs or passkeys, and redacts tracker messages', async () => {
    const m = mockQbit({
      'auth/login': login,
      'torrents/trackers': () =>
        json([
          { url: '** [DHT] **', status: 2, msg: '' },
          { url: 'https://tracker.example.org/0123456789abcdef0123456789abcdef/announce', status: 4, msg: 'Unregistered torrent https://tracker.example.org/x?k=0123456789abcdef0123456789abcdef' },
        ]),
    });
    const trackers = await client(m).getTrackers('abcd');
    expect(trackers[0]).toMatchObject({ host: null });
    expect(trackers[1]).toMatchObject({ host: 'tracker.example.org', status: 'not_working' });
    expect(JSON.stringify(trackers)).not.toContain('0123456789abcdef');
  });

  it('retries idempotent reads on server errors, but not mutations', async () => {
    let reads = 0;
    let stops = 0;
    const m = mockQbit({
      'auth/login': login,
      'torrents/info': () => (++reads < 3 ? new Response('', { status: 502 }) : json([])),
      'torrents/stop': () => {
        stops++;
        return new Response('', { status: 500 });
      },
    });
    await expect(client(m, 2).listTorrents()).resolves.toEqual([]);
    expect(reads).toBe(3);
    await expect(client(m, 2).stop('abcd')).rejects.toBeInstanceOf(ClientError);
    expect(stops).toBe(1);
  });

  it('starts torrents, falling back to resume for qBittorrent 4.x, and removes a tag', async () => {
    const m = mockQbit({ 'auth/login': login, 'torrents/resume': () => new Response(''), 'torrents/removeTags': () => new Response('') });
    const c = client(m);
    await c.start('abcd');
    await c.start('abcd');
    await c.removeTag('abcd', 'hold');
    expect(m.log.filter((l) => l.includes('torrents/start'))).toHaveLength(1); // learned that start is unsupported
    expect(m.log.filter((l) => l.includes('torrents/resume'))).toHaveLength(2);
    expect(m.log.some((l) => l.includes('torrents/removeTags'))).toBe(true);
  });

  it('lists only torrents with a tag, and reads free disk space', async () => {
    const row = (hash: string, tags: string) => ({ hash, name: hash, progress: 0, ratio: 0, seeding_time: 0, state: 'stoppedDL', category: '', tags, added_on: 1, tracker: '', amount_left: 5, size: 5, uploaded: 0, downloaded: 0 });
    const m = mockQbit({
      'auth/login': login,
      'torrents/info': () => json([row('aa', 'hold'), row('bb', 'other')]), // a server that ignores the tag parameter
      'sync/maindata': () => json({ server_state: { free_space_on_disk: 12345 } }),
    });
    const c = client(m);
    expect((await c.listTorrents('hold')).map((t) => t.hash)).toEqual(['aa']);
    expect(m.log.some((l) => l.includes('tag=hold'))).toBe(true);
    expect(await c.getFreeSpace()).toBe(12345);
  });

  it('falls back to pause for qBittorrent 4.x', async () => {
    const m = mockQbit({ 'auth/login': login, 'torrents/pause': () => new Response('') });
    await client(m).stop('abcd');
    expect(m.log.some((l) => l.includes('torrents/pause'))).toBe(true);
  });

  it('sends deleteFiles explicitly and never defaults to deleting', async () => {
    const bodies: string[] = [];
    const m = mockQbit({ 'auth/login': login, 'torrents/delete': (_u, init) => (bodies.push(String(init.body)), new Response('')) });
    const c = client(m);
    await c.remove('abcd', false);
    await c.remove('abcd', true);
    expect(bodies).toEqual(['hashes=abcd&deleteFiles=false', 'hashes=abcd&deleteFiles=true']);
  });

  it('turns network failures into safe errors that do not echo the URL or password', async () => {
    const c = new QbitClient('http://qbit.local:8080', 'admin', 'hunter2', {
      fetchImpl: (async () => {
        throw new TypeError('fetch failed http://admin:hunter2@qbit.local');
      }) as typeof fetch,
      readRetries: 0,
    });
    const err = await c.testConnection().catch((e: Error) => e);
    expect(err).toBeInstanceOf(ClientError);
    expect((err as Error).message).not.toContain('hunter2');
  });

  it('rejects malformed responses and credentials in URLs', async () => {
    const m = mockQbit({ 'auth/login': login, 'torrents/info': () => json({ not: 'an array' }) });
    await expect(client(m).listTorrents()).rejects.toMatchObject({ kind: 'protocol' });
    expect(() => normalizeBaseUrl('http://user:pw@host')).toThrow();
    expect(() => normalizeBaseUrl('ftp://host')).toThrow();
  });
});

describe('QbitClient with an API key', () => {
  it('sends a Bearer token, never logs in, and reports a rejected key clearly', async () => {
    const seen: Array<string | undefined> = [];
    const m = mockQbit({
      'torrents/info': (_u, init) => {
        seen.push((init.headers as Record<string, string>).Authorization);
        return json([]);
      },
      'app/version': () => new Response('', { status: 401 }),
    });
    const c = new QbitClient('http://qbit.local:8080', '', '', { fetchImpl: m.fetchImpl, readRetries: 0, apiKey: 'qbt_abc' });
    await c.listTorrents();
    expect(seen).toEqual(['Bearer qbt_abc']);
    expect(m.log.some((l) => l.includes('auth/login'))).toBe(false);
    await expect(c.testConnection()).rejects.toMatchObject({ kind: 'auth' });
  });
});

describe('session cookie naming', () => {
  it('keeps QBT_SID_<port> cookies used by newer qBittorrent versions', async () => {
    let sent = '';
    const m = mockQbit({
      'auth/login': () => new Response('Ok.', { headers: { 'set-cookie': 'QBT_SID_8080=zzz; HttpOnly; SameSite=Strict; path=/' } }),
      'torrents/info': (_u, init) => {
        sent = String((init.headers as Record<string, string>).Cookie);
        return json([]);
      },
    });
    await client(m).listTorrents();
    expect(sent).toBe('QBT_SID_8080=zzz');
  });

  it('explains a persistent 401 after a successful login', async () => {
    const m = mockQbit({ 'auth/login': login, 'torrents/info': () => new Response('', { status: 401 }) });
    await expect(client(m).listTorrents()).rejects.toThrow(/reverse proxy/);
  });
});

describe('QbitClient behind HTTP Basic auth', () => {
  const expected = `Basic ${Buffer.from('user:pass').toString('base64')}`;
  const basic = (m: ReturnType<typeof mockQbit>) =>
    new QbitClient('https://host.example/qbittorrent', 'user', 'pass', { fetchImpl: m.fetchImpl, readRetries: 0, basicAuth: true });

  it('sends Basic credentials and skips the qBittorrent login when it is bypassed', async () => {
    const auths: Array<string | undefined> = [];
    const m = mockQbit({
      'torrents/info': (_u, init) => (auths.push((init.headers as Record<string, string>).Authorization), json([])),
    });
    await basic(m).listTorrents();
    expect(auths).toEqual([expected]);
    expect(m.log.some((l) => l.includes('auth/login'))).toBe(false);
  });

  it('falls back to the qBittorrent login (still sending Basic) when it is required', async () => {
    let first = true;
    const m = mockQbit({
      'auth/login': (_u, init) => {
        expect((init.headers as Record<string, string>).Authorization).toBe(expected);
        return login(_u, init);
      },
      'torrents/info': () => (first ? ((first = false), new Response('', { status: 403 })) : json([])),
    });
    await expect(basic(m).listTorrents()).resolves.toEqual([]);
  });

  it('reports rejected proxy credentials clearly', async () => {
    const m = mockQbit({ 'auth/login': () => new Response('', { status: 401 }), 'torrents/info': () => new Response('', { status: 401 }) });
    await expect(basic(m).listTorrents()).rejects.toThrow(/web server in front/);
  });
});
