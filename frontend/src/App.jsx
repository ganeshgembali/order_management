import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { API_CONFIGURED, SESSION_EXPIRED_MESSAGE, checkSession, clearSession, loadSession, login, loginErrorMessage, logout, request, saveSession } from "./api.js";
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
  { key: "dashboard", group: "Overview", icon: "dashboard", label: "Business Overview", subtitle: "Sales, orders, money owed to you and stock at a glance", component: Dashboard },
  { key: "orders", group: "Daily work", icon: "orders", label: "Orders", subtitle: "Review, approve and track customer orders", component: Orders, badge: "pendingApprovals" },
  { key: "conversations", group: "Daily work", icon: "conversations", label: "Customer Messages", subtitle: "WhatsApp messages, photos, voice notes and PDFs from each customer", component: Conversations, badge: "messagesNeedingAttention" },
  { key: "products", group: "Daily work", icon: "products", label: "Products & Stock", subtitle: "Your products, prices and stock available", component: Products, badge: "lowStock" },
  { key: "customers", group: "Money", icon: "customers", label: "Customers", subtitle: "Customer details, credit terms and order history", component: Customers },
  { key: "credit", group: "Money", icon: "wallet", label: "Payments & Credit", subtitle: "Money owed, payments received and reminders", component: Credit, badge: "overdueAccounts" },
  { key: "reports", group: "Money", icon: "reports", label: "Reports", subtitle: "Sales, money owed, payments and stock reports", component: Reports },
  { key: "settings", group: "Workspace", icon: "settings", label: "Settings", subtitle: "Business profile, connections, message attachments and activity history", component: Settings },
];
const GROUPS = [...new Set(PAGES.map((page) => page.group))];
const pageFromHash = () => {
  const key = window.location.hash.replace(/^#\/?/, "");
  return PAGES.some((page) => page.key === key) ? key : "dashboard";
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function Login({ onLogin, notice }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState({});
  const [error, setError] = useState(API_CONFIGURED ? "" : "Sign-in isn't available right now. Please try again later.");

  const emailError = !email.trim() ? "Enter your email address." : !EMAIL_PATTERN.test(email.trim()) ? "Enter a valid email address, like name@business.com." : "";
  const passwordError = password ? "" : "Enter your password.";

  async function submit(event) {
    event.preventDefault();
    setTouched({ email: true, password: true });
    if (emailError || passwordError || busy) return;
    setBusy(true);
    setError("");
    try {
      const session = await login(email.trim(), password);
      onLogin(session);
    } catch (requestError) {
      setError(loginErrorMessage(requestError));
      setPassword("");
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
            <li><Icon name="conversations" /> Take orders from WhatsApp messages, photos, voice notes and PDFs</li>
            <li><Icon name="layers" /> Every order checked against your products, prices, stock and credit</li>
            <li><Icon name="wallet" /> Track payments, send invoices and payment reminders</li>
          </ul>
        </div>
        <p className="login-foot">{BRAND.subtitle}</p>
      </section>
      <section className="login-panel">
        <form className="login-form" onSubmit={submit} noValidate aria-describedby={error ? "login-error" : undefined}>
          <div className="login-mobile-logo"><Logo /></div>
          <div>
            <h1>Welcome back</h1>
            <p className="muted">Sign in to continue to your workspace.</p>
          </div>
          {notice && !error && <div className="alert-box warn" role="status"><Icon name="clock" /> {notice}</div>}
          <label className={`field ${touched.email && emailError ? "has-error" : ""}`}>
            <span>Email address</span>
            <div className="input-icon">
              <Icon name="mail" />
              <input
                type="email"
                name="email"
                inputMode="email"
                autoComplete="username"
                placeholder="name@business.com"
                value={email}
                onChange={(event) => { setEmail(event.target.value); setError(""); }}
                onBlur={() => setTouched((value) => ({ ...value, email: true }))}
                autoFocus
                required
                disabled={busy}
                aria-invalid={Boolean(touched.email && emailError)}
                aria-describedby={touched.email && emailError ? "email-error" : undefined}
              />
            </div>
            {touched.email && emailError && <small className="field-error" id="email-error">{emailError}</small>}
          </label>
          <label className={`field ${touched.password && passwordError ? "has-error" : ""}`}>
            <span>Password</span>
            <div className="input-icon has-action">
              <Icon name="lock" />
              <input
                type={showPassword ? "text" : "password"}
                name="password"
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(event) => { setPassword(event.target.value); setError(""); }}
                onBlur={() => setTouched((value) => ({ ...value, password: true }))}
                required
                disabled={busy}
                aria-invalid={Boolean(touched.password && passwordError)}
                aria-describedby={touched.password && passwordError ? "password-error" : undefined}
              />
              <button
                type="button"
                className="input-action"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                disabled={busy}
              >
                <Icon name={showPassword ? "eyeOff" : "eye"} />
              </button>
            </div>
            {touched.password && passwordError && <small className="field-error" id="password-error">{passwordError}</small>}
          </label>
          {error && <div className="alert-box error" role="alert" id="login-error"><Icon name="alert" /> {error}</div>}
          <button className="btn btn-primary btn-lg" disabled={busy || !API_CONFIGURED}>
            {busy ? <><span className="spinner spinner-inline" aria-hidden="true" /> Signing in...</> : "Sign in"}
          </button>
        </form>
      </section>
    </main>
  );
}

function UserMenu({ email, onRefresh, onSignOut, onSignOutEverywhere }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  return (
    <div className="menu" ref={ref}>
      <button className="menu-trigger" aria-label="Account menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="avatar" aria-hidden="true">{(email || "A").charAt(0).toUpperCase()}</span>
        <span className="menu-name">{email || "Admin"}</span>
        <Icon name="chevronDown" />
      </button>
      {open && (
        <div className="menu-list" role="menu">
          <button role="menuitem" onClick={() => { close(); onRefresh(); }}><Icon name="refresh" /> Refresh data</button>
          <button role="menuitem" onClick={() => { close(); onSignOutEverywhere(); }}><Icon name="shield" /> Sign out on all devices</button>
          <button role="menuitem" className="danger" onClick={() => { close(); onSignOut(); }}><Icon name="logout" /> Sign out</button>
        </div>
      )}
    </div>
  );
}

function Shell({ session, onLogout }) {
  const { token } = session;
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
        if (error.status === 401) onLogout(SESSION_EXPIRED_MESSAGE);
        throw error;
      }),
    [token, onLogout]
  );
  // Signs out automatically when the 12-hour session runs out.
  useEffect(() => {
    if (!session.expiresAt) return undefined;
    const remaining = new Date(session.expiresAt).getTime() - Date.now();
    const timer = setTimeout(() => onLogout(SESSION_EXPIRED_MESSAGE), Math.max(0, Math.min(remaining, 2147483000)));
    return () => clearTimeout(timer);
  }, [session.expiresAt, onLogout]);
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
        messagesNeedingAttention: Number(data.mediaNeedsReview || 0) + Number(data.productsNeedingReview || 0),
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
          <button className="sidebar-brand" onClick={() => go("dashboard")} aria-label={`${BRAND.name} business overview`}>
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
            <UserMenu email={session.email} onRefresh={() => { bump(); notify("info", "Data refreshed."); }} onSignOut={() => setConfirmLogout(true)} onSignOutEverywhere={() => setConfirmLogout("all")} />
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
      {confirmLogout === true && (
        <ConfirmDialog
          title="Sign out of TradeFlow AI?"
          message="You will need your email address and password to sign in again."
          confirmLabel="Sign out"
          onCancel={() => setConfirmLogout(false)}
          onConfirm={() => { logout(token).catch(() => {}); onLogout(); }}
        />
      )}
      {confirmLogout === "all" && (
        <ConfirmDialog
          title="Sign out on all devices?"
          message="Every admin session ends, including this one, for example on a lost phone or a shared computer."
          confirmLabel="Sign out everywhere"
          danger
          onCancel={() => setConfirmLogout(false)}
          onConfirm={async () => {
            try { await request("/api/auth/logout-all", { method: "POST", token, body: {} }); } catch { /* signed out locally either way */ }
            onLogout("You have been signed out on all devices.");
          }}
        />
      )}
    </div>
  );
}

function Root() {
  const [session, setSession] = useState(loadSession);
  const [checking, setChecking] = useState(() => Boolean(loadSession()));
  const [notice, setNotice] = useState("");

  const signOut = useCallback((message = "") => {
    clearSession();
    setSession(null);
    setChecking(false);
    setNotice(message);
  }, []);

  // A session left in this tab is re-checked with the server before the
  // workspace shows.
  useEffect(() => {
    if (!session || !checking) return undefined;
    let cancelled = false;
    checkSession(session.token).then(
      () => !cancelled && setChecking(false),
      (error) => {
        if (cancelled) return;
        if (error.status === 401) signOut(SESSION_EXPIRED_MESSAGE);
        else signOut(loginErrorMessage(error));
      }
    );
    return () => { cancelled = true; };
  }, [session, checking, signOut]);

  if (session && checking) {
    return (
      <main className="boot">
        <Logo />
        <Spinner variant="spinner" text="Opening your workspace..." />
      </main>
    );
  }
  if (!session) {
    return (
      <Login
        key={notice}
        notice={notice}
        onLogin={(next) => {
          saveSession(next);
          setNotice("");
          setSession(next);
        }}
      />
    );
  }
  return <Shell session={session} onLogout={signOut} />;
}

export default function App() {
  return (
    <ToastProvider>
      <Root />
    </ToastProvider>
  );
}
