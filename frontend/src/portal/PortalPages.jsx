import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, ErrorState, Icon, Modal, Skeleton, Spinner, formatDate, formatDateTime, useLoad, useToast } from "../components/ui.jsx";
import { Availability, Link, OrderStatus, QuantityInput, money, navigate, packText, sourceText, useCart } from "./shared.jsx";

function PageHead({ title, subtitle, action }) {
  return (
    <div className="portal-page-head">
      <div>
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

// ------------------------------------------------------------------ home

export function PortalHome({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/dashboard"), []);
  if (loading && !data) return <Skeleton rows={4} label="Loading your account..." />;
  if (error) return <ErrorState message="We couldn't load your account right now." onRetry={reload} />;
  const { counts, options } = data;
  return (
    <>
      <section className="portal-hero">
        <div>
          <p className="portal-eyebrow">{data.businessName}</p>
          <h1>Welcome{data.customerName ? `, ${data.customerName}` : ""}</h1>
          <p>{options.allowOrders ? "Browse the product list, add what you need and send your order. We'll confirm it shortly." : "You can track your orders and invoices here."}</p>
        </div>
        {options.allowOrders && <Link to="/portal/products" className="btn btn-lg portal-hero-cta"><Icon name="plus" /> Place New Order</Link>}
      </section>

      <section className="portal-stats" aria-label="Your orders">
        <Link to="/portal/orders" className="portal-stat"><span>Total orders</span><strong>{counts.total}</strong></Link>
        <Link to="/portal/orders?status=OPEN" className="portal-stat"><span>Awaiting approval</span><strong>{counts.awaiting}</strong></Link>
        <Link to="/portal/orders?status=APPROVED" className="portal-stat"><span>Approved</span><strong>{counts.approved}</strong></Link>
        {counts.completed !== undefined && <div className="portal-stat"><span>Completed</span><strong>{counts.completed}</strong></div>}
        {data.credit && (
          <Link to="/portal/account" className={`portal-stat ${data.credit.overdueAmount > 0 ? "alert" : ""}`}>
            <span>Amount you owe</span><strong>{money(data.credit.outstandingAmount)}</strong>
            {data.credit.overdueAmount > 0 && <small>{money(data.credit.overdueAmount)} overdue</small>}
          </Link>
        )}
      </section>

      <div className="portal-grid-2">
        <section className="card">
          <div className="card-head"><h2>Recent orders</h2><Link to="/portal/orders" className="btn btn-sm">View all</Link></div>
          {data.recentOrders.length === 0 ? (
            <EmptyState title="No orders yet" icon="orders">{options.allowOrders ? "Your orders will appear here after you place one." : "Orders you place with us appear here."}</EmptyState>
          ) : (
            <ul className="portal-list">
              {data.recentOrders.map((order) => (
                <li key={order.id}>
                  <Link to={`/portal/orders/${order.id}`} className="portal-list-row">
                    <span><strong>{order.orderNumber}</strong><small>{formatDate(order.createdAt)} · {order.itemCount} product{order.itemCount === 1 ? "" : "s"}</small></span>
                    <span className="portal-list-end">{order.totalAmount !== undefined && <strong>{money(order.totalAmount)}</strong>}<OrderStatus status={order.status} /></span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
        {options.showInvoices && (
          <section className="card">
            <div className="card-head"><h2>Recent invoices</h2><Link to="/portal/invoices" className="btn btn-sm">View all</Link></div>
            {data.recentInvoices.length === 0 ? (
              <EmptyState title="No invoices yet" icon="file">Invoices are available once an order is approved.</EmptyState>
            ) : (
              <ul className="portal-list">
                {data.recentInvoices.map((invoice) => (
                  <li key={invoice.orderId}>
                    <Link to="/portal/invoices" className="portal-list-row">
                      <span><strong>{invoice.invoiceNumber || `For order ${invoice.orderNumber}`}</strong><small>Approved {formatDate(invoice.approvedAt)}</small></span>
                      {invoice.totalAmount !== undefined && <strong>{money(invoice.totalAmount)}</strong>}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ catalogue

function ProductDetail({ product, options, onClose }) {
  const cart = useCart();
  const notify = useToast();
  const [quantity, setQuantity] = useState(1);
  const blocked = !options.allowOrders || product.availability === "OUT_OF_STOCK";
  return (
    <Modal
      title={product.name}
      subtitle={[product.productCode, product.brand].filter(Boolean).join(" · ")}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Close</button>
          {options.allowOrders && (
            <button className="btn btn-primary" disabled={blocked || !(Number(quantity) > 0)} onClick={() => { cart.add(product, Number(quantity)); notify("success", `${product.name} added to your cart.`); onClose(); }}>
              <Icon name="plus" /> Add to cart
            </button>
          )}
        </>
      }
    >
      <div className="portal-detail">
        {product.description && <p>{product.description}</p>}
        <dl className="kv">
          <div><dt>Pack</dt><dd>{packText(product)}</dd></div>
          {product.category && <div><dt>Category</dt><dd>{product.category}</dd></div>}
          {product.variant && <div><dt>Variant</dt><dd>{product.variant}</dd></div>}
          {product.price !== undefined && <div><dt>Price</dt><dd><strong>{money(product.price)}</strong> per {product.unit}</dd></div>}
          {product.availability && <div><dt>Availability</dt><dd><Availability product={product} /></dd></div>}
        </dl>
        {options.allowOrders && !blocked && (
          <div className="portal-detail-qty">
            <span>How many {product.unit}s?</span>
            <QuantityInput value={quantity} onChange={setQuantity} label={`Quantity of ${product.name}`} />
            {product.price !== undefined && Number(quantity) > 0 && <strong>{money(product.price * Number(quantity))}</strong>}
          </div>
        )}
        {product.availability === "OUT_OF_STOCK" && <div className="alert-box warn">This product is out of stock right now.</div>}
      </div>
    </Modal>
  );
}

function ProductCard({ product, options, onOpen }) {
  const cart = useCart();
  const notify = useToast();
  const [quantity, setQuantity] = useState(1);
  const inCart = cart.items.find((item) => item.productId === product.id);
  const out = product.availability === "OUT_OF_STOCK";
  return (
    <article className="product-card">
      <button type="button" className="product-card-main" onClick={onOpen} aria-label={`View details of ${product.name}`}>
        <span className="product-card-top">
          {product.category && <span className="product-cat">{product.category}</span>}
          <Availability product={product} />
        </span>
        <h3>{product.name}</h3>
        <span className="muted small">{[product.productCode, product.brand].filter(Boolean).join(" · ")}</span>
        <span className="product-pack">{packText(product)}</span>
        {product.price !== undefined && <span className="product-price">{money(product.price)}<small> / {product.unit}</small></span>}
      </button>
      {options.allowOrders && (
        <div className="product-card-actions">
          <QuantityInput value={quantity} onChange={setQuantity} label={`Quantity of ${product.name}`} />
          <button
            type="button"
            className="btn btn-primary"
            disabled={out || !(Number(quantity) > 0)}
            onClick={() => { cart.add(product, Number(quantity)); setQuantity(1); notify("success", `${product.name} added to your cart.`); }}
          >
            {out ? "Out of stock" : inCart ? "Add more" : "Add to cart"}
          </button>
        </div>
      )}
      {inCart && <span className="product-in-cart"><Icon name="check" /> {inCart.quantity} in cart</span>}
    </article>
  );
}

export function PortalShop({ api }) {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [inStock, setInStock] = useState(false);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState(null);
  const timer = useRef(null);
  const { data, loading, error, reload } = useLoad(
    () => api(`/products?${new URLSearchParams({ q: search, category, page: String(page), ...(inStock ? { inStock: "1" } : {}) })}`),
    [search, category, inStock, page]
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  function onSearch(value) {
    setQuery(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { setSearch(value.trim()); setPage(1); }, 300);
  }
  const options = data?.options || { allowOrders: true };

  return (
    <>
      <PageHead title="Shop Products" subtitle="Search by product name, code or brand." action={<Link to="/portal/cart" className="btn"><Icon name="orders" /> View cart</Link>} />
      {!options.allowOrders && <div className="alert-box warn" style={{ marginBottom: 14 }}>Online ordering is turned off right now. You can still browse the products.</div>}
      <div className="portal-search">
        <div className="search" style={{ maxWidth: "none" }}>
          <Icon name="search" />
          <input type="search" value={query} onChange={(event) => onSearch(event.target.value)} placeholder="Search products, for example basmati rice or RICE-25" aria-label="Search products" />
        </div>
      </div>
      {options.stockVisibility && options.stockVisibility !== "HIDDEN" && (
        <label className="check portal-filter">
          <input type="checkbox" checked={inStock} onChange={(event) => { setInStock(event.target.checked); setPage(1); }} />
          In stock only
        </label>
      )}
      {data?.categories?.length > 0 && (
        <div className="chips portal-cats" role="group" aria-label="Categories">
          <button type="button" className={`chip-btn ${!category ? "active" : ""}`} aria-pressed={!category} onClick={() => { setCategory(""); setPage(1); }}>All</button>
          {data.categories.map((value) => (
            <button type="button" key={value} className={`chip-btn ${category === value ? "active" : ""}`} aria-pressed={category === value} onClick={() => { setCategory(value); setPage(1); }}>{value}</button>
          ))}
        </div>
      )}
      {loading && !data ? <Skeleton rows={6} label="Loading products..." /> : error ? <ErrorState message="We couldn't load the products right now." onRetry={reload} /> :
        data.products.length === 0 ? (
          <section className="card"><EmptyState title={search || category ? "No products match" : "No products available"} icon="search">{search ? "Try a shorter word or check the spelling." : "Please check back later."}</EmptyState></section>
        ) : (
          <>
            <p className="muted small" aria-live="polite">{data.total} product{data.total === 1 ? "" : "s"}</p>
            <div className="product-grid">
              {data.products.map((product) => <ProductCard key={product.id} product={product} options={options} onOpen={() => setOpen(product)} />)}
            </div>
            {data.pages > 1 && (
              <div className="pager">
                <span className="muted">Page {data.page} of {data.pages}</span>
                <div className="row-actions">
                  <button className="btn btn-sm" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>Previous</button>
                  <button className="btn btn-sm" disabled={data.page >= data.pages} onClick={() => setPage(data.page + 1)}>Next</button>
                </div>
              </div>
            )}
          </>
        )}
      {open && <ProductDetail product={open} options={options} onClose={() => setOpen(null)} />}
    </>
  );
}

// ------------------------------------------------------------------ cart

export function PortalCart({ api }) {
  const cart = useCart();
  const notify = useToast();
  const [current, setCurrent] = useState({});
  const [checking, setChecking] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [options, setOptions] = useState(null);
  const ids = cart.items.map((item) => item.productId).join(",");

  // Re-reads every product, so the cart shows today's price and availability.
  useEffect(() => {
    let cancelled = false;
    setChecking(true);
    // Only "not found" means unavailable; a temporary error keeps the item.
    Promise.all(cart.items.map((item) => api(`/products/${item.productId}`).then(
      (product) => [item.productId, product],
      (error) => [item.productId, error.status === 404 ? null : { ...item, id: item.productId, unchecked: true }]
    )))
      .then((entries) => {
        if (cancelled) return;
        setCurrent(Object.fromEntries(entries));
        setChecking(false);
      });
    api("/profile").then((profile) => !cancelled && setOptions(profile.options), () => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);

  const lines = cart.items.map((item) => ({ item, product: current[item.productId] }));
  const unavailable = lines.filter(({ product }) => !checking && !product);
  const showPrices = options ? options.showPrices : lines.some(({ product }) => product && product.price !== undefined);
  const total = useMemo(
    () => lines.reduce((sum, { item, product }) => sum + (product && product.price !== undefined ? product.price * Number(item.quantity || 0) : 0), 0),
    [lines]
  );
  const invalid = lines.some(({ item }) => !(Number(item.quantity) > 0));

  async function submit() {
    if (submitting || !cart.items.length || unavailable.length || invalid) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await api("/orders", {
        method: "POST",
        body: {
          requestId: cart.requestId(),
          items: cart.items.map((item) => ({ productId: item.productId, quantity: Number(item.quantity) })),
          note: cart.note.trim() || undefined,
        },
      });
      cart.clear();
      notify("success", "Your order has been received and is awaiting approval.");
      navigate(`/portal/orders/${result.order.id}?placed=1`);
    } catch (requestError) {
      setError(requestError.code === "NETWORK"
        ? "We couldn't confirm that your order was sent. Please check My Orders before sending it again. Sending this same cart again will not create a second order."
        : requestError.message);
      setSubmitting(false);
    }
  }

  if (!cart.items.length) {
    return (
      <>
        <PageHead title="My Cart" />
        <section className="card"><EmptyState title="Your cart is empty" icon="orders">Add products from the shop, then come back here to send your order.</EmptyState>
          <div className="card-body" style={{ display: "flex", justifyContent: "center" }}><Link to="/portal/products" className="btn btn-primary">Shop Products</Link></div>
        </section>
      </>
    );
  }

  return (
    <>
      <PageHead title="My Cart" subtitle="Check the quantities, then send your order." />
      {options && !options.allowOrders && <div className="alert-box warn" style={{ marginBottom: 14 }}>Online ordering is turned off right now. Please contact us to place this order.</div>}
      <div className="portal-cart">
        <section className="card">
          <ul className="cart-lines">
            {lines.map(({ item, product }) => (
              <li key={item.productId} className={!checking && !product ? "unavailable" : ""}>
                <div className="cart-line-info">
                  <strong>{product?.name || item.name}</strong>
                  <span className="muted small">{packText(product || item)}</span>
                  {!checking && !product && <span className="danger-text small">This product is currently unavailable. Please remove it.</span>}
                  {product?.availability === "OUT_OF_STOCK" && <span className="warn-text small">Out of stock: we'll contact you about this item.</span>}
                </div>
                <div className="cart-line-controls">
                  <QuantityInput value={item.quantity} onChange={(value) => cart.setQuantity(item.productId, value)} label={`Quantity of ${item.name}`} />
                  {showPrices && product?.price !== undefined && <span className="cart-line-price">{money(product.price * Number(item.quantity || 0))}<small>{money(product.price)} / {product.unit}</small></span>}
                  <button type="button" className="icon-btn" onClick={() => cart.remove(item.productId)} aria-label={`Remove ${item.name}`}><Icon name="x" /></button>
                </div>
              </li>
            ))}
          </ul>
        </section>
        <aside className="card cart-summary">
          <div className="card-body" style={{ display: "grid", gap: 12 }}>
            <h2>Order summary</h2>
            <div className="cart-summary-row"><span>Products</span><strong>{cart.items.length}</strong></div>
            {showPrices && <div className="cart-summary-row total"><span>Estimated total</span><strong>{checking ? "..." : money(total)}</strong></div>}
            <p className="muted small">Prices and stock are confirmed by us when we approve your order.</p>
            <label className="field">
              <span>Note for us (optional)</span>
              <textarea value={cart.note} onChange={(event) => cart.setNote(event.target.value)} maxLength={1000} placeholder="For example: deliver after 4 pm" />
            </label>
            {error && <div className="alert-box error" role="alert"><Icon name="alert" /> {error}</div>}
            <button className="btn btn-primary btn-lg" onClick={submit} disabled={submitting || checking || unavailable.length > 0 || invalid || (options && !options.allowOrders)}>
              {submitting ? <><span className="spinner spinner-inline" aria-hidden="true" /> Sending order...</> : "Send order"}
            </button>
            <Link to="/portal/products" className="btn btn-ghost">Continue shopping</Link>
          </div>
        </aside>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ orders

const FILTERS = [["", "All"], ["OPEN", "Awaiting approval"], ["APPROVED", "Approved"], ["REJECTED", "Rejected"], ["CANCELLED", "Cancelled"]];

export function PortalOrders({ api }) {
  const initial = new URLSearchParams(window.location.search).get("status") || "";
  const [status, setStatus] = useState(FILTERS.some(([value]) => value === initial) ? initial : "");
  const [page, setPage] = useState(1);
  const { data, loading, error, reload } = useLoad(() => api(`/orders?${new URLSearchParams({ status, page: String(page) })}`), [status, page]);
  return (
    <>
      <PageHead title="My Orders" subtitle="Orders placed online and on WhatsApp." />
      <div className="chips portal-cats" role="group" aria-label="Filter orders">
        {FILTERS.map(([value, text]) => (
          <button type="button" key={value || "all"} className={`chip-btn ${status === value ? "active" : ""}`} aria-pressed={status === value} onClick={() => { setStatus(value); setPage(1); }}>{text}</button>
        ))}
      </div>
      <section className="card">
        {loading && !data ? <Spinner /> : error ? <ErrorState message="We couldn't load your orders right now." onRetry={reload} /> :
          data.orders.length === 0 ? <EmptyState title="No orders here" icon="orders">Orders you place appear here.</EmptyState> : (
            <ul className="portal-list">
              {data.orders.map((order) => (
                <li key={order.id}>
                  <Link to={`/portal/orders/${order.id}`} className="portal-list-row">
                    <span>
                      <strong>{order.orderNumber}</strong>
                      <small>{formatDate(order.createdAt)} · {sourceText(order.source)} · {order.itemCount} product{order.itemCount === 1 ? "" : "s"}</small>
                      <small className="portal-list-items">{order.items.slice(0, 3).map((item) => `${item.productName} × ${item.quantity}`).join(", ")}{order.items.length > 3 ? "…" : ""}</small>
                    </span>
                    <span className="portal-list-end">
                      {order.totalAmount !== undefined && <strong>{money(order.totalAmount)}</strong>}
                      <OrderStatus status={order.status} />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        {data && data.pages > 1 && (
          <div className="pager">
            <span className="muted">Page {data.page} of {data.pages}</span>
            <div className="row-actions">
              <button className="btn btn-sm" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>Previous</button>
              <button className="btn btn-sm" disabled={data.page >= data.pages} onClick={() => setPage(data.page + 1)}>Next</button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

function Timeline({ steps }) {
  return (
    <ol className="timeline">
      {steps.map((step) => (
        <li key={step.key} className={`timeline-step ${step.state}`}>
          <span className="timeline-dot" aria-hidden="true">{step.state === "done" ? <Icon name="check" /> : step.state === "stopped" ? <Icon name="x" /> : null}</span>
          <span>
            <strong>{step.label}</strong>
            <small>{step.at ? formatDateTime(step.at) : step.state === "current" ? "Now" : step.state === "upcoming" ? "Next" : ""}</small>
          </span>
        </li>
      ))}
    </ol>
  );
}

function RequestChange({ api, order, onDone, onClose }) {
  const [kind, setKind] = useState("CANCEL");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    setBusy(true);
    setError("");
    try {
      await api(`/orders/${order.id}/cancel-request`, { method: "POST", body: { kind, message: message.trim() || undefined } });
      onDone();
    } catch (requestError) {
      setError(requestError.message);
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Cancel or change this order"
      subtitle={order.orderNumber}
      onClose={onClose}
      footer={<><button className="btn" onClick={onClose} disabled={busy}>Back</button><button className="btn btn-primary" onClick={submit} disabled={busy || (kind === "CHANGE" && !message.trim())}>{busy ? "Sending..." : "Send request"}</button></>}
    >
      <div style={{ display: "grid", gap: 12 }}>
        <p className="muted">We'll look at your request and get back to you. The order stays as it is until we do.</p>
        <label className="check"><input type="radio" name="request-kind" checked={kind === "CANCEL"} onChange={() => setKind("CANCEL")} /> Please cancel this order</label>
        <label className="check"><input type="radio" name="request-kind" checked={kind === "CHANGE"} onChange={() => setKind("CHANGE")} /> I'd like to change something</label>
        <label className="field">
          <span>{kind === "CHANGE" ? "What would you like to change?" : "Reason (optional)"}</span>
          <textarea value={message} onChange={(event) => setMessage(event.target.value)} maxLength={1000} />
        </label>
        {error && <div className="alert-box error" role="alert">{error}</div>}
      </div>
    </Modal>
  );
}

export function PortalOrderDetail({ api, id }) {
  const { data: order, loading, error, reload } = useLoad(() => api(`/orders/${id}`), [id]);
  const [requesting, setRequesting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const notify = useToast();
  // "Thank you" is shown once, right after ordering; the address is cleaned
  // so a reload shows the order's current status instead.
  const [justPlaced] = useState(() => new URLSearchParams(window.location.search).get("placed") === "1");
  useEffect(() => {
    if (justPlaced) window.history.replaceState(null, "", window.location.pathname);
  }, [justPlaced]);

  async function download() {
    setDownloading(true);
    try {
      await saveInvoice(api, order.id, order.invoiceNumber || order.orderNumber);
      reload();
    } catch (requestError) {
      notify("error", requestError.message || "We couldn't download the invoice right now.");
    } finally {
      setDownloading(false);
    }
  }

  if (loading && !order) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  const request = order.request;
  const placed = justPlaced && ["PENDING_APPROVAL", "NEEDS_CLARIFICATION", "ON_HOLD"].includes(order.status);
  return (
    <>
      <Link to="/portal/orders" className="portal-back"><Icon name="chevronLeft" /> My Orders</Link>
      <PageHead
        title={`Order ${order.orderNumber}`}
        subtitle={`${formatDateTime(order.createdAt)} · ${sourceText(order.source)}`}
        action={<OrderStatus status={order.status} />}
      />
      {placed && <div className="alert-box ok" role="status" style={{ marginBottom: 14 }}><Icon name="check" /> Thank you. Your order has been received and is awaiting approval.</div>}
      {order.statusMessage && !placed && <div className={`alert-box ${["REJECTED", "CANCELLED"].includes(order.status) ? "error" : order.status === "APPROVED" ? "ok" : "warn"}`} style={{ marginBottom: 14 }}>{order.statusMessage}{order.rejectionReason ? ` Reason: ${order.rejectionReason}` : ""}</div>}
      <div className="portal-grid-2 order-layout">
        <section className="card">
          <div className="card-head"><h2>Products</h2></div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Product</th><th className="num">Quantity</th>{order.totalAmount !== undefined && <><th className="num">Price</th><th className="num">Amount</th></>}</tr></thead>
              <tbody>
                {order.items.map((item, index) => (
                  <tr key={index}>
                    <td>{item.productName}</td>
                    <td className="num nowrap">{item.quantity} {item.unit}</td>
                    {order.totalAmount !== undefined && <><td className="num">{money(item.unitPrice)}</td><td className="num">{money(item.subtotal)}</td></>}
                  </tr>
                ))}
                {order.totalAmount !== undefined && <tr><td colSpan="3" className="num"><strong>Total</strong></td><td className="num"><strong>{money(order.totalAmount)}</strong></td></tr>}
              </tbody>
            </table>
          </div>
          {order.customerNote && <div className="card-body"><span className="muted small">Your note:</span> {order.customerNote}</div>}
        </section>
        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <section className="card">
            <div className="card-head"><h2>Progress</h2></div>
            <div className="card-body"><Timeline steps={order.timeline} /></div>
          </section>
          {(order.invoiceAvailable || order.paymentStatus) && (
            <section className="card">
              <div className="card-body" style={{ display: "grid", gap: 10 }}>
                {order.paymentStatus && <div className="cart-summary-row"><span>Payment</span><strong>{{ UNPAID: "Not paid yet", PARTIAL: "Partly paid", PAID: "Paid", REFUNDED: "Refunded" }[order.paymentStatus] || order.paymentStatus}</strong></div>}
                {order.dueDate && order.paymentStatus !== "PAID" && <div className="cart-summary-row"><span>Payment due</span><strong>{formatDate(order.dueDate)}</strong></div>}
                {order.invoiceAvailable && <button className="btn btn-primary" onClick={download} disabled={downloading}><Icon name="download" /> {downloading ? "Preparing..." : "Download invoice"}</button>}
              </div>
            </section>
          )}
          {request && (
            <div className={`alert-box ${request.status === "OPEN" ? "warn" : "ok"}`}>
              {request.status === "OPEN"
                ? `You asked us to ${request.kind === "CANCEL" ? "cancel" : "change"} this order. We'll get back to you soon.`
                : request.status === "DECLINED"
                  ? "We looked at your request and couldn't make that change. Please contact us if you have questions."
                  : "We have dealt with your request."}
            </div>
          )}
          {order.canRequestChange && <button className="btn" onClick={() => setRequesting(true)}>Cancel or change this order</button>}
        </div>
      </div>
      {requesting && (
        <RequestChange
          api={api}
          order={order}
          onClose={() => setRequesting(false)}
          onDone={() => { setRequesting(false); notify("success", "Your request has been sent."); reload(); }}
        />
      )}
    </>
  );
}

// ------------------------------------------------------------------ invoices

async function saveInvoice(api, orderId, name) {
  const blob = await api(`/invoices/${orderId}/download`, { raw: true });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = blob.filename || `${name}.pdf`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PortalInvoices({ api }) {
  const { data, loading, error, reload } = useLoad(() => api("/invoices"), []);
  const [downloading, setDownloading] = useState("");
  const notify = useToast();
  async function download(invoice) {
    setDownloading(invoice.orderId);
    try {
      await saveInvoice(api, invoice.orderId, invoice.invoiceNumber || `invoice-${invoice.orderNumber}`);
      reload();
    } catch (requestError) {
      notify("error", requestError.message || "We couldn't download the invoice right now.");
    } finally {
      setDownloading("");
    }
  }
  return (
    <>
      <PageHead title="Invoices" subtitle="Invoices for your approved orders." />
      <section className="card">
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error.includes("aren't available") ? error : "We couldn't load your invoices right now."} onRetry={reload} /> :
          data.length === 0 ? <EmptyState title="No invoices yet" icon="file">An invoice is available once we approve an order.</EmptyState> : (
            <ul className="portal-list">
              {data.map((invoice) => (
                <li key={invoice.orderId} className="portal-list-row static">
                  <span>
                    <strong>{invoice.invoiceNumber || "Invoice ready"}</strong>
                    <small>Order <Link to={`/portal/orders/${invoice.orderId}`}>{invoice.orderNumber}</Link> · approved {formatDate(invoice.approvedAt)}{invoice.issuedAt ? ` · issued ${formatDate(invoice.issuedAt)}` : ""}</small>
                  </span>
                  <span className="portal-list-end">
                    {invoice.totalAmount !== undefined && <strong>{money(invoice.totalAmount)}</strong>}
                    <button className="btn btn-sm" onClick={() => download(invoice)} disabled={downloading === invoice.orderId}><Icon name="download" /> {downloading === invoice.orderId ? "Preparing..." : "Download PDF"}</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
      </section>
    </>
  );
}

// ------------------------------------------------------------------ account

const METHOD = { CASH: "Cash", UPI: "UPI", BANK_TRANSFER: "Bank transfer", CHEQUE: "Cheque", OTHER: "Other" };

export function PortalAccount({ api, onSignOut }) {
  const profile = useLoad(() => api("/profile"), []);
  const showCredit = profile.data?.options?.showCredit;
  const summary = useLoad(() => (showCredit ? api("/account-summary") : Promise.resolve(null)), [showCredit]);
  if (profile.loading && !profile.data) return <Spinner />;
  if (profile.error) return <ErrorState message="We couldn't load your account right now." onRetry={profile.reload} />;
  const { customer, account, business } = profile.data;
  const credit = summary.data;
  return (
    <>
      <PageHead title="My Account" />
      <div className="portal-grid-2">
        <section className="card">
          <div className="card-head"><h2>Your details</h2></div>
          <div className="card-body">
            <dl className="kv">
              <div><dt>Business name</dt><dd>{customer.name || "-"}</dd></div>
              <div><dt>WhatsApp number</dt><dd>{customer.whatsappPhone}</dd></div>
              <div><dt>Sign-in email</dt><dd>{account.email || "-"}</dd></div>
              <div><dt>Customer since</dt><dd>{formatDate(customer.customerSince)}</dd></div>
              {customer.paymentTermsDays !== undefined && <div><dt>Payment terms</dt><dd>{customer.paymentTermsDays} days</dd></div>}
            </dl>
          </div>
          <div className="card-body">
            <p className="muted small">To change your details or password, contact us and we'll update them for you.</p>
            <button className="btn" onClick={onSignOut} style={{ marginTop: 10 }}><Icon name="logout" /> Sign out</button>
          </div>
        </section>
        <section className="card">
          <div className="card-head"><h2>Contact {business.name}</h2></div>
          <div className="card-body">
            <dl className="kv">
              {business.phone && <div><dt>Phone</dt><dd><a href={`tel:${business.phone}`}>{business.phone}</a></dd></div>}
              {business.email && <div><dt>Email</dt><dd><a href={`mailto:${business.email}`}>{business.email}</a></dd></div>}
              {business.address && <div><dt>Address</dt><dd>{business.address}</dd></div>}
              {!business.phone && !business.email && !business.address && <div><dd className="muted">Contact details are not available.</dd></div>}
            </dl>
          </div>
        </section>
      </div>
      {showCredit && (
        <section className="card" style={{ marginTop: 16 }}>
          <div className="card-head"><h2>Balance and payments</h2></div>
          {summary.loading && !credit ? <Spinner rows={3} /> : summary.error ? <ErrorState message="We couldn't load your balance right now." onRetry={summary.reload} /> : credit && (
            <>
              <div className="card-body">
                <div className="portal-stats inline">
                  <div className={`portal-stat ${credit.isOverdue ? "alert" : ""}`}><span>Amount you owe</span><strong>{money(credit.outstandingAmount)}</strong>{credit.overdueAmount > 0 && <small>{money(credit.overdueAmount)} overdue</small>}</div>
                  {credit.creditEnabled && <div className="portal-stat"><span>Credit limit</span><strong>{money(credit.creditLimit)}</strong></div>}
                  {credit.creditEnabled && <div className="portal-stat"><span>Credit available</span><strong>{money(credit.availableCredit)}</strong></div>}
                  {credit.nextDueDate && <div className="portal-stat"><span>Next payment due</span><strong>{formatDate(credit.nextDueDate)}</strong></div>}
                </div>
              </div>
              <div className="card-body">
                <h3 className="small muted" style={{ marginBottom: 8 }}>PAYMENTS WE HAVE RECORDED</h3>
                {credit.payments.length === 0 ? <p className="muted">No payments recorded yet.</p> : (
                  <ul className="portal-list">
                    {credit.payments.map((payment, index) => (
                      <li key={index} className="portal-list-row static">
                        <span><strong>{money(payment.amount)}</strong><small>{formatDate(payment.date)} · {METHOD[payment.method] || payment.method}{payment.reference ? ` · ${payment.reference}` : ""}</small></span>
                        {payment.reversed && <span className="muted small">Reversed</span>}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="muted small" style={{ marginTop: 10 }}>Paid recently? It appears here once we have recorded it.</p>
              </div>
            </>
          )}
        </section>
      )}
    </>
  );
}
