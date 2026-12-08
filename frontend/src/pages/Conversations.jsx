import { useEffect, useMemo, useRef, useState } from "react";
import { MediaDetails } from "../components/MediaViewer.jsx";
import { EmptyState, ErrorState, Icon, Modal, Spinner, StatusBadge, formatDateTime, formatMoney, useLoad, useToast } from "../components/ui.jsx";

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
      {isMedia && !message.mediaJob && <div className="muted small">File status not available</div>}
      {message.mediaJob && <MediaDetails api={api} job={message.mediaJob} />}
      {message.mediaJob && ["FAILED", "NEEDS_REVIEW"].includes(message.mediaJob.status) && (
        <button className="btn btn-sm" onClick={() => onRetry(message.mediaJob)}>Read file again</button>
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
      await api(`/api/admin/media-jobs/${job._id}/retry`, { method: "POST", body: {} });
      notify("success", "The file will be read again.");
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
          <button className="btn btn-sm" onClick={() => openCustomer(id)}>Customer Details</button>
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

const PENDING_LABEL = {
  PRODUCT_NAME: "Asked which product they mean",
  PRODUCT_VARIANT: "Asked them to choose between similar products",
  QUANTITY: "Asked how many they need",
  STOCK: "Asked about a smaller quantity (low stock)",
  CONFIRM_ORDER: "Waiting for the customer to reply CONFIRM",
};

const CONFLICT_TEXT = {
  BRAND: "different brand",
  PACK_SIZE: "different pack size",
  UNIT: "sold in a different unit",
};

// Plain-language explanation of what product matching decided for a line.
function matchExplanation(item) {
  const asked = [item.brand, item.requestedName, item.packSize ? `(${item.packSize})` : null].filter(Boolean).join(" ");
  if (item.selectedProductId && item.resolvedBy && item.resolvedBy !== "customer") return `You chose ${item.matchedProduct} for "${asked}".`;
  if (item.selectedProductId && item.resolvedBy === "customer") return `The customer chose ${item.matchedProduct} for "${asked}".`;
  if (item.selectedProductId) return `Found ${item.matchedProduct} for "${asked}".`;
  const reason = item.matchStatus === "AMBIGUOUS" ? "AMBIGUOUS" : item.matchStatus === "NO_MATCH" ? "NO_MATCH" : item.matchReason || item.matchStatus;
  switch (reason) {
    case "BRAND_MISMATCH": return `We have ${item.requestedName}, but not from ${item.brand || "the brand they asked for"}. The customer was shown the brands we have.`;
    case "PACK_SIZE_MISMATCH": return `We have ${item.requestedName}, but not in ${item.packSize}. The customer was shown the sizes we have.`;
    case "UNIT_MISMATCH": return `The product exists but is sold in a different unit from what the customer asked for.`;
    case "AMBIGUOUS": return `Several products are similar to "${asked}". The customer was asked to choose.`;
    case "INACTIVE": case "UNAVAILABLE": return `The product exists but is currently not available for ordering.`;
    case "NO_MATCH": return `No product in your list is close to "${asked}". You can choose the right product below.`;
    default: return item.matchStatus ? `Customer asked for "${asked}".` : "Not checked yet.";
  }
}

function ChooseProduct({ api, customerId, item, onClose, onDone }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/products"), []);
  const [search, setSearch] = useState("");
  const [choice, setChoice] = useState(item.candidates?.find((candidate) => candidate.isActive)?.productId || "");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const notify = useToast();

  const options = useMemo(() => {
    const term = search.trim().toLowerCase();
    const suggested = new Map((item.candidates || []).map((candidate, index) => [String(candidate.productId), index]));
    return (data || [])
      .filter((product) => product.isActive !== false)
      .filter((product) => !term || [product.name, product.productCode, product.brand, ...(product.aliases || [])].some((value) => (value || "").toLowerCase().includes(term)))
      .sort((left, right) => (suggested.get(String(left._id)) ?? 99) - (suggested.get(String(right._id)) ?? 99) || left.name.localeCompare(right.name))
      .slice(0, 40)
      .map((product) => ({ ...product, suggested: suggested.has(String(product._id)), conflicts: (item.candidates || []).find((candidate) => String(candidate.productId) === String(product._id))?.conflicts || [] }));
  }, [data, search, item.candidates]);

  async function submit() {
    if (!choice || busy) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await api(`/api/admin/conversations/${customerId}/items/${item.index}/resolve`, {
        method: "POST",
        body: { productId: choice, rememberName: remember, requestedName: item.requestedName },
      });
      if (result.notified === false) {
        notify("info", `${result.product} selected, but the WhatsApp message to the customer could not be sent. Please contact the customer so they can confirm the order.`);
      } else {
        notify("success", `${result.product} selected. The customer has been asked to check and reply CONFIRM.`);
      }
      if (remember) notify(result.alias?.saved ? "success" : "info", result.alias?.saved ? `"${result.alias.alias}" saved as another name for ${result.product}.` : result.alias?.reason || "The customer's wording was not saved.");
      onDone();
    } catch (requestError) {
      setFailure(requestError.message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Choose the right product"
      subtitle={`Customer asked for "${item.requestedName}"${item.quantity ? ` · ${item.quantity} ${item.unit || ""}` : ""}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" onClick={submit} disabled={busy || !choice}>{busy ? "Saving..." : "Use this product"}</button>
        </>
      }
    >
      <div className="modal-body" style={{ padding: 0, display: "grid", gap: 12 }}>
        {item.sourceText && <div className="match-reason">Customer wrote: "{item.sourceText}"</div>}
        <div className="search" style={{ maxWidth: "none" }}>
          <Icon name="search" />
          <input type="search" placeholder="Search by name, product code, brand or other name" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search products" autoFocus />
        </div>
        {loading && !data ? <Spinner rows={3} /> : error ? <ErrorState message={error} onRetry={reload} /> : !options.length ? <EmptyState title="No products match">Try a shorter search.</EmptyState> : (
          <div className="candidate-list" role="radiogroup" aria-label="Products">
            {options.map((product) => (
              <label key={product._id} className={`candidate ${choice === product._id ? "selected" : ""}`}>
                <input type="radio" name="product-choice" checked={choice === product._id} onChange={() => setChoice(product._id)} />
                <span>
                  <strong>{product.name}</strong>{product.suggested && <span className="muted small"> · closest match</span>}
                  <div className="meta">{[product.productCode, product.brand, product.packSize ? `pack ${product.packSize}` : null, `per ${product.unit}`].filter(Boolean).join(" · ")}</div>
                  {product.conflicts.length > 0 && <div className="warn-text">Note: {product.conflicts.map((conflict) => CONFLICT_TEXT[conflict] || conflict.toLowerCase()).join(", ")}</div>}
                </span>
                <span className="num small">{formatMoney(product.price)}<div className={product.stock > 0 ? "muted" : "danger-text"}>{product.stock > 0 ? `${product.stock} in stock` : "Out of stock"}</div></span>
              </label>
            ))}
          </div>
        )}
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          Remember "{item.requestedName}" as another name for this product
        </label>
        <p className="muted small">The customer gets the updated order summary and must reply CONFIRM. Stock and credit checks still apply, and the order still waits for your approval.</p>
        {failure && <div className="alert-box error" role="alert"><Icon name="alert" /> {failure}</div>}
      </div>
    </Modal>
  );
}

function SidePanel({ api, entry, onResolved }) {
  const [choosing, setChoosing] = useState(null);
  const needsReview = (item) => !item.selectedProductId;
  return (
    <aside className="chat-side">
      <div>
        <h3>Order confirmation</h3>
        {entry.awaitingConfirmation
          ? <StatusBadge status="AWAITING_CONFIRMATION" text="Waiting for customer to CONFIRM" />
          : entry.pendingClarification
            ? <StatusBadge status="PENDING" text={PENDING_LABEL[entry.pendingClarification] || "Waiting for the customer's reply"} />
            : <span className="muted">Nothing pending</span>}
      </div>
      <div>
        <h3>Requested products</h3>
        {entry.draftItems?.length ? (
          <div>
            {entry.draftItems.map((item, index) => (
              <div className="match-line" key={index}>
                <div className="row">
                  <strong>{item.selectedProductId && item.matchedProduct !== "Matched" ? item.matchedProduct : item.requestedName}</strong>
                  <span className="nowrap">{item.quantity ?? "?"} {item.unit || ""}</span>
                </div>
                <div>
                  <StatusBadge status={item.selectedProductId ? "MATCHED" : item.matchStatus || "PENDING"} text={!item.selectedProductId && !item.matchStatus ? "Not Checked Yet" : undefined} />
                </div>
                <div className="match-reason">{matchExplanation(item)}</div>
                {!item.selectedProductId && item.candidates?.length > 0 && (
                  <div className="muted small">Closest: {item.candidates.slice(0, 3).map((candidate) => candidate.productName).join(", ")}</div>
                )}
                {item.searchIndexIssue && <div className="muted small">Some products are still being prepared for search. They can be found by name meanwhile.</div>}
                {needsReview(item) && (
                  <button className="btn btn-sm btn-primary" onClick={() => setChoosing(item)}><Icon name="search" /> Choose product</button>
                )}
              </div>
            ))}
          </div>
        ) : <span className="muted">No open order request</span>}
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
      {choosing && (
        <ChooseProduct
          api={api}
          customerId={entry.customer._id}
          item={choosing}
          onClose={() => setChoosing(null)}
          onDone={() => { setChoosing(null); onResolved(); }}
        />
      )}
    </aside>
  );
}

export default function Conversations({ api, refreshKey, openCustomer, onChanged }) {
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
  if (!data.length) return <section className="card"><EmptyState title="No customer messages yet">WhatsApp messages, photos, voice notes and PDFs from customers appear here.</EmptyState></section>;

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
              {entry.awaitingConfirmation && <StatusBadge status="AWAITING_CONFIRMATION" text="Awaiting confirm" />}
              {entry.draftItems?.some((item) => !item.selectedProductId && ["NO_MATCH", "AMBIGUOUS", "MISMATCH"].includes(item.matchStatus)) && <StatusBadge status="NEEDS_REVIEW" text="Product to check" />}{" "}
              {entry.lastMessage?.direction === "OUTBOUND" ? "You: " : ""}
              {entry.lastMessage?.text || `[${TYPE_LABEL[entry.lastMessage?.type] || "message"}]`}
            </div>
          </button>
        ))}
        {rows.length === 0 && <EmptyState title="No matching customers" />}
      </div>
      {selected ? <Thread key={selected.customer._id} api={api} entry={selected} refreshKey={refreshKey} openCustomer={openCustomer} /> : <EmptyState title="Select a conversation" />}
      {selected && <SidePanel api={api} entry={selected} onResolved={() => { reload(); onChanged?.(); }} />}
    </section>
  );
}
