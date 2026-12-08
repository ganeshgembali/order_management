const express = require("express");
const { login, requireAdminSession, revokeSession, revokeAllAdminSessions } = require("../services/authService");
const { audit } = require("../services/auditService");

const router = express.Router();

// Credentials and tokens are never logged.
router.post("/login", express.json({ limit: "4kb" }), async (req, res, next) => {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.slice(0, 320) : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!email || !password) {
      return res.status(400).json({ error: "Enter your email address and password." });
    }
    const result = await login({ email, password, ip: req.ip });
    res.setHeader("Cache-Control", "no-store");
    if (!result.ok) {
      if (result.retryAfter) res.setHeader("Retry-After", String(result.retryAfter));
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ token: result.token, expiresAt: result.expiresAt, email: result.email });
  } catch (error) {
    return next(error);
  }
});

router.post("/logout", requireAdminSession, async (req, res, next) => {
  try {
    if (req.admin.session) await revokeSession(req.admin.session);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// Ends every admin session, on every device, including this one.
router.post("/logout-all", requireAdminSession, async (req, res, next) => {
  try {
    const ended = await revokeAllAdminSessions();
    await audit("ADMIN_SIGNED_OUT_EVERYWHERE", {
      actor: req.admin.email,
      entityType: "Admin",
      summary: `All admin sessions ended (${ended})`,
    });
    res.json({ ok: true, ended });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
