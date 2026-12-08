import { useState } from "react";
import { ConfirmDialog, ErrorState, Field, Icon, Spinner, StatusBadge, formatDateTime, useLoad, useToast } from "./ui.jsx";

const ACCESS_LABEL = {
  NOT_INVITED: ["NEUTRAL", "Not invited"],
  INVITED: ["PENDING", "Invited, password not set"],
  ACTIVE: ["ACTIVE", "Active"],
  SUSPENDED: ["SUSPENDED", "Suspended"],
};
const INVITE_LABEL = {
  PENDING: ["PENDING", "Link not used yet"],
  USED: ["ACTIVE", "Link used"],
  EXPIRED: ["NEUTRAL", "Link expired"],
  REPLACED: ["NEUTRAL", "Replaced by a newer link"],
};

export function portalStatusBadge(status) {
  const [tone, text] = ACCESS_LABEL[status] || ACCESS_LABEL.NOT_INVITED;
  return <StatusBadge status={tone} text={text} />;
}

// The link is built here from this site's address; the token is shown only
// once and never stored by the dashboard.
function setupLink(token) {
  return `${window.location.origin}/portal/setup#token=${encodeURIComponent(token)}`;
}

function LinkBox({ link, expiresAt, onDone }) {
  const [copied, setCopied] = useState(false);
  const notify = useToast();
  async function copy() {
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
      notify("success", "Link copied. Send it to the customer.");
    } catch {
      notify("info", "Select the link and copy it.");
    }
  }
  return (
    <div className="alert-box ok" role="status" style={{ display: "grid", gap: 8 }}>
      <strong>{link.purpose === "RESET" ? "Password link ready" : "Invitation link ready"}</strong>
      <span>Send this link to the customer (for example by email or SMS). It works once and expires on {formatDateTime(expiresAt)}. It is not shown again.</span>
      <div className="chip-input">
        <input readOnly value={link.url} aria-label="Set-up link" onFocus={(event) => event.target.select()} />
        <button type="button" className="btn btn-primary" onClick={copy}><Icon name="link" /> {copied ? "Copied" : "Copy link"}</button>
      </div>
      <button type="button" className="btn btn-sm btn-ghost" style={{ justifySelf: "start" }} onClick={onDone}>Done</button>
    </div>
  );
}

export default function PortalAccess({ api, customer }) {
  const id = customer._id;
  const { data, loading, error, reload } = useLoad(() => api(`/api/admin/customers/${id}/portal`), [id]);
  const [email, setEmail] = useState("");
  const [phoneLogin, setPhoneLogin] = useState(null);
  const [busy, setBusy] = useState("");
  const [link, setLink] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const notify = useToast();

  if (loading && !data) return <Spinner rows={3} />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  const phoneAllowed = phoneLogin ?? data.phoneLoginEnabled ?? false;
  const emailValue = email || data.email || "";

  async function run(action, path, body = {}, message) {
    setBusy(action);
    try {
      const result = await api(`/api/admin/customers/${id}/portal/${path}`, { method: "POST", body });
      if (result.token) setLink({ url: setupLink(result.token), purpose: result.purpose, expiresAt: result.expiresAt });
      if (message) notify("success", message);
      reload();
    } catch (requestError) {
      notify("error", requestError.message);
    } finally {
      setBusy("");
      setConfirm(null);
    }
  }

  function invite(event) {
    event.preventDefault();
    run("invite", "invite", { email: emailValue.trim() || undefined, phoneLoginEnabled: phoneAllowed });
  }

  const invitation = data.invitation;
  const [inviteTone, inviteText] = invitation ? INVITE_LABEL[invitation.status] || ["NEUTRAL", invitation.status] : [];

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {!data.portalConfigured && (
        <div className="alert-box warn"><Icon name="alert" /> The customer portal is not set up on the server yet. Ask whoever manages hosting to set PORTAL_SESSION_SECRET on the backend.</div>
      )}
      <dl className="kv">
        <div><dt>Portal access</dt><dd>{portalStatusBadge(data.status)}</dd></div>
        <div><dt>Sign-in email</dt><dd>{data.email || <span className="muted">Not set</span>}</dd></div>
        <div><dt>Sign in with phone</dt><dd>{data.phoneLoginEnabled ? `Yes (${customer.whatsappPhone})` : "No"}</dd></div>
        <div><dt>Last signed in</dt><dd>{data.lastLoginAt ? formatDateTime(data.lastLoginAt) : <span className="muted">Never</span>}</dd></div>
        <div><dt>Signed-in devices</dt><dd>{data.activeSessions ?? "-"}</dd></div>
        {invitation && <div><dt>Latest link</dt><dd><StatusBadge status={inviteTone} text={inviteText} /><div className="muted small">{invitation.status === "PENDING" ? `Expires ${formatDateTime(invitation.expiresAt)}` : invitation.usedAt ? `Used ${formatDateTime(invitation.usedAt)}` : `Created ${formatDateTime(invitation.createdAt)}`}</div></dd></div>}
      </dl>
      {data.status === "SUSPENDED" && data.suspendedReason && <div className="alert-box warn">Suspended: {data.suspendedReason}</div>}

      {link && <LinkBox link={link} expiresAt={link.expiresAt} onDone={() => setLink(null)} />}

      {data.status !== "SUSPENDED" && (
        <form className="card" onSubmit={invite}>
          <div className="card-head"><h2>{data.status === "NOT_INVITED" ? "Enable Customer Portal Access" : "Sign-in details"}</h2></div>
          <div className="card-body" style={{ display: "grid", gap: 12 }}>
            <p className="muted small">The customer gets a link to set their own password. You never see or choose their password.</p>
            <Field label="Customer's email address" hint="Used to sign in. Optional if phone sign-in is allowed.">
              <input type="email" value={emailValue} onChange={(event) => setEmail(event.target.value)} maxLength={254} placeholder="name@business.com" autoComplete="off" />
            </Field>
            <label className="check">
              <input type="checkbox" checked={phoneAllowed} onChange={(event) => setPhoneLogin(event.target.checked)} />
              Allow sign-in with their registered WhatsApp number ({customer.whatsappPhone}). Only tick this if you have confirmed the number belongs to them.
            </label>
            <div className="row-actions">
              <button className="btn btn-primary" disabled={Boolean(busy) || (!emailValue.trim() && !phoneAllowed)}>
                <Icon name="link" /> {busy === "invite" ? "Creating link..." : data.status === "NOT_INVITED" ? "Create invitation link" : "Save and create a new link"}
              </button>
            </div>
          </div>
        </form>
      )}

      {data.status !== "NOT_INVITED" && (
        <div className="row-actions" style={{ flexWrap: "wrap" }}>
          {data.status === "ACTIVE" && (
            <button className="btn" disabled={Boolean(busy)} onClick={() => run("reset", "reset-link", {}, null)}>
              <Icon name="lock" /> Create password reset link
            </button>
          )}
          <button className="btn" disabled={Boolean(busy) || !data.activeSessions} onClick={() => setConfirm("revoke")}>
            <Icon name="logout" /> Sign out all devices
          </button>
          {data.status === "SUSPENDED" ? (
            <button className="btn btn-primary" disabled={Boolean(busy)} onClick={() => run("enable", "enable", {}, "Portal access turned back on.")}>Turn access back on</button>
          ) : (
            <button className="btn btn-danger" disabled={Boolean(busy)} onClick={() => setConfirm("suspend")}>Suspend access</button>
          )}
        </div>
      )}

      {confirm === "suspend" && (
        <ConfirmDialog
          title="Suspend portal access?"
          message="The customer is signed out at once and cannot sign in until you turn access back on. Their orders and records are kept."
          confirmLabel="Suspend access"
          danger
          onCancel={() => setConfirm(null)}
          onConfirm={() => run("suspend", "suspend", {}, "Portal access suspended.")}
        />
      )}
      {confirm === "revoke" && (
        <ConfirmDialog
          title="Sign the customer out everywhere?"
          message="Every device the customer is signed in on is signed out. They can sign in again with their password."
          confirmLabel="Sign out all devices"
          onCancel={() => setConfirm(null)}
          onConfirm={() => run("revoke", "revoke-sessions", {}, "The customer has been signed out on all devices.")}
        />
      )}
    </div>
  );
}
