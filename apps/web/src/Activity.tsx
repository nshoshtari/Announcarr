import { Fragment, useMemo, useState } from 'react';
import { api, type Activity as ActivityData, type ChecklistStep, type Torrent, type TorrentDetail } from './api';
import { ErrorNote, LIMITATION, PageHead, StateBadge } from './components';
import { ACTION_LABEL, STATE_LABEL, ago, dateTime, duration, ratio } from './format';
import { usePoll, useNow } from './hooks';
import { ColumnPicker, useColumns, type Col } from './columns';

export function ActivityPage() {
  const { data, error, reload } = usePoll<ActivityData>('/api/activity', 5000);
  const now = useNow(1000);
  const [text, setText] = useState('');
  const [state, setState] = useState('');
  const [client, setClient] = useState('');
  const [sort, setSort] = useState<{ id: string; desc: boolean }>({ id: 'state', desc: false });
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const toggleSelected = (ids: number[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) (on ? next.add(id) : next.delete(id));
      return next;
    });
  const toggleRow = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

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
    { id: 'reason', label: 'Eligibility / blocked reason', className: 'reason', render: (t) => t.blockedReason ?? (t.state === 'AWAITING_ANNOUNCE' || t.state === 'ANNOUNCE_OBSERVED' || t.state === 'READY' ? t.reason : t.eligibleReason) ?? '—' },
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
  const visibleIds = rows.map((t) => t.id);
  const chosen = (data?.torrents ?? []).filter((t) => selected.has(t.id));
  const allChecked = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const removeSelected = async (deleteFiles: boolean) => {
    if (chosen.length === 0) return;
    const early = chosen.filter((t) => !['READY', 'COMPLETED'].includes(t.state));
    const lines = [
      `${deleteFiles ? 'Remove AND PERMANENTLY DELETE FILES for' : 'Remove'} ${chosen.length} torrent${chosen.length === 1 ? '' : 's'} from qBittorrent?`,
      ...chosen.slice(0, 8).map((t) => `• ${t.name} (${t.client})`),
      ...(chosen.length > 8 ? [`• …and ${chosen.length - 8} more`] : []),
    ];
    if (early.length > 0) {
      lines.push('', `WARNING: ${early.length} of these ${early.length === 1 ? 'has' : 'have'} not been confirmed as safe to remove (requirement not met, or no announce observed yet). Removing now may cause a Hit and Run on the tracker.`);
    }
    lines.push('', 'This takes effect immediately, even in dry-run mode.');
    if (!confirm(lines.join('\n'))) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const res = await api<{ results: Array<{ id: number; name: string | null; ok: boolean; error: string | null }> }>('/api/activity/remove', {
        method: 'POST',
        body: { ids: chosen.map((t) => t.id), deleteFiles },
      });
      const failed = res.results.filter((r) => !r.ok);
      toggleSelected(res.results.filter((r) => r.ok).map((r) => r.id), false);
      setNotice({
        ok: failed.length === 0,
        text: `${res.results.length - failed.length} removed.` + failed.map((r) => ` ${r.name ?? `#${r.id}`}: ${r.error}`).join(''),
      });
      await reload();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : 'Request failed' });
    } finally {
      setBusy(false);
    }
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
        <div><b>{s?.announceObserved ?? 0}</b> Announce observed</div>
        <div><b>{s?.ready ?? 0}</b> Ready</div>
        <div><b>{s?.blocked ?? 0}</b> Blocked</div>
        <div><b>{s?.completed ?? 0}</b> Completed</div>
      </div>
      <div className="toolbar">
        <input placeholder="Filter by name, tracker, category" value={text} onChange={(e) => setText(e.target.value)} />
        <select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="">All states</option>
          {['SEEDING', 'AWAITING_ANNOUNCE', 'ANNOUNCE_OBSERVED', 'READY', 'BLOCKED', 'COMPLETED'].map((x) => <option key={x} value={x}>{STATE_LABEL[x]}</option>)}
        </select>
        <select value={client} onChange={(e) => setClient(e.target.value)} aria-label="Client">
          <option value="">All clients</option>
          {clients.map((c) => <option key={c}>{c}</option>)}
        </select>
        <ColumnPicker cols={cols} hidden={columns.hidden} toggle={columns.toggle} reset={columns.reset} />
      </div>
      {selected.size > 0 && (
        <div className="toolbar">
          <span>{selected.size} selected</span>
          <button disabled={busy} onClick={() => void removeSelected(false)}>Remove (keep files)</button>
          <button disabled={busy} className="danger" onClick={() => void removeSelected(true)}>Remove and delete files</button>
          <button disabled={busy} onClick={() => setSelected(new Set())}>Clear selection</button>
        </div>
      )}
      {notice && <p className={notice.ok ? 'ok' : 'error'} role="status">{notice.text}</p>}
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>
                <input type="checkbox" aria-label="Select all shown torrents" checked={allChecked} onChange={(e) => toggleSelected(visibleIds, e.target.checked)} />
              </th>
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
            {rows.map((t) => {
              const open = expanded.has(t.id);
              return (
                <Fragment key={t.id}>
                  <tr
                    className={open ? 'clickable selected' : 'clickable'}
                    onClick={() => toggleRow(t.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleRow(t.id);
                      }
                    }}
                    tabIndex={0}
                    aria-expanded={open}
                  >
                    <td onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <input type="checkbox" aria-label={`Select ${t.name}`} checked={selected.has(t.id)} onChange={(e) => toggleSelected([t.id], e.target.checked)} />
                    </td>
                    {columns.visible.map((c, i) => (
                      <td key={c.id} className={[c.className, c.numeric ? 'num' : ''].filter(Boolean).join(' ')} title={c.id === 'name' ? t.name : undefined}>
                        {i === 0 && <span className="chevron" aria-hidden>{open ? '▾' : '▸'}</span>}
                        {c.render(t)}
                      </td>
                    ))}
                  </tr>
                  {open && (
                    <tr className="detailrow">
                      <td colSpan={columns.visible.length + 1}>
                        <Detail id={t.id} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={columns.visible.length + 1} className="empty">{data ? 'No managed torrents match.' : 'Loading…'} Torrents appear here once a client and a matching tracker rule are configured.</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="muted small">{LIMITATION}</p>
    </>
  );
}

const MARK = { done: '✓', current: '●', pending: '○', failed: '✗' } as const;

function Checklist({ steps }: { steps: ChecklistStep[] }) {
  const now = useNow(1000);
  return (
    <ol className="checklist">
      {steps.map((s) => {
        // Expected times (next announce, end of grace, retry) get a live countdown instead of a stale number.
        const expected = s.at !== null && s.status !== 'done';
        const left = expected ? (s.at! - now) / 1000 : 0;
        return (
          <li key={s.id} className={`step step-${s.status}`}>
            <span className="mark" aria-label={s.status}>{MARK[s.status]}</span>
            <span className="steplabel">{s.label}</span>
            <span className="stepdetail">
              {s.detail}
              {s.at !== null && s.status === 'done' && <span className="muted"> — {dateTime(s.at)}</span>}
              {expected && (
                <span className="muted"> — {new Date(s.at!).toLocaleTimeString()} ({left > 0 ? `in ${duration(left)}` : 'due, waiting for the next poll'})</span>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Detail({ id }: { id: number }) {
  const { data, error } = usePoll<TorrentDetail>(`/api/activity/${id}`, 5000);
  if (!data) return <div className="expand"><ErrorNote error={error} />Loading…</div>;
  const e = data.evidence;
  return (
    <div className="expand">
      <Checklist steps={data.checklist} />
      <dl className="kv">
        <dt>Summary</dt><dd>{data.reason}</dd>
        {e.note && (<><dt>Note</dt><dd>{e.note}</dd></>)}
        <dt>Rule</dt><dd>{data.ruleName ?? 'none'} — action: {data.action ? ACTION_LABEL[data.action] : '—'}; extra grace {duration(data.graceSeconds ?? 0)}</dd>
        <dt>Client / tracker</dt><dd>{data.client} / {data.trackerHost ?? '—'} (client state: {data.torrentState ?? '—'})</dd>
        <dt>Info hash</dt><dd className="mono">{data.hash}</dd>
      </dl>
    </div>
  );
}
