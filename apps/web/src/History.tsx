import { useState } from 'react';
import { usePoll } from './hooks';
import type { HistoryEntry } from './api';
import { ErrorNote, PageHead } from './components';
import { ACTION_LABEL, dateTime, duration, ratio } from './format';
import { ColumnPicker, useColumns, type Col } from './columns';

const PAGE = 50;

const COLS: Array<Col<HistoryEntry>> = [
  { id: 'time', label: 'Time', render: (h) => dateTime(h.at) },
  { id: 'torrent', label: 'Torrent', locked: true, className: 'name', render: (h) => h.torrentName },
  { id: 'client', label: 'Client', render: (h) => h.clientName },
  { id: 'tracker', label: 'Tracker', render: (h) => h.trackerHost ?? '—' },
  { id: 'rule', label: 'Rule', defaultHidden: true, render: (h) => h.ruleName ?? '—' },
  { id: 'ratio', label: 'Final ratio', numeric: true, render: (h) => ratio(h.ratio) },
  { id: 'seed', label: 'Final seed time', numeric: true, render: (h) => duration(h.seedingSeconds) },
  { id: 'reason', label: 'Eligibility reason', className: 'reason', render: (h) => h.eligibilityReason ?? '—' },
  {
    id: 'evidence',
    label: 'Announce evidence',
    className: 'reason',
    render: (h) => (h.evidence?.announceSeenAt ? `Announce observed ${dateTime(h.evidence.announceSeenAt)}, ${h.evidence.confirmations} confirmation(s). Tracker credit not verifiable.` : '—'),
  },
  { id: 'action', label: 'Action', render: (h) => ACTION_LABEL[h.action] },
  {
    id: 'result',
    label: 'Result',
    render: (h) => (
      <>
        <span className={`badge result-${h.result}`}>{h.result === 'dry-run' ? 'Dry run (nothing changed)' : h.result === 'success' ? 'Performed' : 'Failed'}</span>
        {h.error && <div className="error small">{h.error}</div>}
      </>
    ),
  },
];


export function HistoryPage() {
  const [offset, setOffset] = useState(0);
  const { data, error } = usePoll<{ total: number; entries: HistoryEntry[] }>(`/api/history?limit=${PAGE}&offset=${offset}`, 10000);
  const columns = useColumns('history', COLS);
  const total = data?.total ?? 0;
  return (
    <>
      <PageHead title="History">
        <span className="muted">{total} entries</span>
        <ColumnPicker cols={COLS} hidden={columns.hidden} toggle={columns.toggle} reset={columns.reset} />
      </PageHead>
      <ErrorNote error={error} />
      <div className="tablewrap">
        <table>
          <thead>
            <tr>{columns.visible.map((c) => <th key={c.id} className={c.numeric ? 'num' : ''}>{c.label}</th>)}</tr>
          </thead>
          <tbody>
            {data?.entries.map((h) => (
              <tr key={h.id}>
                {columns.visible.map((c) => (
                  <td key={c.id} className={[c.className, c.numeric ? 'num' : ''].filter(Boolean).join(' ')} title={c.id === 'torrent' ? h.torrentName : undefined}>{c.render(h)}</td>
                ))}
              </tr>
            ))}
            {data && data.entries.length === 0 && <tr><td colSpan={columns.visible.length} className="empty">No cleanup decisions yet.</td></tr>}
          </tbody>
        </table>
      </div>
      {total > PAGE && (
        <div className="toolbar">
          <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Newer</button>
          <button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>Older</button>
        </div>
      )}
    </>
  );
}
