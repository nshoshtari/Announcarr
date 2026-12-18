import { useState } from 'react';
import { type Metrics, type MetricsRange } from './api';
import { ErrorNote, PageHead } from './components';
import { bytes, duration } from './format';
import { usePoll } from './hooks';
import { BarChart, LineChart, type Series } from './Charts';

const STATE_SERIES: Series[] = [
  { key: 'seeding', label: 'Seeding', color: '#5b8def' },
  { key: 'awaiting', label: 'Awaiting announce', color: '#e3b341' },
  { key: 'observed', label: 'Announce observed', color: '#35c5f4' },
  { key: 'ready', label: 'Ready', color: '#4cc38a' },
  { key: 'blocked', label: 'Blocked', color: '#f0626f' },
  { key: 'completed', label: 'Completed', color: '#8b97a8' },
];
const CLEANUP_SERIES: Series[] = [
  { key: 'removed', label: 'Removed', color: '#4cc38a' },
  { key: 'stopped', label: 'Stopped', color: '#5b8def' },
  { key: 'failed', label: 'Failed', color: '#f0626f' },
];

export function MetricsPage() {
  const [range, setRange] = useState<MetricsRange>('7d');
  const { data, error } = usePoll<Metrics>(`/api/metrics?range=${range}`, 30000);
  const t = data?.cleanup.totals;
  const cur = data?.current;

  return (
    <>
      <PageHead title="Metrics">
        <select value={range} onChange={(e) => setRange(e.target.value as MetricsRange)} aria-label="Time range">
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
          <option value="90d">Last 90 days</option>
        </select>
      </PageHead>
      <ErrorNote error={error && `Unable to refresh (${error}).`} />
      {!data ? <p className="muted">Loading…</p> : (
        <>
          <div className="summary">
            <div><b>{bytes(t!.bytesFreed)}</b> Space freed</div>
            <div><b>{t!.removed}</b> Removed{t!.manual > 0 && <span className="muted"> ({t!.manual} manual)</span>}</div>
            <div><b>{t!.stopped}</b> Stopped</div>
            <div><b>{t!.failed}</b> Failed</div>
            <div><b>{t!.dryRun}</b> Dry-run decisions</div>
            <div><b>{cur!.lastPollDurationMs === null ? '—' : `${cur!.lastPollDurationMs} ms`}</b> Last poll</div>
          </div>
          <p className="muted small">
            Space freed counts only “Remove and delete files”, using the size recorded at removal; entries from before this was recorded count as zero.
            Charts for torrent states and client health fill in from when snapshots started (every 5 minutes) and are pruned with history retention.
          </p>

          <div className="cards">
            <section className="card">
              <h3>Torrent states over time</h3>
              {data.trends.states.length === 0 ? <p className="muted">No snapshots yet; the first appears after a poll.</p> : (
                <BarChart data={data.trends.states} series={STATE_SERIES} since={data.since} now={data.now} bucketMs={data.bucketMs} />
              )}
            </section>
            <section className="card">
              <h3>Cleanup outcomes</h3>
              <BarChart data={data.cleanup.series} series={CLEANUP_SERIES} since={data.since} now={data.now} bucketMs={data.bucketMs} />
            </section>
            <section className="card">
              <h3>Space freed</h3>
              <BarChart data={data.cleanup.series} series={[{ key: 'bytesFreed', label: 'Freed', color: '#4cc38a' }]} since={data.since} now={data.now} bucketMs={data.bucketMs} fmt={bytes} />
            </section>
            <section className="card">
              <h3>Poll duration (average, ms)</h3>
              {data.trends.pollMs.length === 0 ? <p className="muted">No data yet.</p> : (
                <LineChart data={data.trends.pollMs} series={[{ key: 'avg', label: 'Poll time', color: '#35c5f4' }]} since={data.since} now={data.now} bucketMs={data.bucketMs} />
              )}
            </section>
          </div>

          <h3 className="sectionhead">Clients</h3>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Client</th><th>Status</th><th className="num">Torrents</th><th className="num">Uptime</th><th>Last success</th>
                  {STATE_SERIES.map((s) => <th key={s.key} className="num">{s.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {cur!.clients.map((c) => {
                  const up = data.trends.uptime.find((u) => u.clientId === c.id);
                  return (
                    <tr key={c.id}>
                      <td>{c.name}</td>
                      <td className={c.state === 'ok' ? 'ok' : c.state === 'error' ? 'error' : 'muted'}>{c.state}</td>
                      <td className="num">{c.torrentCount ?? '—'}</td>
                      <td className="num" title={`${up?.samples ?? 0} samples`}>{up?.uptimePct == null ? '—' : `${up.uptimePct}%`}</td>
                      <td>{c.lastSuccessAt ? `${duration((data.now - c.lastSuccessAt) / 1000)} ago` : 'never'}</td>
                      {STATE_SERIES.map((s) => <td key={s.key} className="num">{c.states[s.key as keyof typeof c.states]}</td>)}
                    </tr>
                  );
                })}
                {cur!.clients.length === 0 && <tr><td colSpan={11} className="empty">No clients configured.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
