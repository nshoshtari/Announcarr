import { z } from 'zod';

/**
 * Typed abstraction over a torrent client. The lifecycle engine only talks to
 * this interface, so other clients can be added later without touching it.
 *
 * Tracker URLs frequently embed private passkeys. They are reduced to a
 * hostname at this boundary and never leave this module.
 */
export interface TorrentInfo {
  hash: string;
  name: string;
  /** 0..1 */
  progress: number;
  amountLeft: number | null;
  /** qBittorrent's share ratio. */
  ratio: number;
  uploaded: number;
  downloaded: number;
  size: number;
  /** Seconds the torrent has been seeding, as counted by the client. */
  seedingSeconds: number;
  /** Client-specific state string, e.g. `uploading`, `stalledUP`, `stoppedUP`. */
  state: string;
  category: string;
  tags: string[];
  /** Unix seconds. Used (with hash) as the identity of a torrent, so re-adds are distinguishable. */
  addedOn: number;
  /** Hostname of the tracker currently in use, or null if none is working. */
  trackerHost: string | null;
  /** Seconds until the next scheduled announce, or null if the client did not report it. */
  reannounceSeconds: number | null;
}

export type TrackerStatus = 'disabled' | 'not_contacted' | 'working' | 'updating' | 'not_working' | 'unknown';

export interface TrackerInfo {
  /** Null for pseudo-trackers (DHT, PeX, LSD). */
  host: string | null;
  status: TrackerStatus;
  /** Tracker message with URLs and long tokens redacted. */
  message: string;
}

export interface ClientVersion {
  version: string;
  apiVersion: string;
}

export interface TorrentClient {
  testConnection(): Promise<ClientVersion>;
  /** All torrents, or only those carrying `tag`. */
  listTorrents(tag?: string): Promise<TorrentInfo[]>;
  getTorrent(hash: string): Promise<TorrentInfo | null>;
  getTrackers(hash: string): Promise<TrackerInfo[]>;
  getReannounceSeconds(hash: string): Promise<number | null>;
  stop(hash: string): Promise<void>;
  /** Starts (resumes) a stopped torrent. */
  start(hash: string): Promise<void>;
  removeTag(hash: string, tag: string): Promise<void>;
  remove(hash: string, deleteFiles: boolean): Promise<void>;
  /** Free disk space on the client's download volume, or null if it is not reported. */
  getFreeSpace(): Promise<number | null>;
}

/** An error whose message is safe to log and show in the UI. */
export class ClientError extends Error {
  constructor(
    message: string,
    readonly kind: 'network' | 'auth' | 'http' | 'protocol' = 'network',
  ) {
    super(message);
    this.name = 'ClientError';
  }
}

const torrentSchema = z.object({
  hash: z.string().min(1),
  name: z.string().default(''),
  progress: z.number().default(0),
  amount_left: z.number().optional(),
  ratio: z.number().default(0),
  uploaded: z.number().default(0),
  downloaded: z.number().default(0),
  size: z.number().default(0),
  seeding_time: z.number().default(0),
  state: z.string().default('unknown'),
  category: z.string().default(''),
  tags: z.string().default(''),
  added_on: z.number().default(0),
  tracker: z.string().default(''),
  reannounce: z.number().optional(),
});

const trackerSchema = z.object({
  url: z.string().default(''),
  status: z.number().default(-1),
  msg: z.string().default(''),
});

export function hostOf(url: string): string | null {
  if (!url || url.startsWith('**')) return null;
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Strip anything that could be a passkey from a tracker message. */
export function redactMessage(message: string): string {
  return message
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/[A-Za-z0-9_-]{20,}/g, '[redacted]')
    .slice(0, 160);
}

function mapTrackerStatus(n: number): TrackerStatus {
  switch (n) {
    case 0:
      return 'disabled';
    case 1:
      return 'not_contacted';
    case 2:
      return 'working';
    case 3:
      return 'updating';
    case 4:
      return 'not_working';
    default:
      return 'unknown';
  }
}

function toInfo(raw: z.infer<typeof torrentSchema>): TorrentInfo {
  return {
    hash: raw.hash.toLowerCase(),
    name: raw.name,
    progress: raw.progress,
    amountLeft: raw.amount_left ?? null,
    ratio: raw.ratio,
    uploaded: raw.uploaded,
    downloaded: raw.downloaded,
    size: raw.size,
    seedingSeconds: raw.seeding_time,
    state: raw.state,
    category: raw.category,
    tags: raw.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    addedOn: raw.added_on,
    trackerHost: hostOf(raw.tracker),
    reannounceSeconds: raw.reannounce !== undefined && raw.reannounce >= 0 ? raw.reannounce : null,
  };
}

export interface QbitOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries for idempotent reads only. */
  readRetries?: number;
  retryDelayMs?: number;
  /** If set, authenticate with `Authorization: Bearer <key>` instead of username/password. */
  apiKey?: string;
  /** Also send the username/password as HTTP Basic auth (for a reverse proxy in front of qBittorrent). */
  basicAuth?: boolean;
}

export function normalizeBaseUrl(input: string): string {
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('URL must use http or https');
  if (url.username || url.password) throw new Error('Do not put credentials in the URL');
  return url.toString().replace(/\/+$/, '');
}

export class QbitClient implements TorrentClient {
  private cookie: string | null = null;
  private stopEndpoint: 'stop' | 'pause' | null = null;
  private startEndpoint: 'start' | 'resume' | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly readRetries: number;
  private readonly retryDelayMs: number;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly basicHeader: string | null;

  constructor(
    baseUrl: string,
    private readonly username: string,
    private readonly password: string,
    options: QbitOptions = {},
  ) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.readRetries = options.readRetries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.apiKey = options.apiKey ?? '';
    this.basicHeader = options.basicAuth ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : null;
  }

  private async send(path: string, form?: URLSearchParams): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/v2/${path}`, {
        method: form ? 'POST' : 'GET',
        headers: {
          Referer: this.baseUrl,
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
          ...(this.basicHeader ? { Authorization: this.basicHeader } : {}),
          ...(this.cookie ? { Cookie: this.cookie } : {}),
        },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new ClientError(timedOut ? 'Request timed out' : 'Could not reach qBittorrent (connection failed)', 'network');
    }
    return res;
  }

  private async login(): Promise<void> {
    if (this.apiKey) return; // API keys need no session
    const res = await this.send('auth/login', new URLSearchParams({ username: this.username, password: this.password }));
    if (res.status === 401 && this.basicHeader) throw new ClientError('The web server in front of qBittorrent rejected the HTTP username/password', 'auth');
    if (res.status === 403) throw new ClientError('qBittorrent refused the login (IP banned after failed attempts?)', 'auth');
    if (!res.ok) throw new ClientError(`qBittorrent login returned HTTP ${res.status}`, 'http');
    const body = (await res.text()).trim();
    if (body !== 'Ok.') throw new ClientError('qBittorrent rejected the username or password', 'auth');
    const setCookie = res.headers.getSetCookie?.() ?? [];
    // The cookie is `SID` on older versions and `QBT_SID_<port>` on newer ones; keep whatever it issues.
    const pairs = setCookie.map((c) => c.split(';')[0]).filter((c): c is string => !!c && c.includes('='));
    // qBittorrent can be configured to bypass authentication; then no cookie is issued.
    this.cookie = pairs.length > 0 ? pairs.join('; ') : null;
  }

  /** One request with transparent re-login on an expired session. */
  private async call(path: string, form?: URLSearchParams): Promise<Response> {
    // With HTTP Basic auth, try without a qBittorrent login first: such setups often bypass it behind the proxy.
    if (!this.cookie && path !== 'auth/login' && !this.basicHeader) await this.login();
    let res = await this.send(path, form);
    if (this.apiKey && (res.status === 401 || res.status === 403)) throw new ClientError('qBittorrent rejected the API key', 'auth');
    if (res.status === 403 || res.status === 401) {
      await this.login();
      res = await this.send(path, form);
    }
    if (res.status === 403 || res.status === 401) {
      throw new ClientError(`qBittorrent denied access (HTTP ${res.status}) even after logging in. If a reverse proxy sits in front of it, it may require its own authentication.`, 'auth');
    }
    return res;
  }

  private async read(path: string): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.readRetries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
      try {
        const res = await this.call(path);
        if (res.status >= 500) {
          lastError = new ClientError(`qBittorrent returned HTTP ${res.status}`, 'http');
          continue;
        }
        return res;
      } catch (err) {
        // Authentication problems will not fix themselves within a retry.
        if (err instanceof ClientError && err.kind !== 'network') throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  private async json<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
    if (!res.ok) throw new ClientError(`qBittorrent returned HTTP ${res.status}`, 'http');
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new ClientError('qBittorrent returned a response that is not JSON', 'protocol');
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new ClientError('qBittorrent returned an unexpected response shape', 'protocol');
    return parsed.data;
  }

  async testConnection(): Promise<ClientVersion> {
    await this.login();
    const version = await (await this.read('app/version')).text();
    const apiVersion = await (await this.read('app/webapiVersion')).text();
    return { version: version.trim(), apiVersion: apiVersion.trim() };
  }

  async listTorrents(tag?: string): Promise<TorrentInfo[]> {
    const path = tag ? `torrents/info?tag=${encodeURIComponent(tag)}` : 'torrents/info';
    const raw = await this.json(await this.read(path), z.array(torrentSchema));
    const all = raw.map(toInfo);
    // Filter again in case the client ignored the parameter.
    return tag ? all.filter((t) => t.tags.includes(tag)) : all;
  }

  async getTorrent(hash: string): Promise<TorrentInfo | null> {
    const raw = await this.json(await this.read(`torrents/info?hashes=${encodeURIComponent(hash)}`), z.array(torrentSchema));
    const found = raw.find((t) => t.hash.toLowerCase() === hash.toLowerCase());
    return found ? toInfo(found) : null;
  }

  async getTrackers(hash: string): Promise<TrackerInfo[]> {
    const res = await this.read(`torrents/trackers?hash=${encodeURIComponent(hash)}`);
    if (res.status === 404) return [];
    const raw = await this.json(res, z.array(trackerSchema));
    return raw.map((t) => ({ host: hostOf(t.url), status: mapTrackerStatus(t.status), message: redactMessage(t.msg) }));
  }

  async getReannounceSeconds(hash: string): Promise<number | null> {
    const res = await this.read(`torrents/properties?hash=${encodeURIComponent(hash)}`);
    if (res.status === 404) return null;
    const props = await this.json(res, z.object({ reannounce: z.number().optional() }));
    return props.reannounce !== undefined && props.reannounce >= 0 ? props.reannounce : null;
  }

  async getFreeSpace(): Promise<number | null> {
    const res = await this.read('sync/maindata?rid=0');
    const data = await this.json(res, z.object({ server_state: z.object({ free_space_on_disk: z.number().optional() }).optional() }));
    const free = data.server_state?.free_space_on_disk;
    return free !== undefined && free >= 0 ? free : null;
  }

  /** qBittorrent 5 renamed pause to stop; fall back for 4.x. Mutations are never auto-retried. */
  async stop(hash: string): Promise<void> {
    const form = new URLSearchParams({ hashes: hash });
    if (this.stopEndpoint !== 'pause') {
      const res = await this.call('torrents/stop', form);
      if (res.ok) {
        this.stopEndpoint = 'stop';
        return;
      }
      if (res.status !== 404) throw new ClientError(`qBittorrent stop returned HTTP ${res.status}`, 'http');
      this.stopEndpoint = 'pause';
    }
    const res = await this.call('torrents/pause', form);
    if (!res.ok) throw new ClientError(`qBittorrent pause returned HTTP ${res.status}`, 'http');
  }

  /** qBittorrent 5 renamed resume to start; fall back for 4.x. Mutations are never auto-retried. */
  async start(hash: string): Promise<void> {
    const form = new URLSearchParams({ hashes: hash });
    if (this.startEndpoint !== 'resume') {
      const res = await this.call('torrents/start', form);
      if (res.ok) {
        this.startEndpoint = 'start';
        return;
      }
      if (res.status !== 404) throw new ClientError(`qBittorrent start returned HTTP ${res.status}`, 'http');
      this.startEndpoint = 'resume';
    }
    const res = await this.call('torrents/resume', form);
    if (!res.ok) throw new ClientError(`qBittorrent resume returned HTTP ${res.status}`, 'http');
  }

  async removeTag(hash: string, tag: string): Promise<void> {
    const res = await this.call('torrents/removeTags', new URLSearchParams({ hashes: hash, tags: tag }));
    if (!res.ok) throw new ClientError(`qBittorrent removeTags returned HTTP ${res.status}`, 'http');
  }

  async remove(hash: string, deleteFiles: boolean): Promise<void> {
    const res = await this.call('torrents/delete', new URLSearchParams({ hashes: hash, deleteFiles: String(deleteFiles) }));
    if (!res.ok) throw new ClientError(`qBittorrent delete returned HTTP ${res.status}`, 'http');
  }
}
