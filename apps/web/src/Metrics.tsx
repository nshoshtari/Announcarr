import { useState } from 'react';
import { type Breakdown, type Metrics, type MetricsRange } from './api';
import { ErrorNote, PageHead } from './components';
import { bytes, duration } from './format';
import { usePoll } from './hooks';
import { BarChart, Histogram, LineChart, type Series } from './Charts';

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

function BreakdownTable({ title, rows, keyLabel }: { title: string; rows: Breakdown[]; keyLabel: string }) {
  return (
    <>
      <h3 className="sectionhead">{title}</h3>
      <div className="tablewrap">
        <table>
          <thead>
            <tr><th>{keyLabel}</th><th className="num">Removed</th><th className="num">Stopped</th><th className="num">Failed</th><th className="num">Space freed</th><th className="num">Avg. seeded</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.key}</td><td className="num">{r.removed}</td><td className="num">{r.stopped}</td><td className="num">{r.failed}</td>
                <td className="num">{bytes(r.bytesFreed)}</td><td className="num">{duration(r.avgSeedSeconds)}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={6} className="empty">No cleanups in this range.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

const Row = ({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) => (
  <div className="kvrow" title={hint}><span className="muted">{label}</span><b>{value}</b></div>
);

export function MetricsPage() {
  const [range, setRange] = useState<MetricsRange>('7d');
  const [clientId, setClientId] = useState('');
  const { data, error } = usePoll<Metrics>(`/api/metrics?range=${range}${clientId ? `&client=${clientId}` : ''}`, 30000);
  const t = data?.cleanup.totals;
  const cur = data?.current;
  const waiting = cur ? cur.waitingBytes.awaiting + cur.waitingBytes.observed + cur.waitingBytes.ready : 0;

  return (
    <>
      <PageHead title="Metrics">
        <select value={clientId} onChange={(e) => setClientId(e.target.value)} aria-label="Client">
          <option value="">All clients</option>
          {(data?.clientOptions ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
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
            <div><b>{t!.removed}</b> Removed{(t!.manual > 0 || t!.hardLimit > 0 || t!.diskGuard > 0) && <span className="muted"> ({t!.manual} manual, {t!.hardLimit} hard limit, {t!.diskGuard} disk guard)</span>}</div>
            <div><b>{t!.stopped}</b> Stopped</div>
            <div><b>{t!.failed}</b> Failed</div>
            <div><b>{t!.dryRun}</b> Dry-run decisions</div>
            <div><b>{bytes(waiting)}</b> Waiting to be freed</div>
            <div><b>{duration(data.cleanup.timeToCleanup.medianSeconds)}</b> Median eligible → cleanup</div>
            <div><b>{bytes(data.cleanup.uploadedBytes)}</b> Uploaded by removed torrents</div>
            <div><b>{cur!.lastPollDurationMs === null ? '—' : `${cur!.lastPollDurationMs} ms`}</b> Last poll</div>
          </div>
          <p className="muted small">
            Space freed counts only “Remove and delete files”, using the size recorded at removal; entries from before this was recorded count as zero.
            Timing, over-seeding and upload figures likewise only cover cleanups recorded since they were added.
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

          <div className="cards">
            <section className="card">
              <h3>Time from eligible to cleanup</h3>
              <p className="muted small">How long torrents waited for a confirmed announce after meeting their requirement ({data.cleanup.timeToCleanup.samples} automatic cleanups; manual removals excluded).</p>
              <Histogram buckets={data.cleanup.timeToCleanup.buckets} color="#35c5f4" />
            </section>
            <section className="card">
              <h3>Over-seeding at cleanup</h3>
              <p className="muted small">
                How far past its requirement a torrent was (the higher of its ratio and time multiples). Many far above 1× suggests the rule's requirement can be lowered.
                Median ratio multiple {data.cleanup.overSeeding.medianRatioMultiple ?? '—'}×, time multiple {data.cleanup.overSeeding.medianTimeMultiple ?? '—'}×.
              </p>
              <Histogram buckets={data.cleanup.overSeeding.buckets} color="#e3b341" />
            </section>
            <section className="card">
              <h3>Final ratio of cleaned-up torrents</h3>
              <Histogram buckets={data.cleanup.finalRatio} color="#5b8def" />
            </section>
            <section className="card">
              <h3>Free disk space on clients</h3>
              {data.trends.freeBytes.length === 0 ? <p className="muted">Not reported yet. qBittorrent exposes it; it is sampled every 5 minutes.</p> : (
                <LineChart data={data.trends.freeBytes} series={[{ key: 'bytes', label: 'Free space (all clients)', color: '#4cc38a' }]} since={data.since} now={data.now} bucketMs={data.bucketMs} fmt={bytes} />
              )}
            </section>
            <section className="card">
              <h3>Disk space guard</h3>
              {cur!.guards.length === 0 ? (
                <p className="muted">No guard is tripped. A rule's guard trips when its client's free space drops below the rule's threshold.</p>
              ) : (
                cur!.guards.map((g) => (
                  <Row key={g.ruleId} label={`${g.clientName} / ${g.ruleName}`} value={`tripped ${new Date(g.trippedAt).toLocaleString()}, below ${bytes(g.thresholdBytes)}`} />
                ))
              )}
            </section>
            <section className="card">
              <h3>Space waiting to be freed</h3>
              <p className="muted small">Size of torrents whose rule deletes files, by where they are in the lifecycle.</p>
              <Row label="Awaiting announce" value={bytes(cur!.waitingBytes.awaiting)} />
              <Row label="Announce observed" value={bytes(cur!.waitingBytes.observed)} />
              <Row label="Ready" value={bytes(cur!.waitingBytes.ready)} />
              <Row label="Blocked (held up)" value={bytes(cur!.waitingBytes.blocked)} />
            </section>
            <section className="card">
              <h3>Why torrents are blocked</h3>
              <Histogram buckets={cur!.blocked} color="#f0626f" empty="Nothing is blocked right now." />
            </section>
            <section className="card">
              <h3>Cleanup failures</h3>
              <Row label="Waiting to retry now" value={cur!.pendingRetry} />
              <Row label="Succeeded after a retry" value={data.cleanup.failures.retriedThenSucceeded} />
              <Histogram buckets={data.cleanup.failures.byError} color="#f0626f" empty="No failures in this range." />
            </section>
            <section className="card">
              <h3>Announce detection and safety</h3>
              <p className="muted small">Counts in the selected range. Rejected resets and gaps are the cases where evidence was deliberately discarded.</p>
              <Row label="Scheduled announces observed" value={data.lifecycle.announcesObserved} />
              <Row label="Countdown resets not counted" value={data.lifecycle.resetsRejected} hint="Manual reannounce or client restart" />
              <Row label="Observation gaps (new baseline)" value={data.lifecycle.gapResets} hint="Missed polls or restarts" />
              <Row label="Blocked by an unhealthy tracker" value={data.lifecycle.trackerBlocks} />
              <Row label="Held torrents started" value={data.lifecycle.heldReleased} hint="Torrents added paused (hold tag) that Announcarr started" />
              <Row label="Cleanups vetoed on re-check" value={data.lifecycle.revalidationVetoes} hint="Torrent changed or no longer ready just before acting" />
            </section>
          </div>

          <BreakdownTable title="By tracker" rows={data.cleanup.byTracker} keyLabel="Tracker" />
          <BreakdownTable title="By client and rule" rows={data.cleanup.byRule} keyLabel="Client / rule" />

          <h3 className="sectionhead">Clients</h3>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Client</th><th>Status</th><th className="num">Free space</th><th className="num">Torrents</th><th className="num">Uptime</th><th>Last success</th>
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
                      <td className="num">{c.freeBytes === null ? '—' : bytes(c.freeBytes)}</td>
                      <td className="num">{c.torrentCount ?? '—'}</td>
                      <td className="num" title={`${up?.samples ?? 0} samples`}>{up?.uptimePct == null ? '—' : `${up.uptimePct}%`}</td>
                      <td>{c.lastSuccessAt ? `${duration((data.now - c.lastSuccessAt) / 1000)} ago` : 'never'}</td>
                      {STATE_SERIES.map((s) => <td key={s.key} className="num">{c.states[s.key as keyof typeof c.states]}</td>)}
                    </tr>
                  );
                })}
                {cur!.clients.length === 0 && <tr><td colSpan={12} className="empty">No clients configured.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
