import { useCallback, useEffect, useState } from "react";
import "./App.css";
import { TOKEN_KEY, checkToken, loginErrorMessage, request } from "./api.js";
import CustomerDetail from "./components/CustomerDetail.jsx";
import { ConfirmDialog, Icon, Spinner, ToastProvider, useToast } from "./components/ui.jsx";
import { BRAND, Logo } from "./components/Brand.jsx";
import Conversations from "./pages/Conversations.jsx";
import Reports from "./pages/Reports.jsx";
import Settings from "./pages/Settings.jsx";
import Credit from "./pages/Credit.jsx";
import Customers from "./pages/Customers.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import Orders from "./pages/Orders.jsx";
import Products from "./pages/Products.jsx";

const PAGES = [
  { key: "dashboard", icon: "dashboard", label: "Dashboard", subtitle: "Sales, orders, receivables and stock at a glance", component: Dashboard },
  { key: "orders", icon: "orders", label: "Orders", subtitle: "Review, approve and track customer orders", component: Orders },
  { key: "products", icon: "products", label: "Products & Inventory", subtitle: "Catalogue, prices and stock levels", component: Products },
  { key: "customers", icon: "customers", label: "Customers", subtitle: "Accounts, credit terms and history", component: Customers },
  { key: "credit", icon: "credit", label: "Credit & Payments", subtitle: "Receivables, collections and reminders", component: Credit },
  { key: "conversations", icon: "conversations", label: "WhatsApp Inbox", subtitle: "Messages, photos, voice notes and PDFs by customer", component: Conversations },
  { key: "reports", icon: "reports", label: "Reports", subtitle: "Sales, debt, collections and stock reports", component: Reports },
  { key: "settings", icon: "settings", label: "Settings", subtitle: "Business details, AI models and media processing", component: Settings },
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
        <Logo />
        <div>
          <h1>Sign in</h1>
          <p className="muted small">{BRAND.tagline}</p>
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
  useEffect(() => {
    document.title = `${current.label} · ${BRAND.name}`;
  }, [current.label]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <Logo inverse compact />
        </div>
        <nav className="nav" aria-label="Main">
          {PAGES.map((item) => (
            <button key={item.key} className={page === item.key ? "active" : ""} onClick={() => setPage(item.key)} aria-current={page === item.key ? "page" : undefined}>
              <Icon name={item.icon} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>
      <div className="main">
        <header className="topbar">
          <div>
            <p className="crumb">{BRAND.name}</p>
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

  if (token && checking) {
    return (
      <main className="login">
        <div className="card login-card"><Logo /><Spinner text="Checking your session..." /></div>
      </main>
    );
  }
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
