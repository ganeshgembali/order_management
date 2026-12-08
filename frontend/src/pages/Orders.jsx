import { useMemo, useState } from "react";
import { ReasonModal } from "../components/CreditModals.jsx";
import {
  EmptyState, ErrorState, Field, Icon, Modal, Spinner, StatusBadge, formatDate, statusLabel, formatDateTime, formatMoney, useLoad, useToast,
} from "../components/ui.jsx";

const STATUSES = ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION", "APPROVED", "REJECTED", "CANCELLED"];
const PAYMENT_MODES = [["CREDIT", "Credit (pay later)"], ["CASH", "Cash"], ["UPI", "UPI"], ["BANK_TRANSFER", "Bank transfer"], ["CHEQUE", "Cheque"]];
const CREDIT_CHECK = {
  NOT_CHECKED: "Not checked",
  AVAILABLE: "Within credit limit",
  INSUFFICIENT: "Over credit limit",
  NOT_ENABLED: "Credit not enabled",
  ACCOUNT_RESTRICTED: "Account restricted",
  FAILED: "Could not check",
};
const STOCK_CHECK = { NOT_CHECKED: "Not checked", AVAILABLE: "In stock", INSUFFICIENT: "Not enough stock", FAILED: "Could not check" };
const PAYMENT_MODE_LABEL = Object.fromEntries(PAYMENT_MODES.map(([value, text]) => [value, text]));
const SOURCE_LABEL = { WHATSAPP: "WhatsApp", CLIENT_PORTAL: "Customer Portal", ADMIN: "Entered by staff" };
export const sourceLabel = (source) => SOURCE_LABEL[source || "WHATSAPP"] || source;
function SourceTag({ source }) {
  const portal = source === "CLIENT_PORTAL";
  return <span className={`source-tag ${portal ? "portal" : ""}`}><Icon name={portal ? "products" : "conversations"} /> {sourceLabel(source)}</span>;
}

function CustomerRequest({ api, order, onDone }) {
  const request = order.customerRequest;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const notify = useToast();
  if (!request || !request.kind) return null;
  const open = request.status === "OPEN";
  async function resolve(action) {
    setBusy(action);
    try {
      await api(`/api/admin/orders/${order._id}/customer-request/resolve`, { method: "POST", body: { action, note: note.trim() || undefined } });
      notify("success", action === "CANCEL_ORDER" ? `${order.orderNumber} cancelled.` : "Request marked as handled.");
      onDone();
    } catch (error) {
      notify("error", error.message);
      setBusy("");
    }
  }
  return (
    <div className={`alert-box ${open ? "warn" : "ok"}`} style={{ display: "grid", gap: 8 }}>
      <strong>
        {request.kind === "CANCEL" ? "The customer asked to cancel this order" : "The customer asked for a change"}
        {" "}· {formatDateTime(request.requestedAt)}
      </strong>
      {request.message && <span>"{request.message}"</span>}
      {!open && <span className="small">{request.status === "DECLINED" ? "Declined" : "Handled"} by {request.resolvedBy} on {formatDateTime(request.resolvedAt)}{request.resolutionNote ? `: ${request.resolutionNote}` : ""}</span>}
      {open && (
        <>
          <Field label="Note (kept internal)"><input value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} /></Field>
          <div className="row-actions">
            {canReject(order) && <button className="btn btn-danger btn-sm" disabled={Boolean(busy)} onClick={() => resolve("CANCEL_ORDER")}>{busy === "CANCEL_ORDER" ? "Cancelling..." : "Cancel this order"}</button>}
            <button className="btn btn-sm" disabled={Boolean(busy)} onClick={() => resolve("MARK_HANDLED")}>Mark as handled</button>
            <button className="btn btn-sm btn-ghost" disabled={Boolean(busy)} onClick={() => resolve("DECLINE")}>Decline</button>
          </div>
          <span className="small">For a change, update the order with the customer (for example reject it with a reason so they can order again), then mark the request as handled.</span>
        </>
      )}
    </div>
  );
}
const canApprove = (order) => ["PENDING_APPROVAL", "ON_HOLD"].includes(order.status);
const canReject = (order) => ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"].includes(order.status);

function ApproveModal({ api, order, onClose, onDone }) {
  const [paymentMode, setPaymentMode] = useState("CREDIT");
  const [exception, setException] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notify = useToast();
  const credit = order.creditValidation || {};
  const overLimit = paymentMode === "CREDIT" && credit.status === "INSUFFICIENT";
  const blocked = paymentMode === "CREDIT" && ["NOT_ENABLED", "ACCOUNT_RESTRICTED"].includes(credit.status);

  async function approve() {
    setBusy(true);
    setError("");
    try {
      const result = await api(`/api/admin/orders/${order._id}/approve`, {
        method: "POST",
        body: {
          paymentMode,
          ...(overLimit && exception ? { creditException: { reason: reason.trim() } } : {}),
        },
      });
      notify("success", `${order.orderNumber} approved.${result.notificationFailed ? ` The WhatsApp notification could not be sent.${order.source === "CLIENT_PORTAL" ? " The customer can see the approval in the Customer Portal." : ""}` : ""}`);
      onDone();
    } catch (requestError) {
      setError(requestError.message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Approve ${order.orderNumber}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" onClick={approve} disabled={busy || (overLimit && !exception) || (overLimit && exception && !reason.trim())}>
            {busy ? "Approving..." : "Approve order"}
          </button>
        </>
      }
    >
      <p>Total <strong>{formatMoney(order.totalAmount)}</strong>. Stock is deducted once on approval.</p>
      <Field label="How is this sale paid?">
        <select value={paymentMode} onChange={(event) => setPaymentMode(event.target.value)}>
          {PAYMENT_MODES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </Field>
      {paymentMode === "CREDIT" && (
        <p className="muted">
          Credit sale: the amount is added to the customer's outstanding balance
          (available credit {formatMoney(credit.availableCredit)}).
        </p>
      )}
      {paymentMode !== "CREDIT" && <p className="muted">Recorded as paid in full; the customer's credit balance is not changed.</p>}
      {overLimit && (
        <div className="alert-box warn">
          This order exceeds the customer's available credit. Choose another payment mode, or authorize an exception below.
          <label className="check" style={{ marginTop: 8 }}>
            <input type="checkbox" checked={exception} onChange={(event) => setException(event.target.checked)} />
            Authorize an over-limit credit sale
          </label>
          {exception && (
            <Field label="Reason (saved in Activity History)">
              <textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
            </Field>
          )}
        </div>
      )}
      {blocked && (
        <div className="alert-box warn">
          {credit.status === "NOT_ENABLED"
            ? "Credit is not enabled for this customer. Enable it in the customer's credit profile, or choose a cash/UPI/bank/cheque sale."
            : "This customer's account is restricted. Change the account status first, or choose a non-credit sale."}
        </div>
      )}
      {error && <div className="alert-box error" role="alert">{error}</div>}
    </Modal>
  );
}

function OrderDetail({ api, order, onClose, onApprove, onReject, onChanged }) {
  const notify = useToast();
  const [downloading, setDownloading] = useState(false);
  async function downloadInvoice() {
    setDownloading(true);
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
      setDownloading(false);
    }
  }
  const credit = order.creditValidation || {};
  const approval = order.approval || {};
  return (
    <Modal
      title={`Order ${order.orderNumber}`}
      subtitle={`${order.customerId?.name || "Customer"} · placed ${formatDateTime(order.createdAt)}`}
      onClose={onClose}
      variant="sheet"
      footer={
        <>
          {order.status === "APPROVED" && (
            <button className="btn" onClick={downloadInvoice} disabled={downloading}><Icon name="download" /> {downloading ? "Preparing..." : "Download invoice"}</button>
          )}
          {canReject(order) && <button className="btn btn-danger" onClick={onReject}>Reject</button>}
          {canApprove(order) && <button className="btn btn-primary" onClick={onApprove}>Approve</button>}
          <button className="btn" onClick={onClose}>Close</button>
        </>
      }
    >
      <dl className="kv">
        <div><dt>Customer</dt><dd>{order.customerId?.name || "-"}<div className="muted small">{order.customerId?.whatsappPhone}</div></dd></div>
        <div><dt>Placed</dt><dd>{formatDateTime(order.createdAt)}</dd></div>
        <div><dt>Status</dt><dd><StatusBadge status={order.status} /></dd></div>
        <div><dt>Payment</dt><dd><StatusBadge status={order.paymentStatus} /> <span className="muted small">{PAYMENT_MODE_LABEL[order.paymentMode] || ""}</span></dd></div>
        <div><dt>Ordered through</dt><dd><SourceTag source={order.source} /></dd></div>
      </dl>
      <CustomerRequest api={api} order={order} onDone={onChanged} />
      {order.customerNote && <div className="match-reason"><strong>Customer's note:</strong> {order.customerNote}</div>}
      <div className="table-wrap card">
        <table>
          <thead><tr><th>Product</th><th className="num">Quantity</th><th className="num">Unit price</th><th className="num">Subtotal</th></tr></thead>
          <tbody>
            {order.items.map((line) => (
              <tr key={String(line.productId)}>
                <td>
                  {line.productName}
                  {line.requestedName && line.requestedName.trim().toLowerCase() !== String(line.productName).trim().toLowerCase() && (
                    <div className="muted small">Customer asked for: "{line.requestedName}"</div>
                  )}
                </td>
                <td className="num">{line.quantity} {line.unit}</td>
                <td className="num">{formatMoney(line.unitPrice)}</td>
                <td className="num">{formatMoney(line.subtotal)}</td>
              </tr>
            ))}
            <tr><td colSpan="3" className="num"><strong>Total</strong></td><td className="num"><strong>{formatMoney(order.totalAmount)}</strong></td></tr>
          </tbody>
        </table>
      </div>
      <h3>Credit and payment</h3>
      <dl className="kv">
        <div><dt>Credit check</dt><dd>{CREDIT_CHECK[credit.status || "NOT_CHECKED"] || statusLabel(credit.status)}</dd></div>
        <div><dt>Credit available at order time</dt><dd>{formatMoney(credit.availableCredit)}</dd></div>
        <div><dt>Amount paid</dt><dd>{formatMoney(order.amountPaid)}</dd></div>
        <div><dt>Balance due</dt><dd>{formatMoney(order.status === "APPROVED" && order.paymentMode === "CREDIT" ? order.totalAmount - (order.amountPaid || 0) : 0)}</dd></div>
        <div><dt>Payment due date</dt><dd>{formatDate(order.dueDate)}</dd></div>
        <div><dt>Stock check</dt><dd>{STOCK_CHECK[order.stockValidation?.status] || "-"}</dd></div>
      </dl>
      {approval.heldReason && <div className="alert-box warn">On hold: {approval.heldReason}</div>}
      {approval.rejectionReason && <div className="alert-box error">Rejected: {approval.rejectionReason}</div>}
      {approval.approvedBy && <div className="alert-box ok">Approved by {approval.approvedBy} on {formatDateTime(approval.approvedAt)}</div>}
      {order.creditApproval?.exception && (
        <div className="alert-box warn">
          Over-limit exception authorized by {order.creditApproval.authorizedBy} on {formatDateTime(order.creditApproval.authorizedAt)}:
          {" "}{order.creditApproval.reason}
          <div className="small">Outstanding after sale: {formatMoney(order.creditApproval.outstandingAfter)} against a limit of {formatMoney(order.creditApproval.creditLimit)}.</div>
        </div>
      )}
    </Modal>
  );
}

export default function Orders({ api, refreshKey, onChanged, openCustomer }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/orders"), [refreshKey]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [payment, setPayment] = useState("");
  const [source, setSource] = useState("");
  const [selected, setSelected] = useState(null);
  const [dialog, setDialog] = useState(null);
  const notify = useToast();

  const orders = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data || []).filter(
      (order) =>
        (!status || order.status === status) &&
        (!payment || order.paymentStatus === payment) &&
        (!source || (order.source || "WHATSAPP") === source) &&
        (!term ||
          order.orderNumber.toLowerCase().includes(term) ||
          (order.customerId?.name || "").toLowerCase().includes(term) ||
          (order.customerId?.whatsappPhone || "").includes(term) ||
          order.items.some((line) => line.productName.toLowerCase().includes(term)))
    );
  }, [data, search, status, payment, source]);

  const done = () => {
    setDialog(null);
    setSelected(null);
    reload();
    onChanged();
  };

  return (
    <>
      <section className="card">
        <div className="card-head">
          <div className="segmented" role="group" aria-label="Filter by status">
            {[["", "All"], ...STATUSES.map((value) => [value, statusLabel(value)])].map(([value, text]) => (
              <button key={value || "all"} className={status === value ? "active" : ""} aria-pressed={status === value} onClick={() => setStatus(value)}>
                {text}
                <span className="tab-count">{value ? (data || []).filter((order) => order.status === value).length : (data || []).length}</span>
              </button>
            ))}
          </div>
          <div className="toolbar">
            <div className="search">
              <Icon name="search" />
              <input type="search" placeholder="Search order, customer, phone or product" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search orders" />
            </div>
            <select value={payment} onChange={(event) => setPayment(event.target.value)} aria-label="Filter by payment">
              <option value="">All payments</option>
              <option value="UNPAID">Unpaid</option>
              <option value="PARTIAL">Partially paid</option>
              <option value="PAID">Paid</option>
            </select>
            <select value={source} onChange={(event) => setSource(event.target.value)} aria-label="Filter by channel">
              <option value="">All channels</option>
              <option value="WHATSAPP">WhatsApp</option>
              <option value="CLIENT_PORTAL">Customer Portal</option>
            </select>
          </div>
        </div>
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          orders.length === 0 ? <EmptyState title={data?.length ? "No orders match the filters" : "No orders yet"}>{data?.length ? "Try clearing the search or filters." : "Orders placed on WhatsApp appear here."}</EmptyState> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Order</th><th>Customer</th><th>Products</th><th className="num">Total</th><th>Status</th><th>Payment</th><th>Credit</th><th>Date</th><th /></tr></thead>
                <tbody>
                  {orders.map((order) => (
                    <tr key={order._id}>
                      <td>
                        <button className="link nowrap" onClick={() => setSelected(order)}>{order.orderNumber}</button>
                        <div><SourceTag source={order.source} /></div>
                        {order.customerRequest?.status === "OPEN" && <StatusBadge status="NEEDS_REVIEW" text={order.customerRequest.kind === "CANCEL" ? "Asks to cancel" : "Asks for a change"} />}
                      </td>
                      <td>
                        {order.customerId ? <button className="link" onClick={() => openCustomer(order.customerId._id)}>{order.customerId.name || order.customerId.whatsappPhone}</button> : "-"}
                        <div className="muted small">{order.customerId?.whatsappPhone}</div>
                      </td>
                      <td>
                        {order.items.slice(0, 2).map((line) => <div key={String(line.productId)}>{line.productName} x {line.quantity}</div>)}
                        {order.items.length > 2 && <div className="muted small">+{order.items.length - 2} more</div>}
                      </td>
                      <td className="num">{formatMoney(order.totalAmount)}</td>
                      <td><StatusBadge status={order.status} />{order.approval?.heldReason && <div className="muted small">{order.approval.heldReason}</div>}</td>
                      <td><StatusBadge status={order.paymentStatus} /><div className="muted small">{PAYMENT_MODE_LABEL[order.paymentMode] || ""}</div></td>
                      <td className="small">
                        {CREDIT_CHECK[order.creditValidation?.status || "NOT_CHECKED"] || statusLabel(order.creditValidation?.status)}
                        {order.creditApproval?.exception && <div className="danger-text">Over-limit approved</div>}
                        {order.dueDate && order.paymentStatus !== "PAID" && <div className="muted">due {formatDate(order.dueDate)}</div>}
                      </td>
                      <td className="nowrap">{formatDateTime(order.createdAt)}</td>
                      <td>
                        <div className="row-actions">
                          {canApprove(order) && <button className="btn btn-sm btn-primary" onClick={() => setDialog({ type: "approve", order })}>Approve</button>}
                          {canReject(order) && <button className="btn btn-sm" onClick={() => setDialog({ type: "reject", order })}>Reject</button>}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </section>

      {selected && !dialog && (
        <OrderDetail
          api={api}
          order={selected}
          onClose={() => setSelected(null)}
          onApprove={() => setDialog({ type: "approve", order: selected })}
          onReject={() => setDialog({ type: "reject", order: selected })}
          onChanged={done}
        />
      )}
      {dialog?.type === "approve" && <ApproveModal api={api} order={dialog.order} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.type === "reject" && (
        <ReasonModal
          title={`Reject ${dialog.order.orderNumber}`}
          description={dialog.order.source === "CLIENT_PORTAL"
            ? "The customer sees this reason in the Customer Portal (and on WhatsApp when it can be sent). Stock and credit are not changed."
            : "The customer is notified on WhatsApp with this reason. Stock and credit are not changed."}
          confirmLabel="Reject order"
          danger
          onClose={() => setDialog(null)}
          onSubmit={async (reason) => {
            await api(`/api/admin/orders/${dialog.order._id}/reject`, { method: "POST", body: { rejectionReason: reason } });
            notify("success", `${dialog.order.orderNumber} rejected.`);
            done();
          }}
        />
      )}
    </>
  );
}
