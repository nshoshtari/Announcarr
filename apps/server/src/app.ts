import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import staticPlugin from '@fastify/static';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ClientError, QbitClient, normalizeBaseUrl, type TorrentClient } from './qbit.js';
import type { Poller } from './poller.js';
import { LOG_LEVELS, type ClientRecord, type Store, type TrackedTorrent } from './store.js';
import { buildChecklist } from './checklist.js';
import { RANGES, buildMetrics } from './metrics.js';
import { hashPassword, newToken, safeEqual, sha256, verifyPassword } from './security.js';

export const SESSION_COOKIE = 'announcarr_session';
const SESSION_MS = 7 * 86_400_000;

export interface AppDeps {
  store: Store;
  poller: Poller;
  version: string;
  logLevel: string;
  /** Directory containing the built frontend, if any. */
  webRoot?: string;
  authDisabled?: boolean;
  /** One-time token required to create the first account (when no account exists). */
  setupToken?: string | null;
  trustProxy?: boolean;
}

// ---- validation ----

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .refine((h) => HOSTNAME.test(h), 'Must be a bare hostname such as tracker.example.org (no scheme, port or path)');
const list = z.array(z.string().trim().min(1).max(128)).max(100).default([]);

const clientSchema = z.object({
  name: z.string().trim().min(1).max(64),
  url: z
    .string()
    .trim()
    .transform((v, ctx) => {
      try {
        return normalizeBaseUrl(v);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : 'Invalid URL' });
        return z.NEVER;
      }
    }),
  username: z.string().max(128).default(''),
  password: z.string().max(256).optional(),
  authMode: z.enum(['password', 'apiKey', 'basic']).default('password'),
  apiKey: z.string().trim().max(256).optional(),
  allowUnscopedDeletion: z.boolean().default(false),
  holdTag: z.string().trim().max(64).refine((t) => !t.includes(','), 'A tag cannot contain a comma').default(''),
  enabled: z.boolean().default(true),
  includeCategories: list,
  excludeCategories: list,
  includeTags: list,
  excludeTags: list,
});

const ruleSchema = z.object({
  clientId: z.number().int().positive(),
  name: z.string().trim().min(1).max(64),
  hosts: z
    .array(hostname)
    .min(1)
    .max(20)
    .transform((h) => [...new Set(h)]),
  minRatio: z.number().positive().max(1000),
  minSeedSeconds: z.number().int().positive().max(3650 * 86400),
  graceSeconds: z.number().int().min(0).max(7 * 86400).default(0),
  action: z.enum(['stop', 'remove', 'remove_with_files']),
  enabled: z.boolean().default(true),
  hardLimitSeconds: z.number().int().positive().max(3650 * 86400).nullable().default(null),
  diskGuardBytes: z.number().int().positive().max(2 ** 50).nullable().default(null),
}).refine((r) => r.hardLimitSeconds === null || r.hardLimitSeconds > r.minSeedSeconds, {
  message: 'The hard limit must be longer than the minimum seeding time',
  path: ['hardLimitSeconds'],
});

const settingsSchema = z
  .object({
    dryRun: z.boolean(),
    pollIntervalSeconds: z.number().int().min(15).max(3600),
    defaultCleanupAction: z.enum(['stop', 'remove', 'remove_with_files']),
    logLevel: z.enum(LOG_LEVELS),
    historyRetentionDays: z.number().int().min(0).max(3650),
    allowDeleteFiles: z.boolean(),
  })
  .partial();

const credentialsSchema = z.object({ username: z.string().trim().min(1).max(64), password: z.string().min(1).max(256) });
const newPasswordSchema = z.string().min(10, 'Use at least 10 characters').max(256);

const idParam = z.object({ id: z.coerce.number().int().positive() });

// ---- helpers ----

function cookieValue(req: FastifyRequest, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function clientDto(c: ClientRecord, poller: Poller) {
  const status = poller.getClientStatus(c.id);
  return {
    ...c,
    // Credentials are never returned; only whether one is stored.
    hasPassword: true,
    health: status
      ? { state: status.state, lastAttemptAt: status.lastAttemptAt, lastSuccessAt: status.lastSuccessAt, lastError: status.lastError, torrentCount: status.torrentCount, failedTorrents: status.failedTorrents }
      : { state: c.enabled ? 'unknown' : 'disabled', lastAttemptAt: null, lastSuccessAt: null, lastError: null, torrentCount: null, failedTorrents: 0 },
  };
}

function torrentDto(t: TrackedTorrent, clients: Map<number, ClientRecord>, poller: Poller, detail: boolean, dryRun = true) {
  const status = poller.getClientStatus(t.clientId);
  const summary = {
    id: t.id,
    clientId: t.clientId,
    client: clients.get(t.clientId)?.name ?? 'unknown',
    clientHealthy: status?.state === 'ok',
    name: t.name,
    trackerHost: t.trackerHost,
    category: t.category,
    ratio: t.ratio,
    requiredRatio: t.requiredRatio,
    seedingSeconds: t.seedingSeconds,
    requiredSeedSeconds: t.requiredSeedSeconds,
    countdownSeconds: t.countdownSeconds,
    state: t.state,
    reason: t.reason,
    blockedReason: t.blockedReason,
    eligibleReason: t.eligibility?.reason ?? null,
    lastObservedAt: t.lastObservedAt,
  };
  if (!detail) return summary;
  return {
    ...summary,
    hash: t.hash,
    ruleName: t.ruleName,
    action: t.action,
    graceSeconds: t.graceSeconds,
    torrentState: t.torrentState,
    eligibility: t.eligibility,
    evidence: t.evidence,
    checklist: buildChecklist({ ...t, now: Date.now(), dryRun, requiredRatio: t.requiredRatio, requiredSeedSeconds: t.requiredSeedSeconds }),
    dryRunLogged: t.dryRunLogged,
    cleanupAttempts: t.cleanupAttempts,
    nextAttemptAt: t.nextAttemptAt,
    completedAt: t.completedAt,
    firstSeenAt: t.firstSeenAt,
  };
}

/** Build the real qBittorrent client for a stored record. */
export function qbitFactory(store: Store) {
  return (c: ClientRecord): TorrentClient =>
    new QbitClient(c.url, c.username, store.getClientPassword(c.id) ?? '', { apiKey: store.getClientApiKey(c.id), basicAuth: c.authMode === 'basic' });
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { store, poller } = deps;
  const app = Fastify({
    logger: { level: deps.logLevel, redact: ['req.headers.cookie', 'req.headers.authorization'] },
    trustProxy: deps.trustProxy ?? false,
    connectionTimeout: 30_000,
    requestTimeout: 30_000,
    bodyLimit: 64 * 1024,
  });
  let setupToken = deps.setupToken ?? null;

  // ---- security headers ----
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (reply.request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  // ---- authentication ----
  const PUBLIC = new Set(['/api/auth/status', '/api/auth/login', '/api/auth/setup']);
  const failures = new Map<string, { count: number; resetAt: number }>();

  const currentUser = (req: FastifyRequest): string | null => {
    const token = cookieValue(req, SESSION_COOKIE);
    return token ? store.getSession(sha256(token), Date.now()) : null;
  };

  const setSessionCookie = (req: FastifyRequest, reply: FastifyReply, token: string, maxAgeSeconds: number) => {
    const secure = req.protocol === 'https' ? '; Secure' : '';
    reply.header('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`);
  };

  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    if (!path.startsWith('/api/')) return;
    // CSRF defence in depth on top of SameSite=Strict: refuse cross-origin state changes.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try {
          originHost = new URL(origin).host;
        } catch {
          /* invalid origin */
        }
        if (originHost !== (req.host || req.headers.host)) return reply.code(403).send({ error: 'Cross-origin request refused' });
      }
    }
    if (deps.authDisabled || PUBLIC.has(path)) return;
    if (!currentUser(req)) return reply.code(401).send({ error: 'Authentication required' });
  });

  app.get('/api/auth/status', async (req) => ({
    authDisabled: !!deps.authDisabled,
    setupRequired: !deps.authDisabled && !store.hasUsers(),
    authenticated: !!deps.authDisabled || currentUser(req) !== null,
  }));

  app.post('/api/auth/setup', async (req, reply) => {
    if (deps.authDisabled || store.hasUsers() || !setupToken) return reply.code(409).send({ error: 'Setup is not available' });
    const body = z.object({ token: z.string(), username: z.string().trim().min(1).max(64), password: newPasswordSchema }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    if (!safeEqual(body.data.token, setupToken)) return reply.code(403).send({ error: 'Invalid setup token (see the container log)' });
    store.upsertUser(body.data.username, await hashPassword(body.data.password));
    setupToken = null;
    app.log.info({ username: body.data.username }, 'Initial account created');
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const ip = req.ip;
    const now = Date.now();
    const f = failures.get(ip);
    if (f && f.resetAt > now && f.count >= 5) return reply.code(429).send({ error: 'Too many failed attempts; try again later' });
    const body = credentialsSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Username and password are required' });
    const stored = store.getPasswordHash(body.data.username);
    // Always spend the same hashing effort so unknown users are not distinguishable.
    const ok = stored ? await verifyPassword(body.data.password, stored) : (await hashPassword(body.data.password), false);
    if (!ok) {
      failures.set(ip, { count: (f && f.resetAt > now ? f.count : 0) + 1, resetAt: f && f.resetAt > now ? f.resetAt : now + 15 * 60_000 });
      app.log.warn({ ip }, 'Failed login attempt');
      return reply.code(401).send({ error: 'Invalid username or password' });
    }
    failures.delete(ip);
    const token = newToken();
    store.createSession(sha256(token), body.data.username, now + SESSION_MS);
    setSessionCookie(req, reply, token, SESSION_MS / 1000);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = cookieValue(req, SESSION_COOKIE);
    if (token) store.deleteSession(sha256(token));
    setSessionCookie(req, reply, '', 0);
    return { ok: true };
  });

  app.post('/api/auth/password', async (req, reply) => {
    const username = currentUser(req);
    if (!username) return reply.code(400).send({ error: 'Not available without authentication' });
    const body = z.object({ currentPassword: z.string(), newPassword: newPasswordSchema }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const stored = store.getPasswordHash(username);
    if (!stored || !(await verifyPassword(body.data.currentPassword, stored))) return reply.code(403).send({ error: 'Current password is incorrect' });
    store.upsertUser(username, await hashPassword(body.data.newPassword));
    store.deleteSessionsFor(username);
    const token = newToken();
    store.createSession(sha256(token), username, Date.now() + SESSION_MS);
    setSessionCookie(req, reply, token, SESSION_MS / 1000);
    return { ok: true };
  });

  // ---- health & status ----
  const healthStatus = () => {
    const interval = store.getSettings().pollIntervalSeconds * 1000;
    const last = poller.lastPollCompletedAt;
    // Unhealthy only if the polling loop looks stuck (several intervals without finishing a cycle).
    const stalled = last !== null && Date.now() - last > Math.max(interval * 5, 600_000);
    return { ok: !stalled, status: stalled ? 'stalled' : 'ok', version: deps.version, lastPollCompletedAt: last };
  };
  app.get('/health', async (_req, reply) => {
    const h = healthStatus();
    return reply.code(h.ok ? 200 : 503).send(h);
  });

  app.get('/api/status', async () => {
    const settings = store.getSettings();
    return {
      version: deps.version,
      node: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      dryRun: settings.dryRun,
      authDisabled: !!deps.authDisabled,
      health: healthStatus().status,
      lastPollStartedAt: poller.lastPollStartedAt,
      lastPollCompletedAt: poller.lastPollCompletedAt,
      lastPollError: poller.lastPollError,
      clients: store.listClients().map((c) => ({ id: c.id, name: c.name, ...clientDto(c, poller).health })),
    };
  });

  // ---- activity & history ----
  app.get('/api/activity', async () => {
    const clients = new Map(store.listClients().map((c) => [c.id, c]));
    const rows = store.listTracked();
    const count = (s: string) => rows.filter((r) => r.state === s).length;
    return {
      dryRun: store.getSettings().dryRun,
      lastPollCompletedAt: poller.lastPollCompletedAt,
      summary: { seeding: count('SEEDING'), awaitingAnnounce: count('AWAITING_ANNOUNCE'), announceObserved: count('ANNOUNCE_OBSERVED'), ready: count('READY'), blocked: count('BLOCKED'), completed: count('COMPLETED') },
      torrents: rows.map((r) => torrentDto(r, clients, poller, false)),
    };
  });

  app.get('/api/activity/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const row = store.getTracked(id);
    if (!row) return reply.code(404).send({ error: 'Not found' });
    return torrentDto(row, new Map(store.listClients().map((c) => [c.id, c])), poller, true, store.getSettings().dryRun);
  });

  /** Manually remove managed torrents from their client. */
  app.post('/api/activity/remove', async (req) => {
    const body = z.object({ ids: z.array(z.number().int().positive()).min(1).max(200), deleteFiles: z.boolean().default(false) }).parse(req.body);
    return { results: await poller.removeManually(body.ids, body.deleteFiles) };
  });

  app.get('/api/metrics', async (req) => {
    const q = z
      .object({
        range: z.enum(Object.keys(RANGES) as [keyof typeof RANGES, ...Array<keyof typeof RANGES>]).default('7d'),
        client: z.coerce.number().int().positive().optional(),
      })
      .parse(req.query);
    return buildMetrics(store, poller, q.range, Date.now(), q.client ?? null);
  });

  app.get('/api/history', async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    return store.listHistory(q.limit, q.offset);
  });

  // ---- clients ----
  app.get('/api/clients', async () => store.listClients().map((c) => clientDto(c, poller)));

  app.post('/api/clients', async (req, reply) => {
    const input = clientSchema.parse(req.body);
    try {
      return reply.code(201).send(clientDto(store.createClient(input), poller));
    } catch (err) {
      if (String(err).includes('UNIQUE')) return reply.code(409).send({ error: 'A client with that name already exists' });
      throw err;
    }
  });

  app.put('/api/clients/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const input = clientSchema.parse(req.body);
    try {
      const updated = store.updateClient(id, input);
      return updated ? clientDto(updated, poller) : reply.code(404).send({ error: 'Not found' });
    } catch (err) {
      if (String(err).includes('UNIQUE')) return reply.code(409).send({ error: 'A client with that name already exists' });
      throw err;
    }
  });

  app.delete('/api/clients/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    return store.deleteClient(id) ? reply.code(204).send() : reply.code(404).send({ error: 'Not found' });
  });

  /** Test unsaved settings. If `id` is given and no password is supplied, the stored password is used. */
  app.post('/api/clients/test', async (req) => {
    const body = clientSchema.extend({ id: z.number().int().positive().optional() }).parse(req.body);
    const password = body.password || (body.id ? store.getClientPassword(body.id) : '') || '';
    const apiKey = body.authMode === 'apiKey' ? body.apiKey || (body.id ? store.getClientApiKey(body.id) : '') : '';
    if (body.authMode === 'apiKey' && !apiKey) return { ok: false, error: 'Enter the API key' };
    try {
      const info = await new QbitClient(body.url, body.username, password, { readRetries: 0, apiKey, basicAuth: body.authMode === 'basic' }).testConnection();
      return { ok: true, ...info };
    } catch (err) {
      return { ok: false, error: err instanceof ClientError ? err.message : 'Connection test failed' };
    }
  });

  // ---- rules ----
  const requireClient = (id: number, reply: FastifyReply) =>
    store.getClient(id) ? true : (reply.code(400).send({ error: 'Choose an existing client for this rule' }), false);
  app.get('/api/rules', async (req) => {
    const q = z.object({ clientId: z.coerce.number().int().positive().optional() }).parse(req.query);
    return store.listRules(q.clientId);
  });
  app.post('/api/rules', async (req, reply) => {
    const input = ruleSchema.parse(req.body);
    if (!requireClient(input.clientId, reply)) return reply;
    return reply.code(201).send(store.createRule(input));
  });
  app.put('/api/rules/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const input = ruleSchema.parse(req.body);
    if (!requireClient(input.clientId, reply)) return reply;
    const updated = store.updateRule(id, input);
    return updated ?? reply.code(404).send({ error: 'Not found' });
  });
  app.delete('/api/rules/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    return store.deleteRule(id) ? reply.code(204).send() : reply.code(404).send({ error: 'Not found' });
  });

  // ---- settings ----
  app.get('/api/settings', async () => store.getSettings());
  app.put('/api/settings', async (req) => {
    const settings = store.updateSettings(settingsSchema.parse(req.body));
    app.log.level = settings.logLevel;
    app.log.warn({ dryRun: settings.dryRun, allowDeleteFiles: settings.allowDeleteFiles }, 'Settings updated');
    return settings;
  });

  // ---- errors ----
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ') });
    }
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err: err.message }, 'Request failed');
    return reply.code(status).send({ error: status === 500 ? 'Internal server error' : err.message });
  });

  // ---- frontend ----
  const webRoot = deps.webRoot;
  if (webRoot && existsSync(resolve(webRoot, 'index.html'))) {
    await app.register(staticPlugin, { root: webRoot, wildcard: false });
    const index = readFileSync(resolve(webRoot, 'index.html'), 'utf8');
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.type('text/html').send(index);
      return reply.code(404).send({ error: 'Not found' });
    });
  }

  return app;
}
