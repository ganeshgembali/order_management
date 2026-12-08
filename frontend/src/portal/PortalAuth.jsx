import { useEffect, useState } from "react";
import { Icon, Spinner } from "../components/ui.jsx";
import { LogoMark } from "../components/Brand.jsx";
import { portalRequest } from "./portalApi.js";
import { Link, navigate } from "./shared.jsx";

function AuthFrame({ title, subtitle, children }) {
  return (
    <main className="portal-auth">
      <div className="portal-auth-card">
        <div className="portal-auth-brand"><LogoMark size={34} /><span>TradeFlow<b> AI</b></span></div>
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
        {children}
      </div>
      <p className="portal-auth-foot muted small">Wholesale ordering for registered customers</p>
    </main>
  );
}

function PasswordInput({ id, value, onChange, autoComplete, placeholder, disabled, invalid, describedBy }) {
  const [show, setShow] = useState(false);
  return (
    <div className="input-icon has-action">
      <Icon name="lock" />
      <input
        id={id}
        type={show ? "text" : "password"}
        value={value}
        onChange={onChange}
        autoComplete={autoComplete}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        required
      />
      <button type="button" className="input-action" onClick={() => setShow((current) => !current)} aria-label={show ? "Hide password" : "Show password"} aria-pressed={show}>
        <Icon name={show ? "eyeOff" : "eye"} />
      </button>
    </div>
  );
}

export function PortalLogin({ onSignedIn, notice }) {
  const [identifier, setIdentifier] = useState(() => new URLSearchParams(window.location.search).get("email") || "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);
  const missing = !identifier.trim() ? "Enter your email address or phone number." : !password ? "Enter your password." : "";

  async function submit(event) {
    event.preventDefault();
    setTouched(true);
    if (missing || busy) return;
    setBusy(true);
    setError("");
    try {
      const session = await portalRequest("/auth/login", { method: "POST", body: { identifier: identifier.trim(), password } });
      onSignedIn(session);
    } catch (requestError) {
      setError(requestError.status === 429 && requestError.retryAfter
        ? `Too many sign-in attempts. Please try again in ${Math.max(1, Math.ceil(requestError.retryAfter / 60))} minute(s).`
        : requestError.message);
      setPassword("");
      setBusy(false);
    }
  }

  return (
    <AuthFrame title="Sign in to order" subtitle="Use the email or phone number your supplier set up for you.">
      <form className="portal-form" onSubmit={submit} noValidate>
        {notice && !error && <div className="alert-box warn" role="status"><Icon name="clock" /> {notice}</div>}
        <label className="field">
          <span>Email or phone number</span>
          <div className="input-icon">
            <Icon name="user" />
            <input
              value={identifier}
              onChange={(event) => { setIdentifier(event.target.value); setError(""); }}
              autoComplete="username"
              inputMode="email"
              placeholder="name@business.com or +91 98765 43210"
              autoFocus
              disabled={busy}
              required
            />
          </div>
          <small>Phone numbers need the country code, for example +91.</small>
        </label>
        <label className="field">
          <span>Password</span>
          <PasswordInput value={password} onChange={(event) => { setPassword(event.target.value); setError(""); }} autoComplete="current-password" placeholder="Your password" disabled={busy} />
        </label>
        {touched && missing && <small className="field-error" role="alert">{missing}</small>}
        {error && <div className="alert-box error" role="alert"><Icon name="alert" /> {error}</div>}
        <button className="btn btn-primary btn-lg" disabled={busy}>
          {busy ? <><span className="spinner spinner-inline" aria-hidden="true" /> Signing in...</> : "Sign in"}
        </button>
        <p className="muted small">Forgot your password or don't have an account? Contact your supplier and they'll send you a link.</p>
      </form>
    </AuthFrame>
  );
}

// Reads the single-use token from the link (#token=...). The fragment is
// never sent to any server and is removed from the address bar at once.
function readToken() {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  return params.get("token") || "";
}

export function PortalSetup() {
  const [token] = useState(readToken);
  const [check, setCheck] = useState({ loading: true, data: null, error: "" });
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(null);

  useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
    if (!token) {
      setCheck({ loading: false, data: null, error: "This link is incomplete. Please open the full link you were sent." });
      return;
    }
    portalRequest("/auth/invitation", { method: "POST", body: { token } }).then(
      (data) => setCheck({ loading: false, data, error: "" }),
      (requestError) => setCheck({ loading: false, data: null, error: requestError.message })
    );
  }, [token]);

  const tooShort = password.length > 0 && password.length < 10;
  const mismatch = confirm.length > 0 && confirm !== password;

  async function submit(event) {
    event.preventDefault();
    if (busy || password.length < 10 || password !== confirm) return;
    setBusy(true);
    setError("");
    try {
      const result = await portalRequest("/auth/accept-invitation", { method: "POST", body: { token, password } });
      setDone(result);
    } catch (requestError) {
      setError(requestError.message);
      setBusy(false);
    }
  }

  if (check.loading) return <AuthFrame title="One moment..."><Spinner variant="spinner" text="Checking your link..." /></AuthFrame>;
  if (done) {
    const signIn = done.email ? `/portal/login?email=${encodeURIComponent(done.email)}` : "/portal/login";
    return (
      <AuthFrame title="You're all set" subtitle="Your password has been saved.">
        <div className="portal-form">
          <p>Sign in with {done.email ? <strong>{done.email}</strong> : "your registered phone number"} and your new password.</p>
          <button className="btn btn-primary btn-lg" onClick={() => navigate(signIn)}>Continue to sign in</button>
        </div>
      </AuthFrame>
    );
  }
  if (check.error) {
    return (
      <AuthFrame title="This link can't be used" subtitle={check.error}>
        <Link to="/portal/login" className="btn btn-lg">Go to sign in</Link>
      </AuthFrame>
    );
  }
  const reset = check.data.purpose === "RESET";
  return (
    <AuthFrame
      title={reset ? "Choose a new password" : `Welcome${check.data.customerName ? `, ${check.data.customerName}` : ""}`}
      subtitle={reset ? "Your old password will stop working." : "Set a password to start ordering online."}
    >
      <form className="portal-form" onSubmit={submit} noValidate>
        <div className="match-reason">
          You will sign in with {check.data.email ? <strong>{check.data.email}</strong> : null}
          {check.data.email && check.data.phoneLoginEnabled ? " or " : null}
          {check.data.phoneLoginEnabled ? <strong>your registered phone number</strong> : null}.
        </div>
        <label className={`field ${tooShort ? "has-error" : ""}`}>
          <span>New password</span>
          <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" placeholder="At least 10 characters" disabled={busy} invalid={tooShort} describedBy="password-help" />
          <small id="password-help" className={tooShort ? "field-error" : ""}>Use at least 10 characters. A short phrase is easy to remember.</small>
        </label>
        <label className={`field ${mismatch ? "has-error" : ""}`}>
          <span>Type it again</span>
          <PasswordInput value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" placeholder="Same password" disabled={busy} invalid={mismatch} describedBy="confirm-help" />
          {mismatch && <small id="confirm-help" className="field-error">The passwords don't match.</small>}
        </label>
        {error && <div className="alert-box error" role="alert"><Icon name="alert" /> {error}</div>}
        <button className="btn btn-primary btn-lg" disabled={busy || password.length < 10 || password !== confirm}>
          {busy ? "Saving..." : "Save password"}
        </button>
      </form>
    </AuthFrame>
  );
}
