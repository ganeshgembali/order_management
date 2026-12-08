import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { StatusBadge, formatMoney } from "../components/ui.jsx";

// ------------------------------------------------------------------ routing
// The portal uses real paths (/portal/products, /portal/orders/123) so links
// can be shared and bookmarked. The host serves index.html for every path.

const listeners = new Set();
export function navigate(path, { replace = false } = {}) {
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  listeners.forEach((listener) => listener());
  window.scrollTo({ top: 0 });
}

export function usePath() {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const update = () => setPath(window.location.pathname);
    listeners.add(update);
    window.addEventListener("popstate", update);
    return () => {
      listeners.delete(update);
      window.removeEventListener("popstate", update);
    };
  }, []);
  return path;
}

export function Link({ to, children, className = "", ...rest }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(to);
      }}
      {...rest}
    >
      {children}
    </a>
  );
}

// ------------------------------------------------------------------ labels

const STATUS = {
  PENDING_APPROVAL: ["PENDING_APPROVAL", "Awaiting Approval"],
  NEEDS_CLARIFICATION: ["NEEDS_CLARIFICATION", "Needs Clarification"],
  ON_HOLD: ["ON_HOLD", "On Hold"],
  PROCESSING: ["PROCESSING", "Processing"],
  APPROVED: ["APPROVED", "Approved"],
  FULFILLED: ["APPROVED", "Completed"],
  REJECTED: ["REJECTED", "Rejected"],
  CANCELLED: ["CANCELLED", "Cancelled"],
};
export function OrderStatus({ status }) {
  const [tone, text] = STATUS[status] || ["NEUTRAL", status];
  return <StatusBadge status={tone} text={text} />;
}

export const sourceText = (source) => (source === "CLIENT_PORTAL" ? "Ordered online" : source === "WHATSAPP" ? "Ordered on WhatsApp" : "Ordered");

const AVAILABILITY = {
  IN_STOCK: ["ACTIVE", "In stock"],
  LOW_STOCK: ["PENDING", "Low stock"],
  OUT_OF_STOCK: ["CANCELLED", "Out of stock"],
};
export function Availability({ product }) {
  if (!product.availability) return null;
  const [tone, text] = AVAILABILITY[product.availability] || ["NEUTRAL", product.availability];
  return <StatusBadge status={tone} text={product.stock !== undefined && product.availability !== "OUT_OF_STOCK" ? `${text} · ${product.stock}` : text} />;
}

export function packText(product) {
  const pack = product.packSize ? `Pack of ${product.packSize}` : null;
  return [pack, `Sold per ${product.unit}`].filter(Boolean).join(" · ");
}

export const money = (value) => (value === undefined || value === null ? null : formatMoney(value));

// ------------------------------------------------------------------ cart
// Kept in this browser per customer account. It holds only product ids,
// quantities and what was shown; the server re-checks everything when the
// order is sent.

const CartContext = createContext(null);

function storageKey(accountId) {
  return `tradeflowPortalCart:${accountId}`;
}

function newRequestId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function CartProvider({ accountId, children }) {
  const [state, setState] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey(accountId)) || "null");
      if (saved && Array.isArray(saved.items)) return { items: saved.items, note: saved.note || "", requestId: saved.requestId || null };
    } catch {
      // ignore unreadable carts
    }
    return { items: [], note: "", requestId: null };
  });

  useEffect(() => {
    localStorage.setItem(storageKey(accountId), JSON.stringify(state));
  }, [accountId, state]);

  // Any change to the cart makes it a new submission.
  const change = useCallback((update) => setState((current) => ({ ...update(current), requestId: null })), []);

  const api = useMemo(() => ({
    items: state.items,
    note: state.note,
    count: state.items.length,
    add(product, quantity) {
      change((current) => {
        const existing = current.items.find((item) => item.productId === product.id);
        const items = existing
          ? current.items.map((item) => (item.productId === product.id ? { ...item, quantity: item.quantity + quantity } : item))
          : [...current.items, {
              productId: product.id,
              name: product.name,
              productCode: product.productCode,
              unit: product.unit,
              packSize: product.packSize,
              price: product.price,
              quantity,
            }];
        return { ...current, items: items.slice(0, 50) };
      });
    },
    setQuantity(productId, quantity) {
      change((current) => ({ ...current, items: current.items.map((item) => (item.productId === productId ? { ...item, quantity } : item)) }));
    },
    remove(productId) {
      change((current) => ({ ...current, items: current.items.filter((item) => item.productId !== productId) }));
    },
    refresh(productId, product) {
      setState((current) => ({
        ...current,
        items: current.items.map((item) => (item.productId === productId ? { ...item, name: product.name, unit: product.unit, packSize: product.packSize, price: product.price } : item)),
      }));
    },
    setNote(note) {
      setState((current) => ({ ...current, note }));
    },
    // The same id is reused if the same cart is sent again (for example after
    // a dropped connection), so the order is never created twice.
    requestId() {
      if (state.requestId) return state.requestId;
      const id = newRequestId();
      setState((current) => ({ ...current, requestId: id }));
      return id;
    },
    clear() {
      setState({ items: [], note: "", requestId: null });
    },
  }), [state, change]);

  return <CartContext.Provider value={api}>{children}</CartContext.Provider>;
}

export const useCart = () => useContext(CartContext);

export function QuantityInput({ value, onChange, label, min = 1 }) {
  const set = (next) => onChange(Math.max(min, Math.min(100000, Number.isFinite(next) ? next : min)));
  return (
    <div className="qty" role="group" aria-label={label}>
      <button type="button" onClick={() => set(Number(value) - 1)} disabled={Number(value) <= min} aria-label="Decrease quantity">−</button>
      <input
        type="number"
        inputMode="numeric"
        min={min}
        step="1"
        value={value}
        onChange={(event) => onChange(event.target.value === "" ? "" : Number(event.target.value))}
        onBlur={() => set(Number(value) || min)}
        aria-label="Quantity"
      />
      <button type="button" onClick={() => set(Number(value) + 1)} aria-label="Increase quantity">+</button>
    </div>
  );
}
