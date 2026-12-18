import { useState } from 'react';

export interface Series { key: string; label: string; color: string }
type Point = { t: number } & Record<string, number>;

const W = 640;
const H = 180;
const PAD = { l: 44, r: 8, t: 8, b: 22 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

function Frame({ max, fmt, t0, t1, bucketMs, children }: { max: number; fmt: (n: number) => string; t0: number; t1: number; bucketMs: number; children: React.ReactNode }) {
  const iy = (v: number) => PAD.t + (1 - v / max) * (H - PAD.t - PAD.b);
  const day = bucketMs >= 86_400_000;
  const label = (t: number) => (day ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={PAD.l} x2={W - PAD.r} y1={iy(max * f)} y2={iy(max * f)} className="chart-grid" />
          <text x={PAD.l - 6} y={iy(max * f) + 4} textAnchor="end" className="chart-axis">{fmt(max * f)}</text>
        </g>
      ))}
      <text x={PAD.l} y={H - 6} className="chart-axis">{label(t0)}</text>
      <text x={W - PAD.r} y={H - 6} textAnchor="end" className="chart-axis">{label(t1)}</text>
      {children}
    </svg>
  );
}

function Legend({ series }: { series: Series[] }) {
  return (
    <div className="legend">
      {series.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>)}
    </div>
  );
}

/** Stacked bars, one per time bucket. */
export function BarChart({ data, series, since, now, bucketMs, fmt = (n) => String(Math.round(n)) }: { data: Point[]; series: Series[]; since: number; now: number; bucketMs: number; fmt?: (n: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = niceMax(Math.max(0, ...data.map((d) => series.reduce((n, s) => n + (d[s.key] ?? 0), 0))));
  const t0 = Math.floor(since / bucketMs) * bucketMs;
  const n = Math.max(1, Math.round((now - t0) / bucketMs) + 1);
  const bw = (W - PAD.l - PAD.r) / n;
  const iy = (v: number) => PAD.t + (1 - v / max) * (H - PAD.t - PAD.b);
  const hovered = hover !== null ? data.find((d) => Math.round((d.t - t0) / bucketMs) === hover) : undefined;
  return (
    <div className="chartbox">
      <Frame max={max} fmt={fmt} t0={t0} t1={now} bucketMs={bucketMs}>
        {data.map((d) => {
          const i = Math.round((d.t - t0) / bucketMs);
          let acc = 0;
          return (
            <g key={d.t} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={PAD.l + i * bw} y={PAD.t} width={bw} height={H - PAD.t - PAD.b} fill="transparent" />
              {series.map((s) => {
                const v = d[s.key] ?? 0;
                const y0 = iy(acc);
                acc += v;
                return v > 0 ? <rect key={s.key} x={PAD.l + i * bw + 1} y={iy(acc)} width={Math.max(1, bw - 2)} height={y0 - iy(acc)} fill={s.color} /> : null;
              })}
            </g>
          );
        })}
      </Frame>
      <div className="charttip muted small">
        {hovered ? `${new Date(hovered.t).toLocaleString()} — ${series.map((s) => `${s.label}: ${fmt(hovered[s.key] ?? 0)}`).join(', ')}` : '\u00a0'}
      </div>
      <Legend series={series} />
    </div>
  );
}

/** One or more lines over time. */
export function LineChart({ data, series, since, now, bucketMs, fmt = (n) => String(Math.round(n)) }: { data: Point[]; series: Series[]; since: number; now: number; bucketMs: number; fmt?: (n: number) => string }) {
  const max = niceMax(Math.max(0, ...data.flatMap((d) => series.map((s) => d[s.key] ?? 0))));
  const span = Math.max(1, now - since);
  const ix = (t: number) => PAD.l + ((t - since) / span) * (W - PAD.l - PAD.r);
  const iy = (v: number) => PAD.t + (1 - v / max) * (H - PAD.t - PAD.b);
  return (
    <div className="chartbox">
      <Frame max={max} fmt={fmt} t0={since} t1={now} bucketMs={bucketMs}>
        {series.map((s) => (
          <polyline key={s.key} fill="none" stroke={s.color} strokeWidth="2" points={data.map((d) => `${ix(d.t + bucketMs / 2).toFixed(1)},${iy(d[s.key] ?? 0).toFixed(1)}`).join(' ')} />
        ))}
        {data.length === 1 && series.map((s) => <circle key={s.key} cx={ix(data[0]!.t + bucketMs / 2)} cy={iy(data[0]![s.key] ?? 0)} r="3" fill={s.color} />)}
      </Frame>
      <Legend series={series} />
    </div>
  );
}

/** Horizontal bars for a handful of categories or value ranges. */
export function Histogram({ buckets, color = '#5b8def', empty = 'No data in this range.' }: { buckets: Array<{ label: string; count: number }>; color?: string; empty?: string }) {
  const max = Math.max(0, ...buckets.map((b) => b.count));
  if (max === 0) return <p className="muted">{empty}</p>;
  return (
    <div className="hist">
      {buckets.map((b) => (
        <div key={b.label} className="histrow">
          <span className="histlabel" title={b.label}>{b.label}</span>
          <span className="histbar"><i style={{ width: `${(b.count / max) * 100}%`, background: color }} /></span>
          <span className="histcount">{b.count}</span>
        </div>
      ))}
    </div>
  );
}
