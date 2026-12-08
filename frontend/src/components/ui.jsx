import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

export function formatMoney(amount) {
  return `₹${Number(amount || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatCompactMoney(amount) {
  const value = Number(amount || 0);
  if (Math.abs(value) >= 1e7) return `₹${(value / 1e7).toFixed(2)} Cr`;
  if (Math.abs(value) >= 1e5) return `₹${(value / 1e5).toFixed(2)} L`;
  return formatMoney(value);
}

export function formatDate(value) {
  return value ? new Date(value).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "-";
}

export function formatDateTime(value) {
  return value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "-";
}

export const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

// Business-friendly names for the status codes stored in the database. The
// codes themselves never change; only what the admin reads does.
export const STATUS_LABELS = {
  PENDING_APPROVAL: "Awaiting Your Approval",
  NEEDS_CLARIFICATION: "Needs Clarification",
  ON_HOLD: "On Hold",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  NO_MATCH: "No Suitable Product Found",
  AMBIGUOUS: "Product Needs Confirmation",
  MISMATCH: "Product Needs Confirmation",
  UNAVAILABLE: "Not Available for Ordering",
  MATCHED: "Product Found",
  INACTIVE: "Not Available for Ordering",
  NOT_LISTED: "Not Available for Ordering",
  READY: "Ready",
  UPDATING: "Updating",
  NEEDS_REVIEW: "Needs Your Review",
  AWAITING_CONFIRMATION: "Waiting for Customer",
  WITHIN_LIMIT: "Within Credit Limit",
  OVER_LIMIT: "Over Credit Limit",
  CREDIT_DISABLED: "Credit Not Enabled",
  DUE_SOON: "Due Soon",
};

const label = (value) =>
  STATUS_LABELS[value] ||
  String(value || "-")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());

export const statusLabel = label;

// Message attachment (photo, voice note, PDF) processing states.
const ATTACHMENT_LABELS = {
  QUEUED: "Waiting",
  PROCESSING: "Reading File",
  COMPLETED: "Done",
  REUSED: "Done",
  FAILED: "Could Not Read",
  NEEDS_REVIEW: "Needs Your Review",
  AWAITING_CONFIRMATION: "Waiting for Customer",
};
export const attachmentStatusLabel = (status) => ATTACHMENT_LABELS[status] || label(status);

const TONES = {
  APPROVED: "success", PAID: "success", ACTIVE: "success", COMPLETED: "success", REGISTERED: "success",
  PENDING_APPROVAL: "warning", PARTIAL: "warning", PENDING: "warning", PROCESSING: "warning", SUSPENDED: "warning",
  ON_HOLD: "orange", UNPAID: "orange", NEEDS_CLARIFICATION: "info",
  REJECTED: "danger", BLOCKED: "danger", CANCELLED: "danger", OVERDUE: "danger", FAILED: "danger",
  QUEUED: "info", RECEIVED: "info", NEEDS_REVIEW: "orange", REUSED: "success", AWAITING_CONFIRMATION: "info",
  DUE_SOON: "warning", OUTSTANDING: "neutral", RECORDED: "success", REVERSED: "danger",
  MATCHED: "success", READY: "success", UPDATING: "info", NO_MATCH: "danger", AMBIGUOUS: "orange",
  MISMATCH: "orange", UNAVAILABLE: "neutral", INACTIVE: "neutral", NOT_LISTED: "neutral",
  WITHIN_LIMIT: "success", OVER_LIMIT: "danger", CREDIT_DISABLED: "neutral",
};

export function StatusBadge({ status, text }) {
  return (
    <span className={`badge badge-${TONES[status] || "neutral"}`}>
      <i aria-hidden="true" />
      {text || label(status)}
    </span>
  );
}

// Skeleton placeholder shown while data loads. `variant="spinner"` keeps the
// compact spinner for small inline waits.
export function Spinner({ text = "Loading...", variant = "skeleton", rows = 5 }) {
  if (variant === "spinner") {
    return (
      <div className="state" role="status">
        <span className="spinner" aria-hidden="true" />
        {text}
      </div>
    );
  }
  return <Skeleton rows={rows} label={text} />;
}

export function Skeleton({ rows = 5, label: text = "Loading..." }) {
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="sr-only">{text}</span>
      <div className="skeleton-line skeleton-title" />
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="skeleton-row" style={{ "--delay": `${index * 60}ms` }}>
          <div className="skeleton-line" style={{ width: `${30 + ((index * 17) % 35)}%` }} />
          <div className="skeleton-line short" />
          <div className="skeleton-line short" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ title, children, icon = "inbox" }) {
  return (
    <div className="state empty">
      <span className="state-icon"><Icon name={icon} /></span>
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}

export function ErrorState({ message, onRetry }) {
  return (
    <div className="state error-state" role="alert">
      <span className="state-icon"><Icon name="alert" /></span>
      <strong>Something went wrong</strong>
      <p>{message}</p>
      {onRetry && <button className="btn" onClick={onRetry}><Icon name="refresh" /> Try again</button>}
    </div>
  );
}

// Open dialogs, newest last; only the topmost one reacts to Escape.
const openDialogs = [];

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const EXIT_MS = 170;

// Accessible dialog: traps focus, closes on Escape or backdrop click with an
// exit animation, and restores focus to the element that opened it.
// variant "sheet" slides in from the right (used for record details).
export function Modal({ title, subtitle, onClose, children, footer, wide = false, variant = "dialog" }) {
  const panel = useRef(null);
  const [closing, setClosing] = useState(false);
  const titleId = useId();
  const requestClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    setTimeout(onClose, prefersReducedMotion() ? 0 : EXIT_MS);
  }, [closing, onClose]);

  const closeRef = useRef(requestClose);
  closeRef.current = requestClose;
  useEffect(() => {
    const id = Symbol("dialog");
    openDialogs.push(id);
    const onKey = (event) => {
      if (event.key === "Escape" && openDialogs[openDialogs.length - 1] === id) {
        event.preventDefault();
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      openDialogs.splice(openDialogs.indexOf(id), 1);
    };
  }, []);

  useEffect(() => {
    const previous = document.activeElement;
    const first = panel.current?.querySelector("[autofocus]") || panel.current?.querySelector(FOCUSABLE);
    (first || panel.current)?.focus();
    document.body.classList.add("no-scroll");
    return () => {
      if (!openDialogs.length) document.body.classList.remove("no-scroll");
      if (previous && typeof previous.focus === "function") previous.focus();
    };
  }, []);

  function onKeyDown(event) {
    if (event.key !== "Tab" || !panel.current) return;
    const items = [...panel.current.querySelectorAll(FOCUSABLE)];
    if (!items.length) return;
    const [firstItem, lastItem] = [items[0], items[items.length - 1]];
    if (event.shiftKey && document.activeElement === firstItem) {
      event.preventDefault();
      lastItem.focus();
    } else if (!event.shiftKey && document.activeElement === lastItem) {
      event.preventDefault();
      firstItem.focus();
    }
  }

  // Rendered at the end of <body> so a dialog opened from inside an animated
  // or scrolling panel still covers the whole window.
  return createPortal(
    <div
      className={`overlay overlay-${variant} ${closing ? "is-closing" : ""}`}
      onMouseDown={(event) => event.target === event.currentTarget && requestClose()}
      onKeyDown={onKeyDown}
    >
      <section
        ref={panel}
        tabIndex={-1}
        className={`modal modal-${variant} ${wide ? "modal-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="modal-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p className="muted small">{subtitle}</p>}
          </div>
          <button className="icon-btn" onClick={requestClose} aria-label="Close"><Icon name="x" /></button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-foot">{footer}</footer>}
      </section>
    </div>,
    document.body
  );
}

export function ConfirmDialog({ title, message, confirmLabel = "Confirm", danger = false, onConfirm, onCancel }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <>
          <button className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
          <button
            className={`btn ${danger ? "btn-danger" : "btn-primary"}`}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try { await onConfirm(); } finally { setBusy(false); }
            }}
          >
            {busy ? "Working..." : confirmLabel}
          </button>
        </>
      }
    >
      <p>{message}</p>
    </Modal>
  );
}

export function Field({ label: text, hint, error, children }) {
  return (
    <label className={`field ${error ? "has-error" : ""}`}>
      <span>{text}</span>
      {children}
      {error ? <small className="field-error" role="alert">{error}</small> : hint && <small>{hint}</small>}
    </label>
  );
}

// Keyboard-accessible tabs (arrow keys move between tabs).
export function Tabs({ tabs, value, onChange, label: ariaLabel = "Sections" }) {
  const refs = useRef([]);
  function onKeyDown(event, index) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + tabs.length) % tabs.length;
    onChange(tabs[next][0]);
    refs.current[next]?.focus();
  }
  return (
    <div className="tabs" role="tablist" aria-label={ariaLabel}>
      {tabs.map(([key, text, count], index) => (
        <button
          key={key}
          ref={(element) => { refs.current[index] = element; }}
          role="tab"
          aria-selected={value === key}
          tabIndex={value === key ? 0 : -1}
          className={value === key ? "active" : ""}
          onClick={() => onChange(key)}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          {text}
          {count !== undefined && count !== null && <span className="tab-count">{count}</span>}
        </button>
      ))}
    </div>
  );
}

export function TabPanel({ id, children }) {
  return <div key={id} className="tab-panel" role="tabpanel">{children}</div>;
}

const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);

const TOAST_ICON = { success: "check", error: "alert", info: "info" };

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const counter = useRef(0);
  const dismiss = useCallback((id) => {
    setToasts((current) => current.map((toast) => (toast.id === id ? { ...toast, leaving: true } : toast)));
    setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), prefersReducedMotion() ? 0 : 220);
  }, []);
  const notify = useCallback((type, message) => {
    counter.current += 1;
    const id = counter.current;
    setToasts((current) => [...current.slice(-3), { id, type, message }]);
    setTimeout(() => dismiss(id), type === "error" ? 8000 : 4000);
  }, [dismiss]);
  return (
    <ToastContext.Provider value={notify}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.type} ${toast.leaving ? "is-leaving" : ""}`} role={toast.type === "error" ? "alert" : "status"}>
            <Icon name={TOAST_ICON[toast.type] || "info"} />
            <span>{toast.message}</span>
            <button className="toast-close" onClick={() => dismiss(toast.id)} aria-label="Dismiss notification"><Icon name="x" /></button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// Stroke icons on a 24px grid, one visual family across the product.
const ICONS = {
  dashboard: "M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z",
  orders: "M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4zM3 6h18M16 10a4 4 0 01-8 0",
  customers: "M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75",
  credit: "M3 5h18a2 2 0 012 2v10a2 2 0 01-2 2H3a2 2 0 01-2-2V7a2 2 0 012-2zM1 10h22M5 15h4",
  products: "M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16zM3.3 7L12 12l8.7-5M12 22V12",
  conversations: "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z",
  logout: "M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9",
  refresh: "M23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0114.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0020.5 15",
  reports: "M18 20V10M12 20V4M6 20v-6",
  settings: "M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z",
  menu: "M3 6h18M3 12h18M3 18h18",
  chevronLeft: "M15 18l-6-6 6-6",
  chevronRight: "M9 18l6-6-6-6",
  chevronDown: "M6 9l6 6 6-6",
  alert: "M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0zM12 9v4M12 17h.01",
  check: "M22 11.08V12a10 10 0 11-5.93-9.14M22 4L12 14.01l-3-3",
  info: "M12 22a10 10 0 100-20 10 10 0 000 20zM12 16v-4M12 8h.01",
  x: "M18 6L6 18M6 6l12 12",
  search: "M11 19a8 8 0 100-16 8 8 0 000 16zM21 21l-4.35-4.35",
  download: "M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3",
  plus: "M12 5v14M5 12h14",
  user: "M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2M12 11a4 4 0 100-8 4 4 0 000 8z",
  clock: "M12 22a10 10 0 100-20 10 10 0 000 20zM12 6v6l4 2",
  trend: "M23 6l-9.5 9.5-5-5L1 18M17 6h6v6",
  inbox: "M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z",
  image: "M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2zM8.5 10a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM21 15l-5-5L5 21",
  mic: "M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3zM19 10v2a7 7 0 01-14 0v-2M12 19v4M8 23h8",
  file: "M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M16 13H8M16 17H8",
  layers: "M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5",
  wallet: "M20 12V8H6a2 2 0 010-4h12v4M4 6v12a2 2 0 002 2h14v-4M18 12a2 2 0 000 4h4v-4z",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  eye: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12zM12 15a3 3 0 100-6 3 3 0 000 6z",
  eyeOff: "M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19M14.12 14.12a3 3 0 11-4.24-4.24M1 1l22 22",
  mail: "M4 4h16a2 2 0 012 2v12a2 2 0 01-2 2H4a2 2 0 01-2-2V6a2 2 0 012-2zM22 6l-10 7L2 6",
  lock: "M5 11h14a2 2 0 012 2v7a2 2 0 01-2 2H5a2 2 0 01-2-2v-7a2 2 0 012-2zM7 11V7a5 5 0 0110 0v4",
  tag: "M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01",
  link: "M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71",
};

export function Icon({ name, size }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name] || ICONS.info} />
    </svg>
  );
}

// Loads data with loading/error state and a reload function.
export function useLoad(loader, deps) {
  const [state, setState] = useState({ data: null, loading: true, error: "" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState((current) => ({ ...current, loading: true, error: "" }));
    loader().then(
      (data) => !cancelled && setState({ data, loading: false, error: "" }),
      (error) => !cancelled && setState({ data: null, loading: false, error: error.message })
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { ...state, reload: () => setTick((value) => value + 1) };
}

// Closes a popover when clicking outside it or pressing Escape.
export function useDismiss(ref, open, onClose) {
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event) => ref.current && !ref.current.contains(event.target) && onClose();
    const onKey = (event) => event.key === "Escape" && onClose();
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [ref, open, onClose]);
}
