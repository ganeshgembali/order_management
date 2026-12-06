import { useState } from "react";
import { Field, Modal, formatMoney, useToast } from "./ui.jsx";

const today = () => new Date().toISOString().slice(0, 10);

function useSubmit(action, onDone) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notify = useToast();
  async function submit(event) {
    event?.preventDefault();
    setBusy(true);
    setError("");
    try {
      const message = await action();
      notify("success", message);
      onDone();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, submit };
}

export function PaymentModal({ api, customer, outstanding, onClose, onDone }) {
  const [form, setForm] = useState({ amount: "", method: "UPI", reference: "", paymentDate: today(), notes: "" });
  // One key per opened dialog: a double click or retry cannot record the payment twice.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const set = (field) => (event) => setForm({ ...form, [field]: event.target.value });
  const { busy, error, submit } = useSubmit(async () => {
    const result = await api(`/api/admin/customers/${customer._id}/payments`, {
      method: "POST",
      body: { ...form, amount: Number(form.amount), idempotencyKey, recordedBy: "Dashboard Admin" },
    });
    return result.duplicate ? "This payment was already recorded." : `Payment of ${formatMoney(form.amount)} recorded.`;
  }, onDone);
  const amount = Number(form.amount);
  const after = outstanding - (Number.isFinite(amount) ? amount : 0);

  return (
    <Modal
      title={`Record payment - ${customer.name || customer.whatsappPhone}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" form="payment-form" disabled={busy || !(amount > 0)}>
            {busy ? "Recording..." : "Record payment"}
          </button>
        </>
      }
    >
      <form id="payment-form" onSubmit={submit} className="modal-body" style={{ padding: 0 }}>
        <p>Outstanding balance: <strong>{formatMoney(outstanding)}</strong></p>
        <div className="form-grid">
          <Field label="Amount (INR)">
            <input type="number" min="0.01" step="0.01" max={outstanding} value={form.amount} onChange={set("amount")} required autoFocus />
          </Field>
          <Field label="Method">
            <select value={form.method} onChange={set("method")}>
              <option value="CASH">Cash</option>
              <option value="UPI">UPI</option>
              <option value="BANK_TRANSFER">Bank transfer</option>
              <option value="CHEQUE">Cheque</option>
            </select>
          </Field>
          <Field label={form.method === "CASH" ? "Reference (optional)" : "Reference number"}>
            <input value={form.reference} onChange={set("reference")} required={form.method !== "CASH"} maxLength={100} />
          </Field>
          <Field label="Payment date">
            <input type="date" value={form.paymentDate} max={today()} onChange={set("paymentDate")} required />
          </Field>
        </div>
        <Field label="Notes (optional)">
          <textarea value={form.notes} onChange={set("notes")} maxLength={500} />
        </Field>
        {amount > 0 && (
          <p className={after < 0 ? "danger-text" : "muted"}>
            {after < 0 ? "This is more than the outstanding balance." : `Balance after payment: ${formatMoney(after)}`}
          </p>
        )}
        {error && <div className="alert-box error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

export function CreditProfileModal({ api, customer, onClose, onDone }) {
  const [form, setForm] = useState({
    creditEnabled: Boolean(customer.credit?.creditEnabled),
    creditLimit: customer.creditLimit ?? 0,
    paymentTermsDays: customer.paymentTermsDays ?? 15,
    accountStatus: customer.accountStatus || "ACTIVE",
  });
  const { busy, error, submit } = useSubmit(async () => {
    await api(`/api/admin/customers/${customer._id}/credit`, {
      method: "PUT",
      body: {
        creditEnabled: form.creditEnabled,
        creditLimit: Number(form.creditLimit),
        paymentTermsDays: Number(form.paymentTermsDays),
        accountStatus: form.accountStatus,
      },
    });
    return "Credit profile updated.";
  }, onDone);
  return (
    <Modal
      title={`Credit profile - ${customer.name || customer.whatsappPhone}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" form="credit-form" disabled={busy}>{busy ? "Saving..." : "Save"}</button>
        </>
      }
    >
      <form id="credit-form" onSubmit={submit} className="modal-body" style={{ padding: 0 }}>
        <label className="check">
          <input type="checkbox" checked={form.creditEnabled} onChange={(e) => setForm({ ...form, creditEnabled: e.target.checked })} />
          Allow sales on credit
        </label>
        <div className="form-grid">
          <Field label="Credit limit (INR)">
            <input type="number" min="0" step="0.01" value={form.creditLimit} onChange={(e) => setForm({ ...form, creditLimit: e.target.value })} required />
          </Field>
          <Field label="Payment terms (days)">
            <input type="number" min="0" max="365" step="1" value={form.paymentTermsDays} onChange={(e) => setForm({ ...form, paymentTermsDays: e.target.value })} required />
          </Field>
          <Field label="Account status">
            <select value={form.accountStatus} onChange={(e) => setForm({ ...form, accountStatus: e.target.value })}>
              <option value="ACTIVE">Active</option>
              <option value="SUSPENDED">Suspended</option>
              <option value="BLOCKED">Blocked</option>
            </select>
          </Field>
        </div>
        <p className="muted small">The outstanding balance changes only through orders, payments and adjustments, so it stays auditable.</p>
        {error && <div className="alert-box error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

export function AdjustmentModal({ api, customer, onClose, onDone }) {
  const [form, setForm] = useState({ direction: "DECREASE", amount: "", reason: "" });
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const { busy, error, submit } = useSubmit(async () => {
    await api(`/api/admin/customers/${customer._id}/adjustments`, {
      method: "POST",
      body: { ...form, amount: Number(form.amount), idempotencyKey, recordedBy: "Dashboard Admin" },
    });
    return "Adjustment recorded.";
  }, onDone);
  return (
    <Modal
      title={`Adjust balance - ${customer.name || customer.whatsappPhone}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" form="adjust-form" disabled={busy}>{busy ? "Saving..." : "Record adjustment"}</button>
        </>
      }
    >
      <form id="adjust-form" onSubmit={submit} className="modal-body" style={{ padding: 0 }}>
        <div className="form-grid">
          <Field label="Type">
            <select value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value })}>
              <option value="DECREASE">Reduce balance (credit note, discount)</option>
              <option value="INCREASE">Increase balance (correction)</option>
            </select>
          </Field>
          <Field label="Amount (INR)">
            <input type="number" min="0.01" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
          </Field>
        </div>
        <Field label="Reason (required)">
          <textarea value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} required maxLength={500} />
        </Field>
        {error && <div className="alert-box error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

export function ReasonModal({ title, description, confirmLabel, danger, onClose, onSubmit }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await onSubmit(reason.trim());
    } catch (requestError) {
      setError(requestError.message);
      setBusy(false);
    }
  }
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className={`btn ${danger ? "btn-danger" : "btn-primary"}`} form="reason-form" disabled={busy || !reason.trim()}>
            {busy ? "Working..." : confirmLabel}
          </button>
        </>
      }
    >
      <form id="reason-form" onSubmit={submit} className="modal-body" style={{ padding: 0 }}>
        {description && <p>{description}</p>}
        <Field label="Reason (required)">
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} required maxLength={500} autoFocus />
        </Field>
        {error && <div className="alert-box error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}
