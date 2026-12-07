import { useEffect, useState } from "react";
import { MediaDetails } from "../components/MediaViewer.jsx";
import { EmptyState, ErrorState, Field, Spinner, StatusBadge, Tabs, formatDateTime, useLoad, useToast } from "../components/ui.jsx";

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
        <Field label="Admin display name" hint="Recorded in the audit log for your actions"><input value={form.adminDisplayName} onChange={set("adminDisplayName")} maxLength={80} /></Field>
      </div>
      <div className="card-body form-grid">
        <Field label="Address"><textarea value={form.address} onChange={set("address")} maxLength={400} /></Field>
        <Field label="Invoice footer"><textarea value={form.invoiceFooter} onChange={set("invoiceFooter")} maxLength={300} /></Field>
      </div>
      <div className="card-body">
        <h3 className="small muted">NOTIFICATION PREFERENCES</h3>
        <div className="form-grid">
          <Field label="Reminder window (days before due)"><input type="number" min="0" max="30" value={form.reminderDaysBeforeDue} onChange={set("reminderDaysBeforeDue")} /></Field>
          <label className="check"><input type="checkbox" checked={form.notifyOnNewOrders} onChange={set("notifyOnNewOrders")} /> Highlight new orders on the dashboard</label>
          <label className="check"><input type="checkbox" checked={form.notifyOnMediaFailures} onChange={set("notifyOnMediaFailures")} /> Highlight media that needs review</label>
        </div>
      </div>
    </form>
  );
}

function SystemStatus({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/system/status"), []);
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  const models = data.ai?.models || {};
  const limits = data.ai?.limits || {};
  const model = (value) => (value ? <code className="model">{value}</code> : <span className="muted">not configured</span>);
  return (
    <section className="card">
      <div className="card-head"><h2>AI models and media processing</h2><button className="btn btn-sm" onClick={reload}>Refresh</button></div>
      <div className="card-body">
        {data.aiError && <div className="alert-box error">{data.aiError} Start the AI service to see model configuration.</div>}
        <dl className="kv">
          <div><dt>Language model</dt><dd>{model(models.llm)}</dd></div>
          <div><dt>Embeddings</dt><dd>{model(models.embedding)}</dd></div>
          <div><dt>OCR</dt><dd>{model(models.ocr)}</dd></div>
          <div><dt>Speech-to-text</dt><dd>{model(models.stt)}</dd></div>
          <div><dt>Image understanding</dt><dd>{model(models.vision)}</dd></div>
          <div><dt>SIE API key</dt><dd>{!data.ai ? <span className="muted">unknown</span> : models.apiKeyConfigured ? <StatusBadge status="ACTIVE" text="Configured (hidden)" /> : <StatusBadge status="FAILED" text="Missing" />}</dd></div>
        </dl>
      </div>
      <div className="card-body">
        <dl className="kv">
          <div><dt>Media worker</dt><dd>{data.worker.running ? <StatusBadge status="ACTIVE" text="Running" /> : <StatusBadge status="FAILED" text="Stopped" />}</dd></div>
          <div><dt>Max attempts</dt><dd>{data.worker.maxAttempts}</dd></div>
          <div><dt>Media retention</dt><dd>{data.worker.retentionDays} days</dd></div>
          <div><dt>Max attachments / message</dt><dd>{data.worker.maxAttachments}</dd></div>
          <div><dt>Max PDF pages</dt><dd>{limits.pdfMaxPages ? `${limits.pdfMaxPages} (${limits.pdfMaxOcrPages} with OCR)` : "-"}</dd></div>
          <div><dt>Max voice note</dt><dd>{limits.audioMaxSeconds ? `${limits.audioMaxSeconds} s` : "-"}</dd></div>
          <div><dt>WhatsApp</dt><dd>{data.whatsapp.configured ? "Twilio configured" : "Twilio not configured"}{data.whatsapp.sandboxMode ? " (sandbox)" : ""}</dd></div>
          <div><dt>Reminder template</dt><dd>{data.whatsapp.reminderTemplateConfigured ? "Configured" : "Not set"}</dd></div>
          <div><dt>Typed-order confirmation</dt><dd>{data.textOrderConfirmation ? "Required" : "Not required (media orders always confirm)"}</dd></div>
        </dl>
      </div>
      <div className="card-body">
        <h3 className="small muted">USERS AND ROLES</h3>
        <p className="muted">Access uses a single admin API token. Separate staff accounts and roles are not implemented yet.</p>
      </div>
    </section>
  );
}

function MediaQueue({ api }) {
  const [status, setStatus] = useState("NEEDS_REVIEW,FAILED");
  const { data, loading, error, reload } = useLoad(() => api(`/api/admin/media-jobs?status=${status}`), [status]);
  const notify = useToast();
  async function retry(job) {
    try {
      await api(`/api/admin/media-jobs/${job._id}/retry`, { method: "POST", body: { recordedBy: "Dashboard Admin" } });
      notify("success", "Queued for processing again.");
      reload();
    } catch (requestError) {
      notify("error", requestError.message);
    }
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2>Media processing queue</h2>
        <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter media jobs">
          <option value="NEEDS_REVIEW,FAILED">Needs attention</option>
          <option value="QUEUED,PROCESSING">In progress</option>
          <option value="COMPLETED">Completed</option>
          <option value="">All</option>
        </select>
      </div>
      {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
        !data.length ? <EmptyState title="Nothing here" /> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Received</th><th>Customer</th><th>Status</th><th>Details</th><th /></tr></thead>
              <tbody>
                {data.map((job) => (
                  <tr key={job._id}>
                    <td className="nowrap">{formatDateTime(job.createdAt)}</td>
                    <td>{job.customer?.name || job.customerPhone}</td>
                    <td><StatusBadge status={job.status} />{job.lastError && <div className="muted small">{job.lastError}</div>}</td>
                    <td style={{ minWidth: 280 }}><MediaDetails api={api} job={job} /></td>
                    <td>{["FAILED", "NEEDS_REVIEW"].includes(job.status) && <button className="btn btn-sm" onClick={() => retry(job)}>Retry</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

function AuditTrail({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/audit"), []);
  return (
    <section className="card">
      <div className="card-head"><h2>Audit history</h2><button className="btn btn-sm" onClick={reload}>Refresh</button></div>
      {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
        !data.length ? <EmptyState title="No admin actions recorded yet" /> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Action</th><th>By</th><th>Summary</th></tr></thead>
              <tbody>
                {data.map((entry) => (
                  <tr key={entry._id}>
                    <td className="nowrap">{formatDateTime(entry.createdAt)}</td>
                    <td className="nowrap small">{entry.action.replace(/_/g, " ").toLowerCase()}</td>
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
  ["system", "AI models & processing"],
  ["queue", "Media queue"],
  ["audit", "Audit history"],
];

export default function Settings({ api }) {
  const [section, setSection] = useState("business");
  return (
    <>
      <Tabs label="Settings sections" tabs={SECTIONS} value={section} onChange={setSection} />
      <div className="tab-panel" key={section}>
        {section === "business" && <BusinessSettings api={api} />}
        {section === "system" && <SystemStatus api={api} />}
        {section === "queue" && <MediaQueue api={api} />}
        {section === "audit" && <AuditTrail api={api} />}
      </div>
    </>
  );
}
