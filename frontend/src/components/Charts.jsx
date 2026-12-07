import { formatCompactMoney, formatMoney } from "./ui.jsx";

// Lightweight SVG charts (no chart library). Each has a text alternative.
// Bars grow in on mount (disabled under prefers-reduced-motion).
export function BarChart({ data, valueKey = "amount", labelKey = "period", format = formatMoney, height = 180 }) {
  const values = data.map((row) => Number(row[valueKey] || 0));
  const max = Math.max(1, ...values);
  const width = Math.max(320, data.length * 40);
  const slot = width / Math.max(1, data.length);
  const barWidth = Math.max(8, Math.min(28, slot - 12));
  const today = new Date().toISOString().slice(0, 10);
  const summary = data.map((row) => `${row[labelKey]}: ${format(row[valueKey])}`).join(", ");
  const step = Math.max(1, Math.ceil(data.length / 7));
  // Bars are drawn in a stretched SVG; text labels are HTML so they never distort.
  return (
    <figure className="chart">
      <div className="chart-plot" style={{ height }}>
        <span className="chart-y" style={{ top: 0 }}>{formatCompactMoney(max)}</span>
        <span className="chart-y" style={{ top: "50%" }}>{formatCompactMoney(max / 2)}</span>
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Bar chart. ${summary}`} preserveAspectRatio="none">
          {[0, 0.5, 1].map((fraction) => (
            <line key={fraction} x1="0" x2={width} y1={height * fraction + 0.5} y2={height * fraction + 0.5} className="chart-grid" vectorEffect="non-scaling-stroke" />
          ))}
          {data.map((row, index) => {
            const value = values[index];
            const barHeight = Math.max((value / max) * (height - 4), value ? 2 : 0);
            return (
              <rect
                key={row[labelKey]}
                x={index * slot + (slot - barWidth) / 2}
                y={height - barHeight}
                width={barWidth}
                height={barHeight}
                rx="3"
                className={`chart-bar ${row[labelKey] === today ? "is-today" : ""}`}
                style={{ "--i": `${index * 25}ms` }}
              >
                <title>{`${row[labelKey]}: ${format(value)}`}</title>
              </rect>
            );
          })}
        </svg>
      </div>
      <div className="chart-x" style={{ gridTemplateColumns: `repeat(${data.length}, 1fr)` }} aria-hidden="true">
        {data.map((row, index) => <span key={row[labelKey]}>{index % step === 0 ? String(row[labelKey]).slice(-5) : ""}</span>)}
      </div>
    </figure>
  );
}

export const STATUS_COLORS = {
  PENDING_APPROVAL: "#d4900c",
  ON_HOLD: "#d2601a",
  NEEDS_CLARIFICATION: "#2f7fd1",
  APPROVED: "#0e7c74",
  REJECTED: "#c0362c",
  CANCELLED: "#8794a6",
};

export function StatusChart({ data }) {
  const total = data.reduce((sum, row) => sum + row.count, 0);
  if (!total) return <p className="muted">No orders yet.</p>;
  return (
    <div className="status-chart">
      <div className="status-bar" role="img" aria-label={data.map((row) => `${row.status}: ${row.count}`).join(", ")}>
        {data.filter((row) => row.count).map((row, index) => (
          <span
            key={row.status}
            style={{ width: `${(row.count / total) * 100}%`, background: STATUS_COLORS[row.status], animationDelay: `${index * 60}ms` }}
            title={`${row.status}: ${row.count}`}
          />
        ))}
      </div>
      <ul className="legend">
        {data.map((row) => (
          <li key={row.status}>
            <i style={{ background: STATUS_COLORS[row.status] }} />
            {row.status.replace(/_/g, " ").toLowerCase()} <strong>{row.count}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}
