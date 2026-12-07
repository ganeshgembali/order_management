import { useState } from "react";
import { PaymentModal } from "../components/CreditModals.jsx";
import { EmptyState, ErrorState, Spinner, StatusBadge, formatDate, formatDateTime, formatMoney, useLoad, useToast } from "../components/ui.jsx";
import { dueBadge } from "./Customers.jsx";

export default function Credit({ api, refreshKey, onChanged, openCustomer }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/credit/summary"), [refreshKey]);
  const [paying, setPaying] = useState(null);
  const reminders = useLoad(() => api("/api/admin/reminders"), [refreshKey]);
  const [sending, setSending] = useState(null);
  const notify = useToast();
  async function remind(row) {
    setSending(row._id);
    try {
      const result = await api(`/api/admin/customers/${row._id}/reminder`, { method: "POST", body: { recordedBy: "Dashboard Admin" } });
      notify("success", `Reminder sent to ${row.name || row.whatsappPhone} (${result.channel === "TEMPLATE" ? "template" : "WhatsApp message"}).`);
      reminders.reload();
    } catch (error) {
      notify("error", error.message);
    } finally {
      setSending(null);
    }
  }
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;

  const metric = (label, value, alert) => (
    <article className={`card metric ${alert ? "alert" : ""}`}><span>{label}</span><strong>{value}</strong></article>
  );
  const customerLink = (row) => (
    <>
      <button className="link" onClick={() => openCustomer(row._id)}>{row.name || "Unnamed customer"}</button>
      <div className="muted small">{row.whatsappPhone}</div>
    </>
  );

  return (
    <>
      <div className="metrics">
        {metric("Total receivables", formatMoney(data.totalReceivables))}
        {metric("Available credit", formatMoney(data.totalAvailableCredit))}
        {metric("Customers with balance", data.customersWithBalance.length)}
        {metric("Overdue accounts", data.overdueAccounts.length, data.overdueAccounts.length > 0)}
        {metric("Overdue amount", formatMoney(data.overdueAmount), data.overdueAmount > 0)}
        {metric("Credit utilization", `${data.creditUtilizationPercent}%`, data.creditUtilizationPercent >= 90)}
      </div>

      <section className="card">
        <div className="card-head"><h2>Customer balances</h2></div>
        {data.customersWithBalance.length === 0 ? <EmptyState title="No outstanding balances">Credit sales appear here once approved.</EmptyState> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Customer</th><th className="num">Outstanding</th><th className="num">Limit</th><th>Utilization</th><th>Terms</th><th>Next due</th><th /></tr></thead>
              <tbody>
                {data.customersWithBalance.map((row) => (
                  <tr key={row._id}>
                    <td>{customerLink(row)}</td>
                    <td className="num">{formatMoney(row.outstandingAmount)}</td>
                    <td className="num">{formatMoney(row.creditLimit)}</td>
                    <td style={{ minWidth: 120 }}>
                      <div className="small">{row.utilizationPercent}%</div>
                      <div className={`meter ${row.utilizationPercent >= 90 ? "hot" : ""}`}><div style={{ width: `${Math.min(100, row.utilizationPercent)}%` }} /></div>
                    </td>
                    <td>{row.paymentTermsDays} days</td>
                    <td>{dueBadge(row)}</td>
                    <td>
                      <div className="row-actions">
                        <button className="btn btn-sm" onClick={() => openCustomer(row._id)}>Ledger</button>
                        <button className="btn btn-sm btn-primary" onClick={() => setPaying({ _id: row._id, name: row.name, whatsappPhone: row.whatsappPhone, outstanding: row.outstandingAmount })}>Record payment</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid-2">
        <section className="card">
          <div className="card-head"><h2>Overdue accounts</h2></div>
          {data.overdueAccounts.length === 0 ? <EmptyState title="No overdue accounts" /> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Customer</th><th className="num">Overdue</th><th>Oldest due</th></tr></thead>
                <tbody>
                  {data.overdueAccounts.map((row) => (
                    <tr key={row._id}>
                      <td>{customerLink(row)}</td>
                      <td className="num danger-text">{formatMoney(row.overdueAmount)}</td>
                      <td>{formatDate(row.nextDueDate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-head"><h2>Recent payments</h2></div>
          {data.recentPayments.length === 0 ? <EmptyState title="No payments recorded yet" /> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Date</th><th>Customer</th><th>Method</th><th className="num">Amount</th></tr></thead>
                <tbody>
                  {data.recentPayments.map((payment) => (
                    <tr key={payment._id}>
                      <td className="nowrap">{formatDate(payment.paymentDate || payment.createdAt)}</td>
                      <td>{payment.customerId?.name || payment.customerId?.whatsappPhone || "-"}</td>
                      <td>
                        {payment.paymentMethod?.replace("_", " ")}
                        {payment.reference && <div className="muted small">{payment.reference}</div>}
                        {payment.reversedAt && <StatusBadge status="CANCELLED" text="Reversed" />}
                      </td>
                      <td className="num">{formatMoney(payment.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <h2>Payment reminders</h2>
          <span className="muted small">Messages are sent only when you click Send. Outside WhatsApp's 24-hour window an approved template is required.</span>
        </div>
        {reminders.loading && !reminders.data ? <Spinner /> : reminders.error ? <ErrorState message={reminders.error} onRetry={reminders.reload} /> :
          !reminders.data.length ? <EmptyState title="Nobody owes anything right now" /> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Customer</th><th>Reason</th><th className="num">Outstanding</th><th className="num">Overdue</th><th>Next due</th><th>WhatsApp window</th><th>Last reminder</th><th /></tr></thead>
                <tbody>
                  {reminders.data.map((row) => (
                    <tr key={row._id}>
                      <td>{customerLink(row)}</td>
                      <td><StatusBadge status={row.reason} /></td>
                      <td className="num">{formatMoney(row.outstandingAmount)}</td>
                      <td className="num">{formatMoney(row.overdueAmount)}</td>
                      <td>{formatDate(row.nextDueDate)}</td>
                      <td>{row.withinServiceWindow ? <StatusBadge status="ACTIVE" text="Open" /> : <StatusBadge status="NEUTRAL" text="Template needed" />}</td>
                      <td className="small">{row.lastReminderAt ? formatDateTime(row.lastReminderAt) : "-"}</td>
                      <td><button className="btn btn-sm btn-primary" disabled={sending === row._id} onClick={() => remind(row)}>{sending === row._id ? "Sending..." : "Send reminder"}</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </section>

      {paying && (
        <PaymentModal
          api={api}
          customer={paying}
          outstanding={paying.outstanding}
          onClose={() => setPaying(null)}
          onDone={() => { setPaying(null); reload(); onChanged(); }}
        />
      )}
    </>
  );
}
