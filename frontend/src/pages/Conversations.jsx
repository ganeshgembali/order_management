import { useEffect, useMemo, useRef, useState } from "react";
import { MediaDetails } from "../components/MediaViewer.jsx";
import { EmptyState, ErrorState, Icon, Spinner, StatusBadge, formatDateTime, formatMoney, useLoad, useToast } from "../components/ui.jsx";

const SOURCE_LABEL = { image_ocr: "Photo", image_vision: "Photo", voice_transcript: "Voice note", pdf_text: "PDF" };
const TYPE_LABEL = { image: "Photo", audio: "Voice note", document: "PDF", other: "Attachment" };

function Bubble({ api, message, onRetry }) {
  const outbound = message.direction === "OUTBOUND";
  const isMedia = message.type !== "text" || message.mediaJob;
  const label = SOURCE_LABEL[message.extractionSource] || TYPE_LABEL[message.type];
  return (
    <div className={`bubble ${outbound ? "out" : ""} ${isMedia ? "media" : ""}`}>
      {isMedia && <div className="small muted">{label}{message.extractionLanguage ? ` · ${message.extractionLanguage}` : ""}</div>}
      {message.text && <div>{message.text}</div>}
      {isMedia && !message.mediaJob && <div className="muted small">Processing status unavailable</div>}
      {message.mediaJob && <MediaDetails api={api} job={message.mediaJob} />}
      {message.mediaJob && ["FAILED", "NEEDS_REVIEW"].includes(message.mediaJob.status) && (
        <button className="btn btn-sm" onClick={() => onRetry(message.mediaJob)}>Retry processing</button>
      )}
      <time>{formatDateTime(message.createdAt)}</time>
    </div>
  );
}

function Thread({ api, entry, refreshKey, openCustomer }) {
  const id = entry.customer._id;
  const { data, loading, error, reload } = useLoad(() => api(`/api/admin/customers/${id}/messages?limit=300`), [id, refreshKey]);
  const body = useRef(null);
  const notify = useToast();
  // Scroll only the message pane, never the surrounding page.
  useEffect(() => { if (body.current) body.current.scrollTop = body.current.scrollHeight; }, [data]);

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
    <div className="chat-pane">
      <div className="chat-head">
        <div>
          <strong>{entry.customer.name || "Unnamed customer"}</strong>
          <div className="muted small">{entry.customer.whatsappPhone}</div>
        </div>
        <div className="toolbar">
          <button className="btn btn-sm" onClick={() => openCustomer(id)}>Account</button>
          <button className="btn btn-sm" onClick={reload}>Refresh</button>
        </div>
      </div>
      <div className="chat-body" ref={body}>
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          data.map((message) => <Bubble key={message._id} api={api} message={message} onRetry={retry} />)}
      </div>
    </div>
  );
}

function SidePanel({ entry }) {
  return (
    <aside className="chat-side">
      <div>
        <h3>Order confirmation</h3>
        {entry.awaitingConfirmation
          ? <StatusBadge status="AWAITING_CONFIRMATION" text="Waiting for customer CONFIRM" />
          : entry.pendingClarification
            ? <StatusBadge status="PENDING" text={`Asked about ${entry.pendingClarification.replace(/_/g, " ").toLowerCase()}`} />
            : <span className="muted">Nothing pending</span>}
      </div>
      <div>
        <h3>Draft items</h3>
        {entry.draftItems?.length ? (
          <ul className="legend plain" style={{ gridTemplateColumns: "1fr" }}>
            {entry.draftItems.map((item, index) => (
              <li key={index}>
                <span>
                  {item.matchedProduct && item.matchedProduct !== "Matched" ? item.matchedProduct : item.requestedName}
                  <div className="muted small">{item.matchedProduct ? "matched in catalogue" : "not matched yet"}</div>
                </span>
                <strong>{item.quantity ?? "?"} {item.unit || ""}</strong>
              </li>
            ))}
          </ul>
        ) : <span className="muted">No open draft</span>}
      </div>
      <div>
        <h3>Latest order</h3>
        {entry.latestOrder ? (
          <div>
            <strong>{entry.latestOrder.orderNumber}</strong> <StatusBadge status={entry.latestOrder.status} />
            <div>{formatMoney(entry.latestOrder.totalAmount)}</div>
          </div>
        ) : <span className="muted">No orders yet</span>}
      </div>
      <div>
        <h3>Last activity</h3>
        <span>{formatDateTime(entry.lastActivityAt)}</span>
      </div>
    </aside>
  );
}

export default function Conversations({ api, refreshKey, openCustomer }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/conversations"), [refreshKey]);
  const [selectedId, setSelectedId] = useState(null);
  const [search, setSearch] = useState("");

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data || []).filter((entry) => !term || (entry.customer.name || "").toLowerCase().includes(term) || entry.customer.whatsappPhone.includes(term));
  }, [data, search]);
  const selected = (data || []).find((entry) => entry.customer._id === selectedId) || rows[0];

  if (loading && !data) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!data.length) return <section className="card"><EmptyState title="No conversations yet">Messages, photos, voice notes and PDFs from customers appear here.</EmptyState></section>;

  return (
    <section className="card chat">
      <div className="chat-list">
        <div style={{ padding: 10, borderBottom: "1px solid var(--border)" }}>
          <div className="search" style={{ maxWidth: "none" }}>
            <Icon name="search" />
            <input type="search" placeholder="Search customers" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search conversations" />
          </div>
        </div>
        {rows.map((entry) => (
          <button key={entry.customer._id} className={selected?.customer._id === entry.customer._id ? "active" : ""} onClick={() => setSelectedId(entry.customer._id)}>
            <div className="row">
              <strong>{entry.customer.name || entry.customer.whatsappPhone}</strong>
              <span className="muted small">{formatDateTime(entry.lastActivityAt)}</span>
            </div>
            <div className="preview">
              {entry.awaitingConfirmation && <StatusBadge status="AWAITING_CONFIRMATION" text="Awaiting confirm" />}{" "}
              {entry.lastMessage?.direction === "OUTBOUND" ? "You: " : ""}
              {entry.lastMessage?.text || `[${TYPE_LABEL[entry.lastMessage?.type] || "message"}]`}
            </div>
          </button>
        ))}
        {rows.length === 0 && <EmptyState title="No matching customers" />}
      </div>
      {selected ? <Thread key={selected.customer._id} api={api} entry={selected} refreshKey={refreshKey} openCustomer={openCustomer} /> : <EmptyState title="Select a conversation" />}
      {selected && <SidePanel entry={selected} />}
    </section>
  );
}
