import { useState } from 'react';
import { usePoll } from './hooks';
import type { HistoryEntry } from './api';
import { ErrorNote, PageHead } from './components';
import { ACTION_LABEL, dateTime, duration, ratio } from './format';

const PAGE = 50;

export function HistoryPage() {
  const [offset, setOffset] = useState(0);
  const { data, error } = usePoll<{ total: number; entries: HistoryEntry[] }>(`/api/history?limit=${PAGE}&offset=${offset}`, 10000);
  const total = data?.total ?? 0;
  return (
    <>
      <PageHead title="History">
        <span className="muted">{total} entries</span>
      </PageHead>
      <ErrorNote error={error} />
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {['Time', 'Torrent', 'Client', 'Tracker', 'Final ratio', 'Final seed time', 'Eligibility reason', 'Announce evidence', 'Action', 'Result'].map((h) => <th key={h}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {data?.entries.map((h) => (
              <tr key={h.id}>
                <td>{dateTime(h.at)}</td>
                <td className="name" title={h.torrentName}>{h.torrentName}</td>
                <td>{h.clientName}</td>
                <td>{h.trackerHost ?? '—'}</td>
                <td className="num">{ratio(h.ratio)}</td>
                <td className="num">{duration(h.seedingSeconds)}</td>
                <td className="reason">{h.eligibilityReason ?? '—'}</td>
                <td className="reason">
                  {h.evidence?.announceSeenAt ? `Announce observed ${dateTime(h.evidence.announceSeenAt)}, ${h.evidence.confirmations} confirmation(s). Tracker credit not verifiable.` : '—'}
                </td>
                <td>{ACTION_LABEL[h.action]}</td>
                <td>
                  <span className={`badge result-${h.result}`}>{h.result === 'dry-run' ? 'Dry run (nothing changed)' : h.result === 'success' ? 'Performed' : 'Failed'}</span>
                  {h.error && <div className="error small">{h.error}</div>}
                </td>
              </tr>
            ))}
            {data && data.entries.length === 0 && <tr><td colSpan={10} className="empty">No cleanup decisions yet.</td></tr>}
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
