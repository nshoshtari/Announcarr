import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { openDatabase } from './db.js';
import { Secrets, hashPassword } from './security.js';
import { LOG_LEVELS, Store } from './store.js';
import { Poller } from './poller.js';
import { buildApp, qbitFactory } from './app.js';

const env = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    DATA_DIR: z.string().optional(),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    ANNOUNCARR_USERNAME: z.string().optional(),
    ANNOUNCARR_PASSWORD: z.string().optional(),
    ANNOUNCARR_SECRET_KEY: z.string().optional(),
    ANNOUNCARR_AUTH_DISABLED: z.enum(['true', 'false']).default('false'),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
  })
  .parse(process.env);

const here = import.meta.dirname;
const version = process.env.APP_VERSION || (JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')) as { version: string }).version;

// Default: <repo>/data for local runs (the Docker image sets DATA_DIR=/config).
const dataDir = resolve(env.DATA_DIR ?? resolve(here, '../../../data'));
const db = openDatabase(dataDir);
const store = new Store(db, Secrets.load(dataDir, env.ANNOUNCARR_SECRET_KEY), { logLevel: env.LOG_LEVEL });
const authDisabled = env.ANNOUNCARR_AUTH_DISABLED === 'true';

// Initial authentication: an account from the environment (only if none exists yet), else a one-time setup token.
let setupToken: string | null = null;
if (!authDisabled && !store.hasUsers()) {
  if (env.ANNOUNCARR_USERNAME && env.ANNOUNCARR_PASSWORD) {
    store.upsertUser(env.ANNOUNCARR_USERNAME, await hashPassword(env.ANNOUNCARR_PASSWORD));
  } else {
    setupToken = randomBytes(12).toString('hex');
  }
}

const poller = new Poller({
  store,
  createClient: qbitFactory(store),
  // Late-bound: the logger belongs to the Fastify instance created below.
  log: { debug: (o, m) => app.log.debug(o, m), info: (o, m) => app.log.info(o, m), warn: (o, m) => app.log.warn(o, m), error: (o, m) => app.log.error(o, m) },
});

const app = await buildApp({
  store,
  poller,
  version,
  logLevel: store.getSettings().logLevel,
  webRoot: resolve(here, '../../web/dist'),
  authDisabled,
  setupToken,
  trustProxy: env.TRUST_PROXY === 'true',
});

if (authDisabled) app.log.warn('Authentication is DISABLED (ANNOUNCARR_AUTH_DISABLED=true). Only run this behind a trusted authenticating proxy.');
if (setupToken) app.log.warn(`No account exists yet. Open the web UI and create one with setup token: ${setupToken}`);
if (store.getSettings().dryRun) app.log.info('Dry-run mode is ON: no torrent will be stopped or removed until it is turned off in Settings.');

await app.listen({ host: '0.0.0.0', port: env.PORT });
poller.start();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'Shutting down');
  const force = setTimeout(() => process.exit(1), 20_000);
  force.unref();
  await poller.stop();
  await app.close();
  db.close();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown(signal));
