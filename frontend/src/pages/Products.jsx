import { useMemo, useState } from "react";
import { EmptyState, ErrorState, Field, Icon, Modal, Spinner, StatusBadge, formatMoney, useLoad, useToast } from "../components/ui.jsx";

const EMPTY = { name: "", productCode: "", brand: "", category: "", unit: "", packSize: "", price: "", stock: "", reorderLevel: "0", aliases: "", isActive: true };

function ProductForm({ api, product, onClose, onDone }) {
  const [form, setForm] = useState(
    product
      ? {
          name: product.name, productCode: product.productCode || "", brand: product.brand || "", category: product.category || "",
          unit: product.unit, packSize: product.packSize ?? "", price: product.price ?? "", stock: product.stock ?? "",
          reorderLevel: product.reorderLevel ?? 0, aliases: (product.aliases || []).join(", "), isActive: product.isActive !== false,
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
      aliases: form.aliases.split(",").map((value) => value.trim()).filter(Boolean),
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
          <Field label="Product code"><input value={form.productCode} onChange={set("productCode")} /></Field>
          <Field label="Brand"><input value={form.brand} onChange={set("brand")} /></Field>
          <Field label="Category"><input value={form.category} onChange={set("category")} /></Field>
          <Field label="Unit" hint="For example bag, box, tin, bottle"><input value={form.unit} onChange={set("unit")} required /></Field>
          <Field label="Pack size"><input type="number" min="0" step="any" value={form.packSize} onChange={set("packSize")} /></Field>
          <Field label="Price per unit (INR)"><input type="number" min="0" step="0.01" value={form.price} onChange={set("price")} required /></Field>
          <Field label="Stock"><input type="number" min="0" step="any" value={form.stock} onChange={set("stock")} required /></Field>
          <Field label="Reorder level"><input type="number" min="0" step="any" value={form.reorderLevel} onChange={set("reorderLevel")} /></Field>
        </div>
        <Field label="Aliases" hint="Comma separated names customers may use, in any language">
          <input value={form.aliases} onChange={set("aliases")} />
        </Field>
        <label className="check">
          <input type="checkbox" checked={form.isActive} onChange={(event) => setForm({ ...form, isActive: event.target.checked })} />
          Active (available for ordering)
        </label>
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
          (stockFilter === "inactive" && !product.isActive))
    );
  }, [data, search, stockFilter, category]);
  const categories = useMemo(() => [...new Set((data || []).map((product) => product.category).filter(Boolean))].sort(), [data]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const visible = rows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  async function reindex(product) {
    try {
      await api(`/api/admin/products/${product._id}/reindex`, { method: "POST" });
      notify("success", `${product.name} re-indexed for search.`);
      reload();
    } catch (requestError) {
      notify("error", requestError.message);
    }
  }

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
          <option value="inactive">Inactive</option>
        </select>
        <span className="spacer" />
        <button className="btn btn-primary" onClick={() => setEditing({})}><Icon name="plus" /> Add product</button>
      </div>
      <section className="card">
        {loading && !data ? <Spinner /> : error ? <ErrorState message={error} onRetry={reload} /> :
          rows.length === 0 ? <EmptyState title={data?.length ? "No products match" : "No products yet"}>{data?.length ? "Try clearing the search or filter." : "Add a product, or import the sample catalogue (npm run import:sample-catalogue)."}</EmptyState> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Code</th><th>Product</th><th>Brand</th><th>Category</th><th>Unit</th><th className="num">Pack</th><th className="num">Price</th><th className="num">Stock</th><th className="num">Reorder</th><th>State</th><th /></tr></thead>
                <tbody>
                  {visible.map((product) => {
                    const low = product.stock <= Number(product.reorderLevel || 0);
                    return (
                      <tr key={product._id}>
                        <td className="nowrap">{product.productCode || "-"}</td>
                        <td>{product.name}</td>
                        <td>{product.brand || "-"}</td>
                        <td>{product.category || "-"}</td>
                        <td>{product.unit}</td>
                        <td className="num">{product.packSize ?? "-"}</td>
                        <td className="num">{formatMoney(product.price)}</td>
                        <td className={`num ${low ? "danger-text" : ""}`}>{product.stock}{low && <div className="small">low</div>}</td>
                        <td className="num">{product.reorderLevel ?? 0}</td>
                        <td><StatusBadge status={product.isActive ? "ACTIVE" : "BLOCKED"} text={product.isActive ? "Active" : "Inactive"} />
                          {product.isActive && product.embeddingStatus && product.embeddingStatus !== "READY" && <div className="muted small">search index {product.embeddingStatus.toLowerCase()}</div>}</td>
                        <td>
                          <div className="row-actions">
                            <button className="btn btn-sm" onClick={() => setEditing(product)}>Edit</button>
                            <button className="btn btn-sm" onClick={() => reindex(product)}>Reindex</button>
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
