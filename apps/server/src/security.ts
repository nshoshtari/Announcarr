import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Encrypts qBittorrent passwords at rest (AES-256-GCM). The key lives in a
 * separate 0600 file next to the database (or comes from ANNOUNCARR_SECRET_KEY),
 * so a copy of the database alone does not reveal credentials. Announcarr must
 * be able to decrypt them to log in to qBittorrent, so anyone who can read the
 * whole data directory can recover them.
 */
export class Secrets {
  private constructor(private readonly key: Buffer) {}

  static fromKey(key: Buffer): Secrets {
    if (key.length !== 32) throw new Error('Secret key must be 32 bytes');
    return new Secrets(key);
  }

  static load(dataDir: string, envKey?: string): Secrets {
    if (envKey) return new Secrets(createHash('sha256').update(envKey).digest());
    const path = resolve(dataDir, 'secret.key');
    if (existsSync(path)) return new Secrets(Buffer.from(readFileSync(path, 'utf8').trim(), 'hex'));
    const key = randomBytes(32);
    writeFileSync(path, key.toString('hex'), { mode: 0o600 });
    return new Secrets(key);
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
  }

  decrypt(stored: string): string {
    const [version, iv, tag, data] = stored.split(':');
    if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('Unsupported credential format');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  }
}

const scryptAsync = (password: string, salt: Buffer) =>
  new Promise<Buffer>((res, rej) => scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt);
  return `scrypt:${salt.toString('base64')}:${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split(':');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const newToken = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
