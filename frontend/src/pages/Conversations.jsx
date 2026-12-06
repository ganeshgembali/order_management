import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, ErrorState, Spinner, StatusBadge, formatDateTime, formatMoney, useLoad } from "../components/ui.jsx";

function Thread({ api, entry, refreshKey, openCustomer }) {
  const id = entry.customer._id;
  const { data, loading, error, reload } = useLoad(() => api(`/api/admin/customers/${id}/messages?limit=300`), [id, refreshKey]);
  const end = useRef(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [data]);

  return (
    <div className="chat-pane">
      <div className="chat-head">
        <div>
          <strong>{entry.customer.name || "Unnamed customer"}</strong>
          <div className="muted small">{entry.customer.whatsappPhone}{entry.conversationState && ` · ${entry.conversationState.replace(/_/g, " ").toLowerCase()}`}</div>
        </div>
        <div className="toolbar">
          {entry.latestOrder && (
            <span className="small">{entry.latestOrder.orderNumber} <StatusBadge status={entry.latestOrder.status} /> {formatMoney(entry.latestOrder.totalAmount)}</span>
          )}
          <button className="btn btn-sm" onClick={() => openCustomer(id)}>Account</button>
          <button className="btn btn-sm" onClick={reload}>Refresh</button>
        </div>
      </div>
      <div className="chat-body">
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          data.map((message) => (
            <div key={message._id} className={`bubble ${message.direction === "OUTBOUND" ? "out" : ""}`}>
              {message.text || message.caption || `[${message.type}]`}
              <time>{formatDateTime(message.createdAt)}</time>
            </div>
          ))}
        <div ref={end} />
      </div>
    </div>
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
  if (!data.length) return <section className="card"><EmptyState title="No conversations yet">Messages from customers appear here.</EmptyState></section>;

  return (
    <section className="card chat">
      <div className="chat-list">
        <div style={{ padding: 10 }} className="toolbar">
          <input style={{ minWidth: 0, width: "100%" }} type="search" placeholder="Search customers" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search conversations" />
        </div>
        {rows.map((entry) => (
          <button key={entry.customer._id} className={selected?.customer._id === entry.customer._id ? "active" : ""} onClick={() => setSelectedId(entry.customer._id)}>
            <div className="row">
              <strong>{entry.customer.name || entry.customer.whatsappPhone}</strong>
              <span className="muted small">{formatDateTime(entry.lastActivityAt)}</span>
            </div>
            <div className="preview">{entry.lastMessage?.direction === "OUTBOUND" ? "You: " : ""}{entry.lastMessage?.text || `[${entry.lastMessage?.type || "message"}]`}</div>
          </button>
        ))}
        {rows.length === 0 && <EmptyState title="No matching customers" />}
      </div>
      {selected ? <Thread key={selected.customer._id} api={api} entry={selected} refreshKey={refreshKey} openCustomer={openCustomer} /> : <EmptyState title="Select a conversation" />}
    </section>
  );
}
