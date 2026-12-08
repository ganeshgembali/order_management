import { useEffect, useState } from "react";
import { MediaDetails } from "../components/MediaViewer.jsx";
import { API_BASE } from "../api.js";
import { EmptyState, ErrorState, Field, Icon, Spinner, StatusBadge, Tabs, attachmentStatusLabel, formatDateTime, useLoad, useToast } from "../components/ui.jsx";

function BusinessSettings({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/settings"), []);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const notify = useToast();
  useEffect(() => { if (data) setForm(data); }, [data]);
  if (loading && !form) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!form) return null;
  const set = (field) => (event) => setForm({ ...form, [field]: event.target.type === "checkbox" ? event.target.checked : event.target.value });

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    try {
      const { _id, key, createdAt, updatedAt, __v, ...body } = form;
      body.reminderDaysBeforeDue = Number(body.reminderDaysBeforeDue);
      setForm(await api("/api/admin/settings", { method: "PUT", body: { ...body, recordedBy: form.adminDisplayName } }));
      notify("success", "Settings saved.");
    } catch (requestError) {
      notify("error", requestError.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={save}>
      <div className="card-head"><h2>Business and admin profile</h2><button className="btn btn-primary" disabled={saving}>{saving ? "Saving..." : "Save"}</button></div>
      <div className="card-body form-grid">
        <Field label="Business name"><input value={form.businessName} onChange={set("businessName")} required maxLength={120} /></Field>
        <Field label="Phone"><input value={form.phone} onChange={set("phone")} maxLength={40} /></Field>
        <Field label="Email"><input type="email" value={form.email} onChange={set("email")} maxLength={120} /></Field>
        <Field label="GSTIN"><input value={form.gstin} onChange={set("gstin")} maxLength={20} /></Field>
        <Field label="Invoice prefix"><input value={form.invoicePrefix} onChange={set("invoicePrefix")} maxLength={10} /></Field>
        <Field label="Your display name" hint="Shown in Activity History for your actions"><input value={form.adminDisplayName} onChange={set("adminDisplayName")} maxLength={80} /></Field>
      </div>
      <div className="card-body form-grid">
        <Field label="Address"><textarea value={form.address} onChange={set("address")} maxLength={400} /></Field>
        <Field label="Invoice footer"><textarea value={form.invoiceFooter} onChange={set("invoiceFooter")} maxLength={300} /></Field>
      </div>
      <div className="card-body">
        <h3 className="small muted">NOTIFICATION PREFERENCES</h3>
        <div className="form-grid">
          <Field label="Reminder window (days before due)"><input type="number" min="0" max="30" value={form.reminderDaysBeforeDue} onChange={set("reminderDaysBeforeDue")} /></Field>
          <label className="check"><input type="checkbox" checked={form.notifyOnNewOrders} onChange={set("notifyOnNewOrders")} /> Highlight new orders on the Business Overview</label>
          <label className="check"><input type="checkbox" checked={form.notifyOnMediaFailures} onChange={set("notifyOnMediaFailures")} /> Highlight files that need review</label>
        </div>
      </div>
    </form>
  );
}

function ConnectionRow({ title, ok, okText, badText, help }) {
  return (
    <div className="connection-row">
      <div>
        <strong>{title}</strong>
        <div className="muted small">{help}</div>
      </div>
      {ok ? <StatusBadge status="ACTIVE" text={okText} /> : <StatusBadge status="FAILED" text={badText} />}
    </div>
  );
}

function SystemStatus({ api }) {
  const status = useLoad(() => api("/api/admin/system/status"), []);
  const dashboard = useLoad(() => api("/api/admin/dashboard"), []);
  const { data, loading, error, reload } = status;
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  const models = data.ai?.models || {};
  const limits = data.ai?.limits || {};
  const search = dashboard.data?.productSearch;
  const model = (value) => (value ? <code className="model">{value}</code> : <span className="muted">not configured</span>);
  return (
    <section className="card">
      <div className="card-head"><h2>Automation &amp; Connections</h2><button className="btn btn-sm" onClick={() => { reload(); dashboard.reload(); }}><Icon name="refresh" /> Check again</button></div>
      <div className="card-body connection-list">
        <ConnectionRow
          title="AI Service Connection"
          ok={Boolean(data.ai) && !data.aiError}
          okText="Connected"
          badText="Not reachable"
          help="Reads customer messages, photos, voice notes and PDFs and turns them into orders."
        />
        <ConnectionRow
          title="WhatsApp"
          ok={data.whatsapp.configured}
          okText={data.whatsapp.sandboxMode ? "Connected (test number)" : "Connected"}
          badText="Not set up"
          help="Receives customer messages and sends replies, order updates and reminders."
        />
        <ConnectionRow
          title="Message Attachments"
          ok={data.worker.running}
          okText="Running"
          badText="Stopped"
          help="Photos, voice notes and PDFs are read automatically in the background."
        />
        <ConnectionRow
          title="Product Search Status"
          ok={!search || search.ready === search.active}
          okText={search ? `All ${search.active} products ready` : "Ready"}
          badText={search ? `${search.ready} of ${search.active} ready, rest updating` : "Updating"}
          help="Every available product can be found by name. Search by meaning updates automatically."
        />
        <div className="connection-row">
          <div>
            <strong>Typed orders</strong>
            <div className="muted small">Orders from photos, voice notes and PDFs always ask the customer to confirm.</div>
          </div>
          <span>{data.textOrderConfirmation ? "Customer confirms before the order is created" : "Order created straight away, then sent for your approval"}</span>
        </div>
      </div>
      <details className="advanced">
        <summary><Icon name="chevronRight" /> Advanced technical details</summary>
        <div className="card-body">
          {data.aiError && <div className="alert-box error">{data.aiError}</div>}
          <dl className="kv">
            <div><dt>Language model</dt><dd>{model(models.llm)}</dd></div>
            <div><dt>Embeddings</dt><dd>{model(models.embedding)}</dd></div>
            <div><dt>OCR</dt><dd>{model(models.ocr)}</dd></div>
            <div><dt>Speech-to-text</dt><dd>{model(models.stt)}</dd></div>
            <div><dt>Image understanding</dt><dd>{model(models.vision)}</dd></div>
            <div><dt>SIE API key</dt><dd>{!data.ai ? <span className="muted">unknown</span> : models.apiKeyConfigured ? <StatusBadge status="ACTIVE" text="Configured (hidden)" /> : <StatusBadge status="FAILED" text="Missing" />}</dd></div>
            <div><dt>Max attempts</dt><dd>{data.worker.maxAttempts}</dd></div>
            <div><dt>File retention</dt><dd>{data.worker.retentionDays} days</dd></div>
            <div><dt>Max attachments / message</dt><dd>{data.worker.maxAttachments}</dd></div>
            <div><dt>Max PDF pages</dt><dd>{limits.pdfMaxPages ? `${limits.pdfMaxPages} (${limits.pdfMaxOcrPages} with OCR)` : "-"}</dd></div>
            <div><dt>Max voice note</dt><dd>{limits.audioMaxSeconds ? `${limits.audioMaxSeconds} s` : "-"}</dd></div>
            <div><dt>Reminder template</dt><dd>{data.whatsapp.reminderTemplateConfigured ? "Configured" : "Not set"}</dd></div>
            <div><dt>Product search index</dt><dd>{search ? `${search.ready} ready, ${search.updating} updating, ${search.failed} retrying` : "-"}</dd></div>
            <div><dt>AI service access key</dt><dd>{data.aiServiceKeyConfigured ? <StatusBadge status="ACTIVE" text="Set (hidden)" /> : <StatusBadge status="FAILED" text="Missing on the backend" />}</dd></div>
            <div><dt>Server address</dt><dd><code className="model">{API_BASE || "not configured"}</code></dd></div>
          </dl>
        </div>
      </details>
    </section>
  );
}

function MediaQueue({ api }) {
  const [status, setStatus] = useState("NEEDS_REVIEW,FAILED");
  const { data, loading, error, reload } = useLoad(() => api(`/api/admin/media-jobs?status=${status}`), [status]);
  const notify = useToast();
  async function retry(job) {
    try {
      await api(`/api/admin/media-jobs/${job._id}/retry`, { method: "POST", body: {} });
      notify("success", "The file will be read again.");
      reload();
    } catch (requestError) {
      notify("error", requestError.message);
    }
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2>Files to Review</h2>
        <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter message attachments">
          <option value="NEEDS_REVIEW,FAILED">Needs attention</option>
          <option value="QUEUED,PROCESSING">In progress</option>
          <option value="COMPLETED">Completed</option>
          <option value="">All</option>
        </select>
      </div>
      {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
        !data.length ? <EmptyState title="Nothing to review">Photos, voice notes and PDFs that could not be read automatically appear here.</EmptyState> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Received</th><th>Customer</th><th>Status</th><th>File</th><th /></tr></thead>
              <tbody>
                {data.map((job) => (
                  <tr key={job._id}>
                    <td className="nowrap">{formatDateTime(job.createdAt)}</td>
                    <td>{job.customer?.name || job.customerPhone}</td>
                    <td><StatusBadge status={job.status} text={attachmentStatusLabel(job.status)} />{job.lastError && <div className="muted small">{job.lastError}</div>}</td>
                    <td style={{ minWidth: 280 }}><MediaDetails api={api} job={job} /></td>
                    <td>{["FAILED", "NEEDS_REVIEW"].includes(job.status) && <button className="btn btn-sm" onClick={() => retry(job)}>Read again</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

function PortalSettings({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/settings"), []);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const notify = useToast();
  useEffect(() => {
    if (data) {
      setForm({
        portalShowPrices: data.portalShowPrices !== false,
        portalStockVisibility: data.portalStockVisibility || "AVAILABILITY",
        portalAllowOrders: data.portalAllowOrders !== false,
        portalShowInvoices: data.portalShowInvoices !== false,
        portalShowCredit: data.portalShowCredit === true,
      });
    }
  }, [data]);
  if (loading && !form) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!form) return null;
  const toggle = (field) => (event) => setForm({ ...form, [field]: event.target.checked });
  const portalUrl = `${window.location.origin}/portal`;

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    try {
      await api("/api/admin/settings", { method: "PUT", body: form });
      notify("success", "Customer Portal settings saved.");
      reload();
    } catch (requestError) {
      notify("error", requestError.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={save}>
      <div className="card-head"><h2>Customer Portal</h2><button className="btn btn-primary" disabled={saving}>{saving ? "Saving..." : "Save"}</button></div>
      <div className="card-body" style={{ display: "grid", gap: 6 }}>
        <p>Customers you invite can sign in at <a href={portalUrl} target="_blank" rel="noreferrer"><strong>{portalUrl}</strong></a> to browse products, place orders and see their own orders and invoices. It works even when WhatsApp is not available.</p>
        <p className="muted small">Invite a customer from <strong>Customers</strong> &gt; open the customer &gt; <strong>Customer Portal</strong>. Each customer only ever sees their own orders and account.</p>
      </div>
      <div className="card-body portal-options">
        <label className="check"><input type="checkbox" checked={form.portalAllowOrders} onChange={toggle("portalAllowOrders")} />
          <span><strong>Customers can place orders</strong><small>Orders arrive in Orders as "Customer Portal" and wait for your approval, like WhatsApp orders.</small></span></label>
        <label className="check"><input type="checkbox" checked={form.portalShowPrices} onChange={toggle("portalShowPrices")} />
          <span><strong>Show prices and order totals</strong><small>Prices always come from your product list; customers cannot change them.</small></span></label>
        <Field label="Stock shown to customers">
          <select value={form.portalStockVisibility} onChange={(event) => setForm({ ...form, portalStockVisibility: event.target.value })}>
            <option value="AVAILABILITY">Only "In stock", "Low stock" or "Out of stock" (recommended)</option>
            <option value="EXACT">Exact quantities</option>
            <option value="HIDDEN">Nothing about stock</option>
          </select>
        </Field>
        <label className="check"><input type="checkbox" checked={form.portalShowInvoices} onChange={toggle("portalShowInvoices")} />
          <span><strong>Customers can download their invoices</strong><small>Only for their own approved orders. Invoices show prices, so they are offered only while prices are shown.</small></span></label>
        <label className="check"><input type="checkbox" checked={form.portalShowCredit} onChange={toggle("portalShowCredit")} />
          <span><strong>Show customers their own balance, credit and payments</strong><small>Read-only. Off by default. Payments are still recorded only by you.</small></span></label>
      </div>
    </form>
  );
}

const ACTION_LABELS = {
  ORDER_APPROVED: "Order approved",
  ORDER_REJECTED: "Order rejected",
  PAYMENT_RECORDED: "Payment recorded",
  PAYMENT_REVERSED: "Payment reversed",
  CREDIT_ADJUSTMENT: "Balance adjusted",
  CREDIT_PROFILE_CHANGED: "Credit terms changed",
  PRODUCT_CREATED: "Product added",
  PRODUCT_UPDATED: "Product changed",
  PRODUCT_PRICE_CHANGED: "Price changed",
  STOCK_ADJUSTED: "Stock changed",
  PRODUCT_MATCH_RESOLVED: "Product chosen for customer",
  PRODUCT_ALIAS_ADDED: "Product name remembered",
  PORTAL_ORDER_SUBMITTED: "Order from Customer Portal",
  PORTAL_ORDER_REQUEST: "Customer asked to change an order",
  ORDER_CANCELLED: "Order cancelled",
  CUSTOMER_REQUEST_HANDLED: "Customer request handled",
  PORTAL_INVITATION_CREATED: "Portal invitation created",
  PORTAL_PASSWORD_LINK_CREATED: "Portal password link created",
  PORTAL_ACCESS_SUSPENDED: "Portal access suspended",
  PORTAL_ACCESS_ENABLED: "Portal access turned on",
  PORTAL_SESSIONS_ENDED: "Customer signed out of all devices",
  ADMIN_SIGNED_OUT_EVERYWHERE: "Admin signed out everywhere",
  MEDIA_JOB_RETRIED: "File read again",
  PAYMENT_REMINDER_SENT: "Payment reminder sent",
  SETTINGS_CHANGED: "Settings changed",
};

function AuditTrail({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/audit"), []);
  return (
    <section className="card">
      <div className="card-head"><h2>Activity History</h2><button className="btn btn-sm" onClick={reload}>Refresh</button></div>
      {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
        !data.length ? <EmptyState title="No activity yet">Approvals, payments, price and stock changes are recorded here.</EmptyState> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Action</th><th>By</th><th>Summary</th></tr></thead>
              <tbody>
                {data.map((entry) => (
                  <tr key={entry._id}>
                    <td className="nowrap">{formatDateTime(entry.createdAt)}</td>
                    <td className="nowrap small">{ACTION_LABELS[entry.action] || entry.action.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}</td>
                    <td>{entry.actor}</td>
                    <td>{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

const SECTIONS = [
  ["business", "Business profile"],
  ["portal", "Customer Portal"],
  ["system", "Automation & Connections"],
  ["queue", "Message Attachments"],
  ["audit", "Activity History"],
];

export default function Settings({ api }) {
  const [section, setSection] = useState("business");
  return (
    <>
      <Tabs label="Settings sections" tabs={SECTIONS} value={section} onChange={setSection} />
      <div className="tab-panel" key={section}>
        {section === "business" && <BusinessSettings api={api} />}
        {section === "portal" && <PortalSettings api={api} />}
        {section === "system" && <SystemStatus api={api} />}
        {section === "queue" && <MediaQueue api={api} />}
        {section === "audit" && <AuditTrail api={api} />}
      </div>
    </>
  );
}
