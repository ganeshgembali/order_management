import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { API_BASE, API_CONFIGURED, TOKEN_KEY, checkToken, loginErrorMessage, request } from "./api.js";
import CustomerDetail from "./components/CustomerDetail.jsx";
import { ConfirmDialog, Icon, Spinner, ToastProvider, useDismiss, useToast } from "./components/ui.jsx";
import { BRAND, Logo, LogoMark } from "./components/Brand.jsx";
import Conversations from "./pages/Conversations.jsx";
import Reports from "./pages/Reports.jsx";
import Settings from "./pages/Settings.jsx";
import Credit from "./pages/Credit.jsx";
import Customers from "./pages/Customers.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import Orders from "./pages/Orders.jsx";
import Products from "./pages/Products.jsx";

const PAGES = [
  { key: "dashboard", group: "Overview", icon: "dashboard", label: "Dashboard", subtitle: "Sales, orders, receivables and stock at a glance", component: Dashboard },
  { key: "orders", group: "Operations", icon: "orders", label: "Orders", subtitle: "Review, approve and track customer orders", component: Orders, badge: "pendingApprovals" },
  { key: "conversations", group: "Operations", icon: "conversations", label: "WhatsApp Inbox", subtitle: "Messages, photos, voice notes and PDFs by customer", component: Conversations, badge: "mediaNeedsReview" },
  { key: "products", group: "Operations", icon: "products", label: "Products & Inventory", subtitle: "Catalogue, prices and stock levels", component: Products, badge: "lowStock" },
  { key: "customers", group: "Finance", icon: "customers", label: "Customers", subtitle: "Accounts, credit terms and history", component: Customers },
  { key: "credit", group: "Finance", icon: "wallet", label: "Credit & Payments", subtitle: "Receivables, collections and reminders", component: Credit, badge: "overdueAccounts" },
  { key: "reports", group: "Finance", icon: "reports", label: "Reports", subtitle: "Sales, debt, collections and stock reports", component: Reports },
  { key: "settings", group: "System", icon: "settings", label: "Settings", subtitle: "Business details, AI models, media queue and audit history", component: Settings },
];
const GROUPS = [...new Set(PAGES.map((page) => page.group))];
const pageFromHash = () => {
  const key = window.location.hash.replace(/^#\/?/, "");
  return PAGES.some((page) => page.key === key) ? key : "dashboard";
};

function Login({ onLogin, initialError }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError || (API_CONFIGURED ? "" : "This build has no backend address. Set VITE_API_BASE_URL and redeploy."));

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
      <section className="login-brand" aria-hidden="true">
        <Logo inverse />
        <div className="login-pitch">
          <h2>{BRAND.tagline}</h2>
          <ul>
            <li><Icon name="conversations" /> Orders by WhatsApp text, photo, voice note or PDF</li>
            <li><Icon name="layers" /> Catalogue matching with live price, stock and credit checks</li>
            <li><Icon name="wallet" /> Credit sales, collections, invoices and reminders</li>
          </ul>
        </div>
        <p className="login-foot">{BRAND.subtitle}</p>
      </section>
      <section className="login-panel">
        <form className="login-form" onSubmit={submit} noValidate>
          <div className="login-mobile-logo"><Logo /></div>
          <div>
            <h1>Sign in to TradeFlow AI</h1>
            <p className="muted">Use the admin API token configured on your backend.</p>
          </div>
          <label className={`field ${error ? "has-error" : ""}`}>
            <span>Admin API token</span>
            <input
              type="password"
              value={value}
              onChange={(event) => { setValue(event.target.value); setError(""); }}
              autoComplete="off"
              autoFocus
              required
              disabled={busy}
              aria-invalid={Boolean(error)}
            />
            <small>The value of ADMIN_API_TOKEN in backend/.env. It stays in this browser tab only.</small>
          </label>
          {error && <div className="alert-box error" role="alert"><Icon name="alert" /> {error}</div>}
          <button className="btn btn-primary btn-lg" disabled={busy || !value.trim() || !API_CONFIGURED}>
            {busy ? <><span className="spinner spinner-inline" aria-hidden="true" /> Checking token...</> : "Sign in"}
          </button>
          <p className="muted small login-api">Backend: {API_BASE || "not configured"}</p>
        </form>
      </section>
    </main>
  );
}

function UserMenu({ onRefresh, onSignOut }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  return (
    <div className="menu" ref={ref}>
      <button className="menu-trigger" aria-label="Account menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="avatar" aria-hidden="true">A</span>
        <span className="menu-name">Admin</span>
        <Icon name="chevronDown" />
      </button>
      {open && (
        <div className="menu-list" role="menu">
          <button role="menuitem" onClick={() => { close(); onRefresh(); }}><Icon name="refresh" /> Refresh data</button>
          <button role="menuitem" className="danger" onClick={() => { close(); onSignOut(); }}><Icon name="logout" /> Sign out</button>
        </div>
      )}
    </div>
  );
}

function Shell({ token, onLogout }) {
  const [page, setPage] = useState(pageFromHash);
  const [refreshKey, setRefreshKey] = useState(0);
  const [customerId, setCustomerId] = useState(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("tf-sidebar") === "collapsed");
  const [drawer, setDrawer] = useState(false);
  const [badges, setBadges] = useState({});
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
  const go = useCallback((key) => {
    setPage(key);
    setDrawer(false);
    if (window.location.hash !== `#/${key}`) window.history.pushState(null, "", `#/${key}`);
  }, []);
  const current = PAGES.find((item) => item.key === page);
  const Page = current.component;

  useEffect(() => {
    document.title = `${current.label} · ${BRAND.name}`;
  }, [current.label]);
  useEffect(() => {
    const onHash = () => setPage(pageFromHash());
    window.addEventListener("popstate", onHash);
    return () => window.removeEventListener("popstate", onHash);
  }, []);
  useEffect(() => {
    localStorage.setItem("tf-sidebar", collapsed ? "collapsed" : "expanded");
  }, [collapsed]);
  // Navigation counters come from the same dashboard API as the dashboard.
  useEffect(() => {
    let cancelled = false;
    api("/api/admin/dashboard").then(
      (data) => !cancelled && setBadges({
        pendingApprovals: data.pendingApprovals,
        mediaNeedsReview: data.mediaNeedsReview,
        lowStock: data.lowStockProducts?.length,
        overdueAccounts: data.overdueAccounts,
      }),
      () => {}
    );
    return () => { cancelled = true; };
  }, [api, refreshKey]);
  useEffect(() => {
    if (!drawer) return undefined;
    const onKey = (event) => event.key === "Escape" && setDrawer(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  return (
    <div className={`app ${collapsed ? "is-collapsed" : ""} ${drawer ? "drawer-open" : ""}`}>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <aside className="sidebar" aria-label="Main navigation">
        <div className="sidebar-head">
          <button className="sidebar-brand" onClick={() => go("dashboard")} aria-label={`${BRAND.name} dashboard`}>
            <LogoMark size={32} />
            <span className="sidebar-brand-text">TradeFlow<b> AI</b></span>
          </button>
          <button className="icon-btn sidebar-close" onClick={() => setDrawer(false)} aria-label="Close navigation"><Icon name="x" /></button>
        </div>
        <nav className="nav">
          {GROUPS.map((group) => (
            <div key={group} className="nav-group">
              <p className="nav-group-label">{group}</p>
              {PAGES.filter((item) => item.group === group).map((item) => {
                const count = item.badge ? badges[item.badge] : 0;
                return (
                  <button
                    key={item.key}
                    className={page === item.key ? "active" : ""}
                    onClick={() => go(item.key)}
                    aria-current={page === item.key ? "page" : undefined}
                    title={collapsed ? item.label : undefined}
                  >
                    <Icon name={item.icon} />
                    <span className="nav-label">{item.label}</span>
                    {count > 0 && <span className="nav-badge" aria-label={`${count} need attention`}>{count > 99 ? "99+" : count}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <button className="sidebar-collapse" onClick={() => setCollapsed((value) => !value)} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed}>
          <Icon name={collapsed ? "chevronRight" : "chevronLeft"} />
          <span className="nav-label">Collapse</span>
        </button>
      </aside>
      <div className="drawer-backdrop" onClick={() => setDrawer(false)} aria-hidden="true" />
      <div className="main">
        <header className="topbar">
          <button className="icon-btn menu-button" onClick={() => setDrawer(true)} aria-label="Open navigation"><Icon name="menu" /></button>
          <div className="topbar-title">
            <p className="crumb">{current.group}<Icon name="chevronRight" />{current.label}</p>
            <h1>{current.label}</h1>
          </div>
          <div className="topbar-actions">
            <button className="btn btn-ghost hide-sm" onClick={() => { bump(); notify("info", "Data refreshed."); }}><Icon name="refresh" /> Refresh</button>
            <UserMenu onRefresh={() => { bump(); notify("info", "Data refreshed."); }} onSignOut={() => setConfirmLogout(true)} />
          </div>
        </header>
        <main className="content" id="main-content" tabIndex={-1}>
          <p className="page-subtitle">{current.subtitle}</p>
          <div className="page" key={page}>
            <Page api={api} refreshKey={refreshKey} onChanged={bump} openCustomer={setCustomerId} go={go} />
          </div>
        </main>
      </div>
      {customerId && <CustomerDetail api={api} customerId={customerId} onClose={() => setCustomerId(null)} onChanged={bump} />}
      {confirmLogout && (
        <ConfirmDialog
          title="Sign out of TradeFlow AI?"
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
      <main className="boot">
        <Logo />
        <Spinner variant="spinner" text="Checking your session..." />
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
