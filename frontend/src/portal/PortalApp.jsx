import { useCallback, useEffect, useState } from "react";
import "../App.css";
import "./portal.css";
import { ConfirmDialog, Icon, Spinner, ToastProvider } from "../components/ui.jsx";
import { LogoMark } from "../components/Brand.jsx";
import { SESSION_EXPIRED, clearPortalSession, loadPortalSession, portalRequest, savePortalSession } from "./portalApi.js";
import { PortalLogin, PortalSetup } from "./PortalAuth.jsx";
import { PortalAccount, PortalCart, PortalHome, PortalInvoices, PortalOrderDetail, PortalOrders, PortalShop } from "./PortalPages.jsx";
import { CartProvider, Link, navigate, useCart, usePath } from "./shared.jsx";

const NAV = [
  { path: "/portal", label: "Home", icon: "dashboard", exact: true },
  { path: "/portal/products", label: "Shop Products", short: "Shop", icon: "products" },
  { path: "/portal/cart", label: "My Cart", short: "Cart", icon: "orders", cart: true },
  { path: "/portal/orders", label: "My Orders", short: "Orders", icon: "layers" },
  { path: "/portal/invoices", label: "Invoices", icon: "file", invoices: true },
  { path: "/portal/account", label: "My Account", short: "Account", icon: "user" },
];

function route(path) {
  const clean = path.replace(/\/+$/, "") || "/portal";
  const order = /^\/portal\/orders\/([a-f0-9]{24})$/i.exec(clean);
  if (order) return { page: "order", id: order[1] };
  return {
    "/portal": { page: "home" },
    "/portal/products": { page: "shop" },
    "/portal/cart": { page: "cart" },
    "/portal/orders": { page: "orders" },
    "/portal/invoices": { page: "invoices" },
    "/portal/account": { page: "account" },
  }[clean] || { page: "home" };
}

const TITLES = { home: "Home", shop: "Shop Products", cart: "My Cart", orders: "My Orders", order: "Order", invoices: "Invoices", account: "My Account" };

function Shell({ session, onSignOut, path }) {
  const cart = useCart();
  const [confirm, setConfirm] = useState(false);
  const [options, setOptions] = useState({ showInvoices: true, allowOrders: true });
  const current = route(path);

  const api = useCallback(
    (endpoint, requestOptions) =>
      portalRequest(endpoint, { token: session.token, ...requestOptions }).catch((error) => {
        if (error.status === 401) onSignOut(SESSION_EXPIRED);
        throw error;
      }),
    [session.token, onSignOut]
  );

  useEffect(() => {
    api("/profile").then((profile) => setOptions(profile.options), () => {});
  }, [api]);
  useEffect(() => {
    document.title = `${TITLES[current.page]} · Customer Portal`;
  }, [current.page]);
  // Signs out when the session ends.
  useEffect(() => {
    if (!session.expiresAt) return undefined;
    const remaining = new Date(session.expiresAt).getTime() - Date.now();
    const timer = setTimeout(() => onSignOut(SESSION_EXPIRED), Math.max(0, Math.min(remaining, 2147483000)));
    return () => clearTimeout(timer);
  }, [session.expiresAt, onSignOut]);

  const items = NAV.filter((item) => (!item.invoices || options.showInvoices) && (!item.cart || options.allowOrders));
  const active = (item) => (item.exact ? path.replace(/\/+$/, "") === item.path || path === "/portal/" : path.startsWith(item.path));

  return (
    <div className="portal">
      <a className="skip-link" href="#portal-main">Skip to content</a>
      <header className="portal-header">
        <div className="portal-header-inner">
          <Link to="/portal" className="portal-brand" aria-label="Customer Portal home"><LogoMark size={30} /><span>TradeFlow<b> AI</b></span></Link>
          <nav className="portal-nav" aria-label="Customer Portal">
            {items.map((item) => (
              <Link key={item.path} to={item.path} className={active(item) ? "active" : ""} aria-current={active(item) ? "page" : undefined}>
                {item.label}
                {item.cart && cart.count > 0 && <span className="portal-count" aria-label={`${cart.count} in cart`}>{cart.count}</span>}
              </Link>
            ))}
          </nav>
          <div className="portal-header-end">
            {options.allowOrders && (
              <Link to="/portal/cart" className="portal-cart-btn" aria-label={`My Cart, ${cart.count} products`}>
                <Icon name="orders" />{cart.count > 0 && <span className="portal-count">{cart.count}</span>}
              </Link>
            )}
            <button className="btn btn-ghost btn-sm portal-signout" onClick={() => setConfirm(true)}><Icon name="logout" /> Sign out</button>
          </div>
        </div>
      </header>
      <main className="portal-main" id="portal-main" tabIndex={-1}>
        <div className="portal-page" key={path}>
          {current.page === "home" && <PortalHome api={api} />}
          {current.page === "shop" && <PortalShop api={api} />}
          {current.page === "cart" && <PortalCart api={api} />}
          {current.page === "orders" && <PortalOrders api={api} />}
          {current.page === "order" && <PortalOrderDetail api={api} id={current.id} />}
          {current.page === "invoices" && <PortalInvoices api={api} />}
          {current.page === "account" && <PortalAccount api={api} onSignOut={() => setConfirm(true)} />}
        </div>
      </main>
      <nav className="portal-tabbar" aria-label="Customer Portal">
        {items.filter((item) => item.path !== "/portal/invoices" || !options.allowOrders).slice(0, 5).map((item) => (
          <Link key={item.path} to={item.path} className={active(item) ? "active" : ""} aria-current={active(item) ? "page" : undefined}>
            <span className="portal-tab-icon"><Icon name={item.icon} />{item.cart && cart.count > 0 && <span className="portal-count">{cart.count}</span>}</span>
            <span>{item.short || item.label}</span>
          </Link>
        ))}
      </nav>
      {confirm && (
        <ConfirmDialog
          title="Sign out?"
          message="Your cart is kept on this device for next time."
          confirmLabel="Sign out"
          onCancel={() => setConfirm(false)}
          onConfirm={async () => {
            await portalRequest("/auth/logout", { method: "POST", token: session.token, body: {} }).catch(() => {});
            onSignOut();
          }}
        />
      )}
    </div>
  );
}

function Redirect({ to }) {
  useEffect(() => {
    navigate(to, { replace: true });
  }, [to]);
  return null;
}

function Root() {
  const path = usePath();
  const [session, setSession] = useState(loadPortalSession);
  const [account, setAccount] = useState(null);
  const [notice, setNotice] = useState("");

  const signOut = useCallback((message = "") => {
    clearPortalSession();
    setSession(null);
    setAccount(null);
    setNotice(message);
    navigate("/portal/login", { replace: true });
  }, []);

  // A session left in this tab is checked before the portal opens.
  useEffect(() => {
    if (!session || account) return undefined;
    let cancelled = false;
    portalRequest("/auth/session", { token: session.token }).then(
      (result) => !cancelled && setAccount(result),
      (error) => !cancelled && signOut(error.status === 401 ? SESSION_EXPIRED : error.message)
    );
    return () => { cancelled = true; };
  }, [session, account, signOut]);

  if (path.startsWith("/portal/setup")) return <PortalSetup />;
  if (!session) {
    if (!path.startsWith("/portal/login")) return <Redirect to="/portal/login" />;
    return (
      <PortalLogin
        key={notice}
        notice={notice}
        onSignedIn={(next) => {
          savePortalSession(next);
          setNotice("");
          setSession(next);
          navigate("/portal", { replace: true });
        }}
      />
    );
  }
  if (!account) {
    return <main className="boot"><Spinner variant="spinner" text="Opening your account..." /></main>;
  }
  if (path.startsWith("/portal/login")) return <Redirect to="/portal" />;
  return (
    <CartProvider key={account.accountId} accountId={account.accountId}>
      <Shell session={session} onSignOut={signOut} path={path} />
    </CartProvider>
  );
}

export default function PortalApp() {
  return (
    <ToastProvider>
      <Root />
    </ToastProvider>
  );
}
