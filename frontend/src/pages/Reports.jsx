import { useState } from "react";
import { BarChart } from "../components/Charts.jsx";
import { EmptyState, ErrorState, Field, Icon, Spinner, formatMoney, useLoad } from "../components/ui.jsx";

const REPORTS = [
  { key: "sales-day", label: "Daily sales", path: "sales", params: { granularity: "day" }, dated: true, chart: true },
  { key: "sales-week", label: "Weekly sales", path: "sales", params: { granularity: "week" }, dated: true, chart: true },
  { key: "sales-month", label: "Monthly sales", path: "sales", params: { granularity: "month" }, dated: true, chart: true },
  { key: "product-sales", label: "Product-wise sales", path: "product-sales", dated: true },
  { key: "customer-sales", label: "Customer-wise sales", path: "customer-sales", dated: true },
  { key: "outstanding", label: "Money owed by customers", path: "outstanding" },
  { key: "payments", label: "Payment collections", path: "payments", dated: true },
  { key: "low-stock", label: "Low stock", path: "low-stock" },
];
const MONEY_COLUMNS = new Set(["amount", "creditSales", "creditLimit", "outstanding", "available", "overdue", "price"]);
const HEADINGS = {
  period: "Period", orders: "Orders", amount: "Amount", product: "Product", unit: "Unit", quantity: "Quantity",
  customer: "Customer", whatsapp: "WhatsApp", creditSales: "Credit sales", creditLimit: "Credit limit",
  outstanding: "Outstanding", available: "Available", overdue: "Overdue", nextDueDate: "Next due",
  date: "Date", method: "Method", reference: "Reference", status: "Status", recordedBy: "Recorded by",
  code: "Product Code", stock: "Stock Available", reorderLevel: "Low-stock Alert Level", price: "Price",
};

function toCsv(report) {
  const escape = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    // Prefix formula characters so spreadsheet apps treat them as text.
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [report.columns.map((column) => HEADINGS[column] || column).join(",")];
  for (const row of report.rows) lines.push(report.columns.map((column) => escape(row[column])).join(","));
  return "\uFEFF" + lines.join("\r\n");
}

export default function Reports({ api, refreshKey }) {
  const [selected, setSelected] = useState(REPORTS[0]);
  const today = new Date().toISOString().slice(0, 10);
  const [range, setRange] = useState({ from: "", to: "" });
  const query = new URLSearchParams({ ...(selected.params || {}), ...(selected.dated && range.from ? { from: range.from } : {}), ...(selected.dated && range.to ? { to: range.to } : {}) });
  const { data, loading, error, reload } = useLoad(() => api(`/api/admin/reports/${selected.path}?${query}`), [selected.key, range.from, range.to, refreshKey]);

  function exportCsv() {
    const blob = new Blob([toCsv(data)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `tradeflow-${selected.key}-${today}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <>
      <div className="toolbar filters">
        <Field label="Report">
          <select value={selected.key} onChange={(event) => setSelected(REPORTS.find((report) => report.key === event.target.value))}>
            {REPORTS.map((report) => <option key={report.key} value={report.key}>{report.label}</option>)}
          </select>
        </Field>
        {selected.dated && (
          <>
            <Field label="From"><input type="date" value={range.from} max={range.to || today} onChange={(event) => setRange({ ...range, from: event.target.value })} /></Field>
            <Field label="To"><input type="date" value={range.to} max={today} onChange={(event) => setRange({ ...range, to: event.target.value })} /></Field>
          </>
        )}
        <span className="spacer" />
        <button className="btn" disabled={!data?.rows?.length} onClick={exportCsv}><Icon name="download" /> Export CSV (Excel)</button>
      </div>
      <section className="card">
        <div className="card-head">
          <h2>{data?.title || selected.label}</h2>
          {data?.totals && (
            <span className="small">
              {Object.entries(data.totals).map(([key, value]) => `${HEADINGS[key] || key}: ${MONEY_COLUMNS.has(key) || key === "collected" ? formatMoney(value) : value}`).join(" · ")}
            </span>
          )}
        </div>
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          !data.rows.length ? <EmptyState title="No data for this report">Try a different date range.</EmptyState> : (
            <>
              {selected.chart && <div className="card-body"><BarChart data={data.rows} /></div>}
              <div className="table-wrap">
                <table>
                  <thead><tr>{data.columns.map((column) => <th key={column} className={MONEY_COLUMNS.has(column) || ["orders", "quantity", "stock", "reorderLevel"].includes(column) ? "num" : ""}>{HEADINGS[column] || column}</th>)}</tr></thead>
                  <tbody>
                    {data.rows.map((row, index) => (
                      <tr key={index}>
                        {data.columns.map((column) => (
                          <td key={column} className={MONEY_COLUMNS.has(column) || ["orders", "quantity", "stock", "reorderLevel"].includes(column) ? "num" : ""}>
                            {MONEY_COLUMNS.has(column) ? formatMoney(row[column]) : row[column] ?? "-"}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
      </section>
    </>
  );
}
