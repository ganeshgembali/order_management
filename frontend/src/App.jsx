import { useCallback, useEffect, useState } from "react";
import "./App.css";
import { TOKEN_KEY, checkToken, loginErrorMessage, request } from "./api.js";
import CustomerDetail from "./components/CustomerDetail.jsx";
import { ConfirmDialog, Icon, Spinner, ToastProvider, useToast } from "./components/ui.jsx";
import Conversations from "./pages/Conversations.jsx";
import Credit from "./pages/Credit.jsx";
import Customers from "./pages/Customers.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import Orders from "./pages/Orders.jsx";
import Products from "./pages/Products.jsx";

const PAGES = [
  { key: "dashboard", label: "Dashboard", subtitle: "Business overview", component: Dashboard },
  { key: "orders", label: "Orders", subtitle: "Review, approve and track orders", component: Orders },
  { key: "customers", label: "Customers", subtitle: "Accounts, credit and payments", component: Customers },
  { key: "credit", label: "Credit & payments", subtitle: "Receivables, overdue accounts and collections", component: Credit },
  { key: "products", label: "Products", subtitle: "Catalogue, prices and stock", component: Products },
  { key: "conversations", label: "Conversations", subtitle: "WhatsApp messages by customer", component: Conversations },
];

function Login({ onLogin, initialError }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError || "");

  async function submit(event) {
    event.preventDefault();
    const candidate = value.trim();
    if (!candidate) return;
    setBusy(true);
    setError("");
    try {
      await checkToken(candidate);
      onLogin(candidate); // stored only after the server accepted it
    } catch (requestError) {
      setError(loginErrorMessage(requestError));
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form className="card login-card" onSubmit={submit}>
        <div>
          <p className="muted small">WHOLESALE OPERATIONS</p>
          <h1>Order Management</h1>
        </div>
        <label className="field">
          <span>Admin API token</span>
          <input type="password" value={value} onChange={(event) => { setValue(event.target.value); setError(""); }} autoComplete="off" autoFocus required disabled={busy} />
          <small>The token configured as ADMIN_API_TOKEN in backend/.env.</small>
        </label>
        {error && <div className="alert-box error" role="alert">{error}</div>}
        <button className="btn btn-primary" disabled={busy || !value.trim()} style={{ justifyContent: "center" }}>
          {busy ? "Checking token..." : "Sign in"}
        </button>
      </form>
    </main>
  );
}

function Shell({ token, onLogout }) {
  const [page, setPage] = useState("dashboard");
  const [refreshKey, setRefreshKey] = useState(0);
  const [customerId, setCustomerId] = useState(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const notify = useToast();

  const api = useCallback(
    (path, options) =>
      request(path, { token, ...options }).catch((error) => {
        if (error.status === 401) onLogout("The server no longer accepts this admin token. Please sign in again.");
        throw error;
      }),
    [token, onLogout]
  );
  const bump = useCallback(() => setRefreshKey((value) => value + 1), []);
  const current = PAGES.find((item) => item.key === page);
  const Page = current.component;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">OM</div>
          <div>Order Manager<small>WhatsApp wholesale</small></div>
        </div>
        <nav className="nav" aria-label="Main">
          {PAGES.map((item) => (
            <button key={item.key} className={page === item.key ? "active" : ""} onClick={() => setPage(item.key)} aria-current={page === item.key ? "page" : undefined}>
              <Icon name={item.key === "credit" ? "credit" : item.key} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>
      <div className="main">
        <header className="topbar">
          <div>
            <h1>{current.label}</h1>
            <p>{current.subtitle}</p>
          </div>
          <div className="topbar-actions">
            <button className="btn" onClick={() => { bump(); notify("info", "Refreshed."); }}><Icon name="refresh" /> Refresh</button>
            <button className="btn" onClick={() => setConfirmLogout(true)}><Icon name="logout" /> Sign out</button>
          </div>
        </header>
        <main className="content">
          <Page api={api} refreshKey={refreshKey} onChanged={bump} openCustomer={setCustomerId} go={setPage} />
        </main>
      </div>
      {customerId && <CustomerDetail api={api} customerId={customerId} onClose={() => setCustomerId(null)} onChanged={bump} />}
      {confirmLogout && (
        <ConfirmDialog
          title="Sign out"
          message="You will need to enter the admin token again to continue."
          confirmLabel="Sign out"
          onCancel={() => setConfirmLogout(false)}
          onConfirm={() => onLogout()}
        />
      )}
    </div>
  );
}

function Root() {
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) || "");
  const [checking, setChecking] = useState(Boolean(token));
  const [loginMessage, setLoginMessage] = useState("");

  const logout = useCallback((message = "") => {
    sessionStorage.removeItem(TOKEN_KEY);
    setToken("");
    setLoginMessage(message);
  }, []);

  // A token left in sessionStorage is re-validated before the dashboard shows.
  useEffect(() => {
    if (!token || !checking) return;
    let cancelled = false;
    checkToken(token).then(
      () => !cancelled && setChecking(false),
      (error) => {
        if (cancelled) return;
        setChecking(false);
        if (error.status === 401 || error.status === 503) logout(loginErrorMessage(error));
        else { setToken(""); setLoginMessage(error.message); }
      }
    );
    return () => { cancelled = true; };
  }, [token, checking, logout]);

  if (token && checking) return <main className="login"><Spinner text="Checking your session..." /></main>;
  if (!token) {
    return (
      <Login
        key={loginMessage}
        initialError={loginMessage}
        onLogin={(validToken) => {
          sessionStorage.setItem(TOKEN_KEY, validToken);
          setLoginMessage("");
          setToken(validToken);
        }}
      />
    );
  }
  return <Shell token={token} onLogout={logout} />;
}

export default function App() {
  return (
    <ToastProvider>
      <Root />
    </ToastProvider>
  );
}
