import { useMemo, useState } from 'react';
import { type Activity as ActivityData, type Torrent, type TorrentDetail } from './api';
import { ErrorNote, LIMITATION, PageHead, StateBadge } from './components';
import { ACTION_LABEL, ago, dateTime, duration, ratio } from './format';
import { usePoll, useNow } from './hooks';
import { ColumnPicker, useColumns, type Col } from './columns';

export function ActivityPage() {
  const { data, error } = usePoll<ActivityData>('/api/activity', 5000);
  const now = useNow(1000);
  const [text, setText] = useState('');
  const [state, setState] = useState('');
  const [client, setClient] = useState('');
  const [sort, setSort] = useState<{ id: string; desc: boolean }>({ id: 'state', desc: false });
  const [selected, setSelected] = useState<number | null>(null);

  const countdown = (t: Torrent) => {
    if (t.countdownSeconds === null) return '—';
    if (!t.clientHealthy) return 'stale';
    const left = t.countdownSeconds - (now - t.lastObservedAt) / 1000;
    return left <= 0 ? 'due' : duration(left);
  };

  const cols: Array<Col<Torrent>> = [
    { id: 'name', label: 'Torrent', locked: true, className: 'name', sortValue: (t) => t.name.toLowerCase(), render: (t) => t.name },
    { id: 'client', label: 'Client', sortValue: (t) => t.client.toLowerCase(), render: (t) => <>{t.client}{!t.clientHealthy && <span className="muted"> (offline)</span>}</> },
    { id: 'tracker', label: 'Tracker', sortValue: (t) => t.trackerHost ?? '', render: (t) => t.trackerHost ?? '—' },
    { id: 'category', label: 'Category', sortValue: (t) => t.category, render: (t) => t.category || '—' },
    { id: 'ratio', label: 'Ratio', numeric: true, sortValue: (t) => t.ratio ?? -1, render: (t) => ratio(t.ratio) },
    { id: 'reqRatio', label: 'Req. ratio', numeric: true, sortValue: (t) => t.requiredRatio ?? -1, render: (t) => ratio(t.requiredRatio) },
    { id: 'seeded', label: 'Seeded', numeric: true, sortValue: (t) => t.seedingSeconds ?? -1, render: (t) => duration(t.seedingSeconds) },
    { id: 'reqTime', label: 'Req. time', numeric: true, sortValue: (t) => t.requiredSeedSeconds ?? -1, render: (t) => duration(t.requiredSeedSeconds) },
    { id: 'next', label: 'Next announce', numeric: true, sortValue: (t) => t.countdownSeconds ?? Number.MAX_SAFE_INTEGER, render: countdown },
    { id: 'state', label: 'State', sortValue: (t) => t.state, render: (t) => <StateBadge state={t.state} /> },
    { id: 'reason', label: 'Eligibility / blocked reason', className: 'reason', render: (t) => t.blockedReason ?? t.eligibleReason ?? '—' },
    { id: 'seen', label: 'Last observed', defaultHidden: true, sortValue: (t) => t.lastObservedAt, render: (t) => ago(t.lastObservedAt, now) },
  ];
  const columns = useColumns('activity', cols);
  const sortCol = cols.find((c) => c.id === sort.id);

  const clients = useMemo(() => [...new Set((data?.torrents ?? []).map((t) => t.client))].sort(), [data]);
  const rows = (data?.torrents ?? [])
    .filter((t) => {
      const q = text.toLowerCase();
      return (!state || t.state === state) && (!client || t.client === client) && (!q || `${t.name} ${t.trackerHost} ${t.category}`.toLowerCase().includes(q));
    })
    .sort((a, b) => {
      if (!sortCol?.sortValue) return 0;
      const x = sortCol.sortValue(a);
      const y = sortCol.sortValue(b);
      const c = x < y ? -1 : x > y ? 1 : 0;
      return sort.desc ? -c : c;
    });

  const s = data?.summary;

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
        <ColumnPicker cols={cols} hidden={columns.hidden} toggle={columns.toggle} reset={columns.reset} />
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {columns.visible.map((c) => (
                <th
                  key={c.id}
                  className={c.numeric ? 'num' : ''}
                  onClick={c.sortValue ? () => setSort({ id: c.id, desc: sort.id === c.id && !sort.desc }) : undefined}
                  aria-sort={c.sortValue ? (sort.id === c.id ? (sort.desc ? 'descending' : 'ascending') : 'none') : undefined}
                >
                  {c.label}{sort.id === c.id ? (sort.desc ? ' ▾' : ' ▴') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} className={selected === t.id ? 'clickable selected' : 'clickable'} onClick={() => setSelected(selected === t.id ? null : t.id)}>
                {columns.visible.map((c) => (
                  <td key={c.id} className={[c.className, c.numeric ? 'num' : ''].filter(Boolean).join(' ')} title={c.id === 'name' ? t.name : undefined}>{c.render(t)}</td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={columns.visible.length} className="empty">{data ? 'No managed torrents match.' : 'Loading…'} Torrents appear here once a client and a matching tracker rule are configured.</td></tr>}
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
