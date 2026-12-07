import { useMemo, useState } from "react";
import { PaymentModal } from "../components/CreditModals.jsx";
import { EmptyState, ErrorState, Spinner, StatusBadge, formatDate, formatMoney, useLoad } from "../components/ui.jsx";

export function dueBadge(credit) {
  if (credit.isOverdue) return <StatusBadge status="OVERDUE" text={`Overdue ${formatMoney(credit.overdueAmount)}`} />;
  if (credit.outstandingAmount > 0.005) return <span className="small">Due {formatDate(credit.nextDueDate)}</span>;
  return <span className="muted small">Nothing due</span>;
}

export default function Customers({ api, refreshKey, onChanged, openCustomer }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/customers"), [refreshKey]);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [paying, setPaying] = useState(null);

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data || []).filter(
      (customer) =>
        (!term || (customer.name || "").toLowerCase().includes(term) || customer.whatsappPhone.includes(term)) &&
        (!filter ||
          (filter === "owing" && customer.credit.outstandingAmount > 0.005) ||
          (filter === "overdue" && customer.credit.isOverdue) ||
          (filter === "credit" && customer.credit.creditEnabled))
    );
  }, [data, search, filter]);

  return (
    <>
      <div className="toolbar">
        <input type="search" placeholder="Search name or WhatsApp number" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search customers" />
        <select value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Filter customers">
          <option value="">All customers</option>
          <option value="credit">Credit enabled</option>
          <option value="owing">With outstanding balance</option>
          <option value="overdue">Overdue</option>
        </select>
      </div>
      <section className="card">
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          rows.length === 0 ? <EmptyState title={data?.length ? "No customers match" : "No customers yet"}>Customers are added when they first message the WhatsApp number.</EmptyState> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Customer</th><th>Registration</th><th>Credit</th><th className="num">Limit</th><th className="num">Outstanding</th><th className="num">Available</th><th>Terms</th><th>Payment due</th><th /></tr></thead>
                <tbody>
                  {rows.map((customer) => (
                    <tr key={customer._id}>
                      <td>
                        <button className="link" onClick={() => openCustomer(customer._id)}>{customer.name || "Unnamed customer"}</button>
                        <div className="muted small">{customer.whatsappPhone}</div>
                      </td>
                      <td><StatusBadge status={customer.registrationStatus} /></td>
                      <td>
                        {customer.credit.creditEnabled ? <StatusBadge status="ACTIVE" text="Enabled" /> : <StatusBadge status="NEUTRAL" text="Not enabled" />}
                        {customer.credit.accountStatus !== "ACTIVE" && <div><StatusBadge status={customer.credit.accountStatus} /></div>}
                      </td>
                      <td className="num">{formatMoney(customer.credit.creditLimit)}</td>
                      <td className="num">{formatMoney(customer.credit.outstandingAmount)}</td>
                      <td className="num">{formatMoney(customer.credit.availableCredit)}</td>
                      <td className="nowrap">{customer.credit.paymentTermsDays} days</td>
                      <td>{dueBadge(customer.credit)}</td>
                      <td>
                        <div className="row-actions">
                          <button className="btn btn-sm" onClick={() => openCustomer(customer._id)}>Open</button>
                          <button className="btn btn-sm btn-primary" disabled={customer.credit.outstandingAmount <= 0} onClick={() => setPaying(customer)}>Record payment</button>
                        </div>
                      </td>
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
          outstanding={paying.credit.outstandingAmount}
          onClose={() => setPaying(null)}
          onDone={() => { setPaying(null); reload(); onChanged(); }}
        />
      )}
    </>
  );
}
