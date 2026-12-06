import { useEffect, useState } from "react";
import "./App.css";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "http://localhost:5000";

function App() {
  const [token, setToken] = useState(
    () => sessionStorage.getItem("adminApiToken") || ""
  );
  const [apiToken, setApiToken] = useState(
    () => sessionStorage.getItem("adminApiToken") || ""
  );
  const [authAttempt, setAuthAttempt] = useState(0);
  const [tab, setTab] = useState("dashboard");
  const [dashboard, setDashboard] = useState(null);
  const [products, setProducts] = useState([]);
  const [orders, setOrders] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [productForm, setProductForm] = useState({
    name: "",
    productCode: "",
    brand: "",
    category: "",
    unit: "box",
    packSize: "",
    price: "",
    stock: "",
    aliases: "",
  });

  function headers() {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiToken}`,
    };
  }

  async function api(path, options = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: options.headers || headers(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error || `Request failed with HTTP ${response.status}`);
    }
    return body;
  }

  async function loadDashboard() {
    setLoading(true);
    setError("");
    try {
      const [summary, productList, orderList, customerList] = await Promise.all([
        api("/api/admin/dashboard"),
        api("/api/admin/products"),
        api("/api/admin/orders"),
        api("/api/admin/customers"),
      ]);
      setDashboard(summary);
      setProducts(productList);
      setOrders(orderList);
      setCustomers(customerList);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (apiToken) loadDashboard();
  }, [apiToken, authAttempt]);

  function saveToken(event) {
    event.preventDefault();
    const submittedToken = token.trim();
    sessionStorage.setItem("adminApiToken", submittedToken);
    setToken(submittedToken);
    setApiToken(submittedToken);
    setAuthAttempt((attempt) => attempt + 1);
  }

  async function createProduct(event) {
    event.preventDefault();
    setError("");
    try {
      await api("/api/admin/products", {
        method: "POST",
        body: JSON.stringify({
          ...productForm,
          packSize: productForm.packSize ? Number(productForm.packSize) : null,
          price: Number(productForm.price),
          stock: Number(productForm.stock),
          aliases: productForm.aliases
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        }),
      });
      setProductForm({
        name: "",
        productCode: "",
        brand: "",
        category: "",
        unit: "box",
        packSize: "",
        price: "",
        stock: "",
        aliases: "",
      });
      await loadDashboard();
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  async function reindexProduct(productId) {
    setError("");
    try {
      await api(`/api/admin/products/${productId}/reindex`, { method: "POST" });
      await loadDashboard();
    } catch (requestError) {
      setError(requestError.message);
    }

    async function editProduct(product) {
      const priceText = window.prompt("Price", String(product.price ?? ""));
      if (priceText === null) return;
      const stockText = window.prompt("Stock", String(product.stock ?? ""));
      if (stockText === null) return;
      setError("");
      try {
        await api(`/api/admin/products/${product._id}`, {
          method: "PUT",
          body: JSON.stringify({
            price: Number(priceText),
            stock: Number(stockText),
          }),
        });
        await loadDashboard();
      } catch (requestError) {
        setError(requestError.message);
      }
    }
  }

  async function updateOrder(orderId, action, rejectionReason) {
    setError("");
    try {
      await api(`/api/admin/orders/${orderId}/${action}`, {
        method: "POST",
        body: JSON.stringify(
          action === "reject"
            ? { rejectionReason: rejectionReason || "Rejected by admin" }
            : { approvedBy: "Dashboard Admin" }
        ),
      });
      await loadDashboard();
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  async function updateCredit(customerId) {
    const customer = customers.find((item) => item._id === customerId);
    if (!customer) return;
    const creditLimit = window.prompt(
      "Credit limit",
      String(customer.creditLimit || 0)
    );
    if (creditLimit === null) return;
    setError("");
    try {
      await api(`/api/admin/customers/${customerId}/credit`, {
        method: "PUT",
        body: JSON.stringify({
          creditLimit: Number(creditLimit),
          outstandingAmount: Number(customer.outstandingAmount || 0),
        }),
      });
      await loadDashboard();
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  if (!apiToken) {
    return (
      <main className="login-page">
        <form className="login-card" onSubmit={saveToken}>
          <p className="eyebrow">ADMIN ACCESS</p>
          <h1>Order Management</h1>
          <label>
            Admin API token
            <input
              type="password"
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                setError("");
              }}
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button type="submit">Open dashboard</button>
        </form>
      </main>
    );
  }

  return (
    <main className="dashboard">
      <aside className="sidebar">
        <div className="brand">OM</div>
        <nav>
          {["dashboard", "orders", "products", "customers"].map((name) => (
            <button
              key={name}
              className={tab === name ? "active" : ""}
              onClick={() => setTab(name)}
            >
              {name[0].toUpperCase() + name.slice(1)}
            </button>
          ))}
        </nav>
        <button
          className="logout"
          onClick={() => {
            sessionStorage.removeItem("adminApiToken");
            setToken("");
            setApiToken("");
            setError("");
          }}
        >
          Sign out
        </button>
      </aside>

      <section className="content">
        <header>
          <div>
            <p className="eyebrow">WHOLESALE OPERATIONS</p>
            <h1>{tab[0].toUpperCase() + tab.slice(1)}</h1>
          </div>
          {loading && <span>Loading...</span>}
        </header>
        {error && <p className="error-banner">{error}</p>}

        {tab === "dashboard" && dashboard && (
          <>
            <div className="metrics">
              <article><span>Total orders</span><strong>{dashboard.totalOrders}</strong></article>
              <article><span>Pending approvals</span><strong>{dashboard.pendingApprovals}</strong></article>
              <article><span>Approved</span><strong>{dashboard.approvedOrders}</strong></article>
              <article><span>On hold</span><strong>{dashboard.heldOrders}</strong></article>
              <article><span>Customers</span><strong>{dashboard.totalCustomers}</strong></article>
            </div>
            <h2>Recent orders</h2>
            <OrderTable orders={dashboard.recentOrders} onAction={updateOrder} />
            <h2>Recent messages</h2>
            <div className="message-list">
              {dashboard.recentMessages.map((message) => (
                <article key={message._id}>
                  <strong>{message.direction}</strong>
                  <span>{message.text || message.type}</span>
                  <time>{new Date(message.createdAt).toLocaleString()}</time>
                </article>
              ))}
            </div>
          </>
        )}

        {tab === "orders" && (
          <>
            <h2>All orders</h2>
            <OrderTable orders={orders} onAction={updateOrder} />
          </>
        )}

        {tab === "products" && (
          <>
            <form className="product-form" onSubmit={createProduct}>
              {[
                ["name", "Product name"],
                ["productCode", "Product code"],
                ["brand", "Brand"],
                ["category", "Category"],
                ["unit", "Unit"],
                ["packSize", "Pack size"],
                ["price", "Price"],
                ["stock", "Stock"],
                ["aliases", "Aliases (comma separated)"],
              ].map(([field, label]) => (
                <label key={field}>
                  {label}
                  <input
                    value={productForm[field]}
                    type={["packSize", "price", "stock"].includes(field) ? "number" : "text"}
                    onChange={(event) =>
                      setProductForm({
                        ...productForm,
                        [field]: event.target.value,
                      })
                    }
                    required={!["brand", "category", "packSize", "aliases"].includes(field)}
                  />
                </label>
              ))}
              <button type="submit">Add product</button>
            </form>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Product</th><th>Code</th><th>Price</th><th>Stock</th><th>Status</th><th>Actions</th></tr>
                </thead>
                <tbody>
                  {products.map((product) => (
                    <tr key={product._id}>
                      <td>{product.name}</td>
                      <td>{product.productCode || product.sku || "-"}</td>
                      <td>{product.price}</td>
                      <td>{product.stock}</td>
                      <td>{product.isActive ? "Active" : "Inactive"}</td>
                      <td>
                        <button onClick={() => editProduct(product)}>Edit</button>
                        <button onClick={() => reindexProduct(product._id)}>Reindex</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {tab === "customers" && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Name</th><th>WhatsApp</th><th>Status</th><th>Credit limit</th><th>Outstanding</th><th>Actions</th></tr>
              </thead>
              <tbody>
                {customers.map((customer) => (
                  <tr key={customer._id}>
                    <td>{customer.name || "-"}</td>
                    <td>{customer.whatsappPhone}</td>
                    <td>{customer.registrationStatus}</td>
                    <td>{customer.creditLimit}</td>
                    <td>{customer.outstandingAmount}</td>
                    <td><button onClick={() => updateCredit(customer._id)}>Edit credit</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}

function OrderTable({ orders, onAction }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>Order</th><th>Customer</th><th>Status</th><th>Total</th><th>Items</th><th>Actions</th></tr>
        </thead>
        <tbody>
          {(orders || []).map((order) => (
            <tr key={order._id}>
              <td>{order.orderNumber}</td>
              <td>{order.customerId?.name || order.customerId?.whatsappPhone || "-"}</td>
              <td>{order.status}</td>
              <td>{order.totalAmount}</td>
              <td>{order.items?.length || 0}</td>
              <td>
                {["PENDING_APPROVAL", "ON_HOLD"].includes(order.status) && (
                  <>
                    <button onClick={() => onAction(order._id, "approve")}>Approve</button>
                    <button onClick={() => onAction(order._id, "reject")}>Reject</button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default App;
