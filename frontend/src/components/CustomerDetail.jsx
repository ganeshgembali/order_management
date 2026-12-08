import { useState } from "react";
import { AdjustmentModal, CreditProfileModal, PaymentModal, ReasonModal } from "./CreditModals.jsx";
import PortalAccess from "./PortalAccess.jsx";
import {
  EmptyState, ErrorState, Icon, Modal, Spinner, StatusBadge, Tabs, formatDate, formatDateTime, formatMoney, useLoad, useToast,
} from "./ui.jsx";

const TYPE_LABEL = {
  OPENING_BALANCE: "Opening balance", CREDIT_SALE: "Credit sale", PAYMENT: "Payment", ADJUSTMENT: "Adjustment", REVERSAL: "Reversal",
};

function Ledger({ entries, onReverse }) {
  if (!entries.length) return <EmptyState title="No ledger entries yet">Credit sales and payments appear here.</EmptyState>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>Date</th><th>Type</th><th>Order / reference</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th><th>By</th><th /></tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry._id}>
              <td className="nowrap">{formatDateTime(entry.paymentDate || entry.createdAt)}</td>
              <td>
                {TYPE_LABEL[entry.type]}
                {entry.exception && <> <StatusBadge status="WARNING" text="Over-limit exception" /></>}
                {entry.reversedAt && <> <StatusBadge status="CANCELLED" text="Reversed" /></>}
                {entry.paymentMethod && <div className="muted small">{entry.paymentMethod.replace("_", " ")}</div>}
              </td>
              <td>
                {entry.orderNumber || entry.reference || "-"}
                {(entry.notes || entry.exceptionReason) && <div className="muted small">{entry.exceptionReason || entry.notes}</div>}
              </td>
              <td className="num">{entry.balanceDelta > 0 ? formatMoney(entry.balanceDelta) : ""}</td>
              <td className="num">{entry.balanceDelta < 0 ? formatMoney(-entry.balanceDelta) : ""}</td>
              <td className="num">{entry.balanceAfter == null ? "-" : formatMoney(entry.balanceAfter)}</td>
              <td>{entry.recordedBy || "-"}</td>
              <td>
                {entry.type === "PAYMENT" && !entry.reversedAt && (
                  <button className="btn btn-sm" onClick={() => onReverse(entry)}>Reverse</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function CustomerDetail({ api, customerId, onClose, onChanged }) {
  const [tab, setTab] = useState("overview");
  const [dialog, setDialog] = useState(null);
  const notify = useToast();
  const ledger = useLoad(() => api(`/api/admin/customers/${customerId}/ledger`), [customerId]);
  const orders = useLoad(() => (tab === "orders" ? api(`/api/admin/customers/${customerId}/orders`) : Promise.resolve(null)), [customerId, tab]);
  const chat = useLoad(() => (tab === "chat" ? api(`/api/admin/customers/${customerId}/messages?limit=200`) : Promise.resolve(null)), [customerId, tab]);

  const done = () => {
    setDialog(null);
    ledger.reload();
    onChanged();
  };

  const [downloading, setDownloading] = useState("");
  async function downloadInvoice(order) {
    setDownloading(order._id);
    try {
      const blob = await api(`/api/admin/orders/${order._id}/invoice.pdf`, { raw: true });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `invoice-${order.orderNumber}.pdf`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      notify("error", error.message);
    } finally {
      setDownloading("");
    }
  }

  const customer = ledger.data?.customer;
  const summary = ledger.data?.summary;
  const withCredit = customer && { ...customer, credit: summary };

  return (
    <Modal
      title={customer ? customer.name || customer.whatsappPhone : "Customer"}
      subtitle={customer ? `${customer.whatsappPhone} · customer since ${formatDate(customer.createdAt)}` : undefined}
      onClose={onClose}
      variant="sheet"
    >
      {ledger.loading && !ledger.data && <Spinner />}
      {ledger.error && <ErrorState message={ledger.error} onRetry={ledger.reload} />}
      {customer && (
        <>
          <div className="toolbar">
            <span className="muted">{customer.whatsappPhone}</span>
            <StatusBadge status={customer.registrationStatus} />
            <StatusBadge status={customer.accountStatus || "ACTIVE"} />
            <span className="spacer" />
            <button className="btn btn-primary" disabled={summary.outstandingAmount <= 0} onClick={() => setDialog("payment")}><Icon name="plus" /> Record payment</button>
            <button className="btn" onClick={() => setDialog("profile")}>Credit profile</button>
            <button className="btn" onClick={() => setDialog("adjust")}>Adjust balance</button>
          </div>
          <Tabs
            label="Customer sections"
            value={tab}
            onChange={setTab}
            tabs={[["overview", "Credit overview"], ["ledger", "Account statement", ledger.data.entries.length], ["orders", "Orders"], ["chat", "Messages"], ["portal", "Customer Portal"]]}
          />
          <div className="tab-panel" key={tab}>

          {tab === "overview" && (
            <>
              <dl className="kv">
                <div><dt>Credit</dt><dd>{summary.creditEnabled ? "Enabled" : "Not enabled"}</dd></div>
                <div><dt>Credit limit</dt><dd>{formatMoney(summary.creditLimit)}</dd></div>
                <div><dt>Amount owed</dt><dd>{formatMoney(summary.outstandingAmount)}</dd></div>
                <div><dt>Available credit</dt><dd>{formatMoney(summary.availableCredit)}</dd></div>
                <div><dt>Payment terms</dt><dd>{summary.paymentTermsDays} days</dd></div>
                <div><dt>Next due date</dt><dd>{formatDate(summary.nextDueDate)}</dd></div>
                <div><dt>Overdue amount</dt><dd className={summary.isOverdue ? "danger-text" : ""}>{formatMoney(summary.overdueAmount)}</dd></div>
              </dl>
              <div>
                <div className="small muted">Credit used {summary.utilizationPercent}%</div>
                <div className={`meter ${summary.utilizationPercent >= 90 ? "hot" : ""}`}><div style={{ width: `${Math.min(100, summary.utilizationPercent)}%` }} /></div>
              </div>
              {!ledger.data.balanceMatchesLedger && (
                <div className="alert-box warn">The balance does not match the ledger total ({formatMoney(ledger.data.ledgerBalance)}). Review recent entries before recording more transactions.</div>
              )}
              {summary.unpaidOrders.length > 0 && (
                <div className="table-wrap card">
                  <table>
                    <thead><tr><th>Unpaid order</th><th className="num">Remaining</th><th>Due</th></tr></thead>
                    <tbody>
                      {summary.unpaidOrders.map((order) => (
                        <tr key={order.orderNumber}>
                          <td>{order.orderNumber}</td>
                          <td className="num">{formatMoney(order.remaining)}</td>
                          <td className={order.dueDate && new Date(order.dueDate) < new Date() ? "danger-text" : ""}>{formatDate(order.dueDate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {tab === "portal" && <PortalAccess api={api} customer={customer} />}

          {tab === "ledger" && <Ledger entries={ledger.data.entries} onReverse={(entry) => setDialog({ reverse: entry })} />}

          {tab === "orders" && (
            orders.loading ? <Spinner /> : orders.error ? <ErrorState message={orders.error} onRetry={orders.reload} /> :
            !orders.data?.length ? <EmptyState title="No orders yet" /> : (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Order</th><th>Date</th><th>Products</th><th className="num">Total</th><th>Status</th><th>Payment</th><th /></tr></thead>
                  <tbody>
                    {orders.data.map((order) => (
                      <tr key={order._id}>
                        <td>{order.orderNumber}</td>
                        <td className="nowrap">{formatDate(order.createdAt)}</td>
                        <td>{order.items.map((line) => `${line.productName} x ${line.quantity}`).join(", ")}</td>
                        <td className="num">{formatMoney(order.totalAmount)}</td>
                        <td><StatusBadge status={order.status} /></td>
                        <td><StatusBadge status={order.paymentStatus} /></td>
                        <td>{order.status === "APPROVED" && <button className="btn btn-sm" onClick={() => downloadInvoice(order)} disabled={downloading === order._id}><Icon name="download" /> {downloading === order._id ? "Preparing..." : "Invoice"}</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {tab === "chat" && (
            chat.loading ? <Spinner /> : chat.error ? <ErrorState message={chat.error} onRetry={chat.reload} /> :
            !chat.data?.length ? <EmptyState title="No messages yet" /> : (
              <div className="chat-body card" style={{ maxHeight: 420 }}>
                {chat.data.map((message) => (
                  <div key={message._id} className={`bubble ${message.direction === "OUTBOUND" ? "out" : ""}`}>
                    {message.text || message.caption || `[${message.type}]`}
                    <time>{formatDateTime(message.createdAt)}</time>
                  </div>
                ))}
              </div>
            )
          )}
          </div>
        </>
      )}

      {dialog === "payment" && (
        <PaymentModal api={api} customer={customer} outstanding={summary.outstandingAmount} onClose={() => setDialog(null)} onDone={done} />
      )}
      {dialog === "profile" && <CreditProfileModal api={api} customer={withCredit} onClose={() => setDialog(null)} onDone={done} />}
      {dialog === "adjust" && <AdjustmentModal api={api} customer={customer} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.reverse && (
        <ReasonModal
          title="Reverse payment"
          description={`Reverse the ${formatMoney(dialog.reverse.amount)} payment${dialog.reverse.reference ? ` (${dialog.reverse.reference})` : ""}? The customer's balance increases again.`}
          confirmLabel="Reverse payment"
          danger
          onClose={() => setDialog(null)}
          onSubmit={async (reason) => {
            await api(`/api/admin/ledger/${dialog.reverse._id}/reverse`, { method: "POST", body: { reason } });
            notify("success", "Payment reversed.");
            done();
          }}
        />
      )}
    </Modal>
  );
}
