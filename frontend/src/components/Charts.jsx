import { formatMoney } from "./ui.jsx";

// Lightweight SVG charts (no chart library). Each has a text alternative.
export function BarChart({ data, valueKey = "amount", labelKey = "period", format = formatMoney, height = 180 }) {
  const values = data.map((row) => Number(row[valueKey] || 0));
  const max = Math.max(1, ...values);
  const width = Math.max(320, data.length * 36);
  const barWidth = Math.max(8, Math.floor(width / Math.max(1, data.length)) - 10);
  const summary = data.map((row) => `${row[labelKey]}: ${format(row[valueKey])}`).join(", ");
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${width} ${height + 28}`} role="img" aria-label={`Bar chart. ${summary}`} preserveAspectRatio="none">
        {[0.25, 0.5, 0.75, 1].map((fraction) => (
          <line key={fraction} x1="0" x2={width} y1={height - height * fraction} y2={height - height * fraction} className="chart-grid" />
        ))}
        {data.map((row, index) => {
          const value = values[index];
          const barHeight = (value / max) * (height - 8);
          const x = index * (width / data.length) + 5;
          return (
            <g key={row[labelKey]}>
              <rect x={x} y={height - barHeight} width={barWidth} height={Math.max(barHeight, value ? 2 : 0)} rx="3" className="chart-bar">
                <title>{`${row[labelKey]}: ${format(value)}`}</title>
              </rect>
              {(data.length <= 16 || index % 2 === 0) && (
                <text x={x + barWidth / 2} y={height + 18} textAnchor="middle" className="chart-label">
                  {String(row[labelKey]).slice(-5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption className="muted small">Peak {format(max)}</figcaption>
    </figure>
  );
}

const STATUS_COLORS = {
  PENDING_APPROVAL: "#ca8a04",
  ON_HOLD: "#ea580c",
  NEEDS_CLARIFICATION: "#0284c7",
  APPROVED: "#0f766e",
  REJECTED: "#b91c1c",
  CANCELLED: "#6b7280",
};

export function StatusChart({ data }) {
  const total = data.reduce((sum, row) => sum + row.count, 0);
  if (!total) return <p className="muted">No orders yet.</p>;
  return (
    <div className="status-chart">
      <div className="status-bar" role="img" aria-label={data.map((row) => `${row.status}: ${row.count}`).join(", ")}>
        {data.filter((row) => row.count).map((row) => (
          <span key={row.status} style={{ width: `${(row.count / total) * 100}%`, background: STATUS_COLORS[row.status] }} title={`${row.status}: ${row.count}`} />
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
