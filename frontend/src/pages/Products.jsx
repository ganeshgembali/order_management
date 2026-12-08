import { useMemo, useState } from "react";
import { EmptyState, ErrorState, Field, Icon, Modal, Spinner, StatusBadge, formatMoney, useLoad, useToast } from "../components/ui.jsx";

const EMPTY = { name: "", productCode: "", brand: "", category: "", unit: "", packSize: "", price: "", stock: "", reorderLevel: "0", aliases: [], isActive: true };

const SEARCH_HELP = {
  READY: "Customers can find this product by name and by meaning.",
  UPDATING: "Customers can already find it by name. Search by meaning is being updated.",
  FAILED: "Customers can find it by name. Search by meaning will be retried automatically.",
  NOT_LISTED: "Hidden from customers because it is not available for ordering.",
};

// Other names customers use for a product, edited as removable chips.
function AliasEditor({ value, onChange, disabled }) {
  const [draft, setDraft] = useState("");
  function add() {
    const parts = draft.split(",").map((entry) => entry.replace(/\s+/g, " ").trim()).filter(Boolean);
    if (!parts.length) return;
    const existing = new Set(value.map((entry) => entry.toLowerCase()));
    onChange([...value, ...parts.filter((entry) => !existing.has(entry.toLowerCase()))].slice(0, 30));
    setDraft("");
  }
  return (
    <div className="field">
      <span>Other names customers use</span>
      {value.length > 0 && (
        <div className="chips" aria-label="Other names">
          {value.map((alias) => (
            <span className="chip" key={alias}>
              <span title={alias}>{alias}</span>
              <button type="button" onClick={() => onChange(value.filter((entry) => entry !== alias))} aria-label={`Remove ${alias}`} disabled={disabled}><Icon name="x" /></button>
            </span>
          ))}
        </div>
      )}
      <div className="chip-input">
        <input
          value={draft}
          maxLength={80}
          placeholder="For example: chawal, basmati 25kg"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === ",") { event.preventDefault(); add(); } }}
          onBlur={add}
          disabled={disabled}
          aria-label="Add another name"
        />
        <button type="button" className="btn" onClick={add} disabled={disabled || !draft.trim()}>Add</button>
      </div>
      <small>Names, local-language words or short forms customers write on WhatsApp. Press Enter to add each one.</small>
    </div>
  );
}

function ProductForm({ api, product, onClose, onDone }) {
  const [form, setForm] = useState(
    product
      ? {
          name: product.name, productCode: product.productCode || "", brand: product.brand || "", category: product.category || "",
          unit: product.unit, packSize: product.packSize ?? "", price: product.price ?? "", stock: product.stock ?? "",
          reorderLevel: product.reorderLevel ?? 0, aliases: [...(product.aliases || [])], isActive: product.isActive !== false,
        }
      : EMPTY
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notify = useToast();
  const set = (field) => (event) => setForm({ ...form, [field]: event.target.value });

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const body = {
      name: form.name.trim(), productCode: form.productCode.trim() || undefined, brand: form.brand.trim(), category: form.category.trim(),
      unit: form.unit.trim(), packSize: form.packSize === "" ? null : Number(form.packSize), price: Number(form.price),
      stock: Number(form.stock), reorderLevel: Number(form.reorderLevel || 0), isActive: form.isActive,
      aliases: form.aliases,
    };
    try {
      await api(product ? `/api/admin/products/${product._id}` : "/api/admin/products", { method: product ? "PUT" : "POST", body });
      notify("success", product ? "Product updated." : "Product added.");
      onDone();
    } catch (requestError) {
      setError(requestError.message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title={product ? `Edit ${product.name}` : "Add product"}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" form="product-form" disabled={busy}>{busy ? "Saving..." : "Save product"}</button>
        </>
      }
    >
      <form id="product-form" onSubmit={submit} className="modal-body" style={{ padding: 0 }}>
        <div className="form-grid">
          <Field label="Product name"><input value={form.name} onChange={set("name")} required /></Field>
          <Field label="Product Code" hint="Your own code, for example RICE-BAS-25"><input value={form.productCode} onChange={set("productCode")} /></Field>
          <Field label="Brand"><input value={form.brand} onChange={set("brand")} /></Field>
          <Field label="Category"><input value={form.category} onChange={set("category")} /></Field>
          <Field label="Unit" hint="For example bag, box, tin, bottle"><input value={form.unit} onChange={set("unit")} required /></Field>
          <Field label="Pack size" hint="Optional, for example 25 for a 25 kg bag"><input type="number" min="0" step="any" value={form.packSize} onChange={set("packSize")} /></Field>
          <Field label="Price per unit (INR)"><input type="number" min="0" step="0.01" value={form.price} onChange={set("price")} required /></Field>
          <Field label="Stock Available"><input type="number" min="0" step="any" value={form.stock} onChange={set("stock")} required /></Field>
          <Field label="Low-stock Alert Level" hint="You are alerted when stock falls to this number"><input type="number" min="0" step="any" value={form.reorderLevel} onChange={set("reorderLevel")} /></Field>
        </div>
        {product?.brandWarning && form.brand === (product.brand || "") && (
          <div className="alert-box warn"><Icon name="info" /> The brand "{product.brand}" does not appear in the product name or other names. Customers who write a different brand for this product will be asked to choose. Check that the brand is correct.</div>
        )}
        <AliasEditor value={form.aliases} onChange={(aliases) => setForm({ ...form, aliases })} disabled={busy} />
        <label className="check">
          <input type="checkbox" checked={form.isActive} onChange={(event) => setForm({ ...form, isActive: event.target.checked })} />
          Available for ordering
        </label>
        {!form.isActive && <p className="muted small">Customers who ask for this product are told it is not available for ordering right now.</p>}
        {error && <div className="alert-box error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

export default function Products({ api, refreshKey, onChanged }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/products"), [refreshKey]);
  const [search, setSearch] = useState("");
  const [stockFilter, setStockFilter] = useState("");
  const [category, setCategory] = useState("");
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 20;
  const [editing, setEditing] = useState(null);
  const notify = useToast();

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data || []).filter(
      (product) =>
        (!term || [product.name, product.productCode, product.brand, product.category].some((value) => (value || "").toLowerCase().includes(term))) &&
        (!category || product.category === category) &&
        (!stockFilter ||
          (stockFilter === "low" && product.stock <= Number(product.reorderLevel || 0)) ||
          (stockFilter === "inactive" && !product.isActive) ||
          (stockFilter === "search" && ["UPDATING", "FAILED"].includes(product.searchStatus)))
    );
  }, [data, search, stockFilter, category]);
  const categories = useMemo(() => [...new Set((data || []).map((product) => product.category).filter(Boolean))].sort(), [data]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const visible = rows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const [refreshing, setRefreshing] = useState("");
  async function refreshSearch(product) {
    setRefreshing(product ? product._id : "all");
    try {
      if (product) {
        await api(`/api/admin/products/${product._id}/reindex`, { method: "POST" });
        notify("success", `Product search refreshed for ${product.name}.`);
      } else {
        const { results = [] } = await api("/api/admin/products/reindex", { method: "POST" });
        const failed = results.filter((entry) => entry.status === "FAILED" || entry.error).length;
        notify(failed ? "info" : "success", failed
          ? `Product search refreshed. ${failed} product${failed === 1 ? "" : "s"} will be retried automatically.`
          : "Product search refreshed for all products.");
      }
      reload();
    } catch (requestError) {
      notify("error", requestError.message);
    } finally {
      setRefreshing("");
    }
  }
  const searchCounts = useMemo(() => {
    const counts = { READY: 0, UPDATING: 0, FAILED: 0, active: 0 };
    for (const product of data || []) {
      if (product.isActive === false) continue;
      counts.active += 1;
      counts[product.searchStatus] = (counts[product.searchStatus] || 0) + 1;
    }
    return counts;
  }, [data]);

  return (
    <>
      <div className="toolbar filters">
        <div className="search"><Icon name="search" /><input type="search" placeholder="Search name, code, brand or category" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} aria-label="Search products" /></div>
        <select value={category} onChange={(event) => { setCategory(event.target.value); setPage(1); }} aria-label="Filter by category">
          <option value="">All categories</option>
          {categories.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <select value={stockFilter} onChange={(event) => { setStockFilter(event.target.value); setPage(1); }} aria-label="Filter products">
          <option value="">All products</option>
          <option value="low">Low stock</option>
          <option value="inactive">Not available for ordering</option>
          <option value="search">Product search updating</option>
        </select>
        <span className="spacer" />
        <button className="btn" onClick={() => refreshSearch(null)} disabled={Boolean(refreshing) || !data?.length}>
          <Icon name="refresh" /> {refreshing === "all" ? "Refreshing..." : "Refresh Product Search"}
        </button>
        <button className="btn btn-primary" onClick={() => setEditing({})}><Icon name="plus" /> Add product</button>
      </div>
      {data && searchCounts.active > 0 && (
        <div className={`alert-box ${searchCounts.READY === searchCounts.active ? "ok" : "warn"}`} role="status" style={{ marginBottom: 14 }}>
          <Icon name={searchCounts.READY === searchCounts.active ? "check" : "info"} />
          <span>
            <strong>Product Search Status:</strong> {searchCounts.READY} of {searchCounts.active} available products are fully ready.
            {searchCounts.READY < searchCounts.active && " Customers can still find every available product by name while the rest update. Updates are retried automatically."}
          </span>
        </div>
      )}
      <section className="card">
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          rows.length === 0 ? <EmptyState title={data?.length ? "No products match" : "No products yet"}>{data?.length ? "Try clearing the search or filter." : "Add your first product so customers can order it on WhatsApp."}</EmptyState> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Product Code</th><th>Product</th><th>Brand</th><th>Category</th><th>Unit</th><th className="num">Pack</th><th className="num">Price</th><th className="num">Stock Available</th><th className="num">Low-stock Alert Level</th><th>Status</th><th>Product Search Status</th><th /></tr></thead>
                <tbody>
                  {visible.map((product) => {
                    const low = product.stock <= Number(product.reorderLevel || 0);
                    return (
                      <tr key={product._id}>
                        <td className="nowrap">{product.productCode || "-"}</td>
                        <td className="product-cell">{product.name}{product.aliases?.length > 0 && <div className="muted small alias-line" title={product.aliases.join(", ")}>Also called: {product.aliases.slice(0, 3).join(", ")}{product.aliases.length > 3 ? ` +${product.aliases.length - 3}` : ""}</div>}</td>
                        <td>{product.brand || "-"}</td>
                        <td>{product.category || "-"}</td>
                        <td>{product.unit}</td>
                        <td className="num">{product.packSize ?? "-"}</td>
                        <td className="num">{formatMoney(product.price)}</td>
                        <td className={`num ${low ? "danger-text" : ""}`}>{product.stock}{low && <div className="small">low</div>}</td>
                        <td className="num">{product.reorderLevel ?? 0}</td>
                        <td>{product.isActive ? <StatusBadge status="ACTIVE" text="Available" /> : <StatusBadge status="INACTIVE" />}</td>
                        <td><span title={SEARCH_HELP[product.searchStatus] || ""}>{product.searchStatus && product.searchStatus !== "NOT_LISTED" ? <StatusBadge status={product.searchStatus === "FAILED" ? "UPDATING" : product.searchStatus} text={product.searchStatus === "READY" ? "Ready" : product.searchStatus === "FAILED" ? "Retrying" : "Updating"} /> : <span className="muted">-</span>}</span></td>
                        <td>
                          <div className="row-actions">
                            <button className="btn btn-sm" onClick={() => setEditing(product)}>Edit</button>
                            {product.isActive && <button className="btn btn-sm" onClick={() => refreshSearch(product)} disabled={Boolean(refreshing)} title="Refresh Product Search">{refreshing === product._id ? "Refreshing..." : "Refresh search"}</button>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="pager">
                <span className="muted">Showing {(currentPage - 1) * PAGE_SIZE + 1}-{Math.min(currentPage * PAGE_SIZE, rows.length)} of {rows.length}</span>
                <div className="row-actions">
                  <button className="btn btn-sm" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>Previous</button>
                  <span>Page {currentPage} of {pages}</span>
                  <button className="btn btn-sm" disabled={currentPage >= pages} onClick={() => setPage(currentPage + 1)}>Next</button>
                </div>
              </div>
            </div>
          )}
      </section>
      {editing && (
        <ProductForm
          api={api}
          product={editing._id ? editing : null}
          onClose={() => setEditing(null)}
          onDone={() => { setEditing(null); reload(); onChanged(); }}
        />
      )}
    </>
  );
}
