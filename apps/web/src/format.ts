export function duration(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined) return '—';
  const s = Math.max(0, Math.round(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export const ratio = (r: number | null | undefined) => (r === null || r === undefined ? '—' : r.toFixed(2));

export const dateTime = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : '—');

export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 5 ? 'just now' : `${duration(s)} ago`;
}

export const STATE_LABEL: Record<string, string> = {
  SEEDING: 'Seeding',
  AWAITING_ANNOUNCE: 'Awaiting announce',
  ANNOUNCE_OBSERVED: 'Announce observed',
  READY: 'Ready',
  COMPLETED: 'Completed',
  BLOCKED: 'Blocked',
};

export const ACTION_LABEL: Record<string, string> = {
  stop: 'Stop torrent',
  remove: 'Remove torrent, keep files',
  remove_with_files: 'Remove torrent and delete files',
};

export const splitList = (s: string) =>
  [...new Set(s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean))];

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}
