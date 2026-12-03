import { useMemo, useState } from 'react';
import { type Activity as ActivityData, type Torrent, type TorrentDetail } from './api';
import { ErrorNote, LIMITATION, PageHead, StateBadge } from './components';
import { ACTION_LABEL, dateTime, duration, ratio } from './format';
import { usePoll, useNow } from './hooks';

type SortKey = 'name' | 'client' | 'trackerHost' | 'category' | 'ratio' | 'requiredRatio' | 'seedingSeconds' | 'requiredSeedSeconds' | 'countdown' | 'state';

const COLUMNS: Array<{ key: SortKey; label: string; numeric?: boolean }> = [
  { key: 'name', label: 'Torrent' },
  { key: 'client', label: 'Client' },
  { key: 'trackerHost', label: 'Tracker' },
  { key: 'category', label: 'Category' },
  { key: 'ratio', label: 'Ratio', numeric: true },
  { key: 'requiredRatio', label: 'Req. ratio', numeric: true },
  { key: 'seedingSeconds', label: 'Seeded', numeric: true },
  { key: 'requiredSeedSeconds', label: 'Req. time', numeric: true },
  { key: 'countdown', label: 'Next announce', numeric: true },
  { key: 'state', label: 'State' },
];

function sortValue(t: Torrent, key: SortKey): string | number {
  if (key === 'countdown') return t.countdownSeconds ?? Number.MAX_SAFE_INTEGER;
  const v = t[key as keyof Torrent];
  return typeof v === 'number' ? v : String(v ?? '').toLowerCase();
}

export function ActivityPage() {
  const { data, error } = usePoll<ActivityData>('/api/activity', 5000);
  const now = useNow(1000);
  const [text, setText] = useState('');
  const [state, setState] = useState('');
  const [client, setClient] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'state', desc: false });
  const [selected, setSelected] = useState<number | null>(null);

  const clients = useMemo(() => [...new Set((data?.torrents ?? []).map((t) => t.client))].sort(), [data]);
  const rows = useMemo(() => {
    const q = text.toLowerCase();
    const filtered = (data?.torrents ?? []).filter(
      (t) =>
        (!state || t.state === state) &&
        (!client || t.client === client) &&
        (!q || `${t.name} ${t.trackerHost} ${t.category}`.toLowerCase().includes(q)),
    );
    return filtered.sort((a, b) => {
      const x = sortValue(a, sort.key);
      const y = sortValue(b, sort.key);
      const c = x < y ? -1 : x > y ? 1 : 0;
      return sort.desc ? -c : c;
    });
  }, [data, text, state, client, sort]);

  const s = data?.summary;
  const countdown = (t: Torrent) => {
    if (t.countdownSeconds === null) return '—';
    if (!t.clientHealthy) return 'stale';
    return duration(t.countdownSeconds - (now - t.lastObservedAt) / 1000);
  };

  return (
    <>
      <PageHead title="Activity">
        <span className="muted">Last poll: {data?.lastPollCompletedAt ? new Date(data.lastPollCompletedAt).toLocaleTimeString() : '—'}</span>
      </PageHead>
      <ErrorNote error={error && `Unable to refresh (${error}); data shown may be stale.`} />
      <div className="summary">
        <div><b>{s?.seeding ?? 0}</b> Seeding</div>
        <div><b>{s?.awaitingAnnounce ?? 0}</b> Awaiting announce</div>
        <div><b>{s?.ready ?? 0}</b> Ready</div>
        <div><b>{s?.blocked ?? 0}</b> Blocked</div>
        <div><b>{s?.completed ?? 0}</b> Completed</div>
      </div>
      <div className="toolbar">
        <input placeholder="Filter by name, tracker, category" value={text} onChange={(e) => setText(e.target.value)} />
        <select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="">All states</option>
          {['SEEDING', 'AWAITING_ANNOUNCE', 'READY', 'BLOCKED', 'COMPLETED'].map((x) => <option key={x} value={x}>{x.replace('_', ' ').toLowerCase()}</option>)}
        </select>
        <select value={client} onChange={(e) => setClient(e.target.value)} aria-label="Client">
          <option value="">All clients</option>
          {clients.map((c) => <option key={c}>{c}</option>)}
        </select>
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th key={c.key} className={c.numeric ? 'num' : ''} onClick={() => setSort({ key: c.key, desc: sort.key === c.key && !sort.desc })} aria-sort={sort.key === c.key ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
                  {c.label}{sort.key === c.key ? (sort.desc ? ' ▾' : ' ▴') : ''}
                </th>
              ))}
              <th>Eligibility / blocked reason</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} className={selected === t.id ? 'clickable selected' : 'clickable'} onClick={() => setSelected(selected === t.id ? null : t.id)}>
                <td className="name" title={t.name}>{t.name}</td>
                <td>{t.client}{!t.clientHealthy && <span className="muted"> (offline)</span>}</td>
                <td>{t.trackerHost ?? '—'}</td>
                <td>{t.category || '—'}</td>
                <td className="num">{ratio(t.ratio)}</td>
                <td className="num">{ratio(t.requiredRatio)}</td>
                <td className="num">{duration(t.seedingSeconds)}</td>
                <td className="num">{duration(t.requiredSeedSeconds)}</td>
                <td className="num">{countdown(t)}</td>
                <td><StateBadge state={t.state} /></td>
                <td className="reason">{t.blockedReason ?? t.eligibleReason ?? '—'}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={11} className="empty">{data ? 'No managed torrents match.' : 'Loading…'} Torrents appear here once a client and a matching tracker rule are configured.</td></tr>}
          </tbody>
        </table>
      </div>
      {selected !== null && <Detail id={selected} onClose={() => setSelected(null)} />}
      <p className="muted small">{LIMITATION}</p>
    </>
  );
}

function Detail({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, error } = usePoll<TorrentDetail>(`/api/activity/${id}`, 5000);
  if (!data) return <section className="panel"><ErrorNote error={error} />Loading…</section>;
  const e = data.evidence;
  return (
    <section className="panel">
      <div className="pagehead">
        <h3>{data.name}</h3>
        <button onClick={onClose}>Close</button>
      </div>
      <dl className="kv">
        <dt>State</dt><dd><StateBadge state={data.state} /></dd>
        <dt>Why</dt><dd>{data.reason}</dd>
        {data.blockedReason && (<><dt>Blocked because</dt><dd className="error">{data.blockedReason}</dd></>)}
        <dt>Rule</dt><dd>{data.ruleName ?? 'none'} — action: {data.action ? ACTION_LABEL[data.action] : '—'}; extra grace {duration(data.graceSeconds ?? 0)}</dd>
        <dt>Client / tracker</dt><dd>{data.client} / {data.trackerHost ?? '—'} (client state: {data.torrentState ?? '—'})</dd>
        <dt>Eligible since</dt>
        <dd>
          {data.eligibility
            ? `${dateTime(data.eligibility.at)} — ${data.eligibility.reason} (ratio ${ratio(data.eligibility.ratio)}, seeded ${duration(data.eligibility.seedingSeconds)}, announce due in ${duration(data.eligibility.countdownSeconds)}, tracker ${data.eligibility.trackerStatus})`
            : 'Not eligible yet'}
        </dd>
        <dt>Announce evidence</dt>
        <dd>
          {e.announceSeenAt
            ? `A schedule-consistent announce was observed at ${dateTime(e.announceSeenAt)}; ${e.confirmations} confirming observation(s).`
            : 'No announce has been observed since eligibility.'}
          {e.note && <><br />{e.note}</>}
        </dd>
        <dt>Cleanup</dt>
        <dd>
          {data.completedAt ? `Performed ${dateTime(data.completedAt)}` : data.dryRunLogged ? 'Dry run: decision recorded, nothing was changed' : 'Not performed'}
          {data.cleanupAttempts > 0 && ` — ${data.cleanupAttempts} failed attempt(s), next retry ${dateTime(data.nextAttemptAt)}`}
        </dd>
        <dt>Info hash</dt><dd className="mono">{data.hash}</dd>
      </dl>
    </section>
  );
}
