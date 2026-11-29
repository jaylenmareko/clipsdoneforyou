// POST /api/signup  { email, password }
// Creates a real account (password hashed with bcrypt, never stored plaintext),
// opens a session, and sets the httpOnly cookie. The user id doubles as the
// stable Upload-Post profile username used by /api/connect.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { q, configured } = require('./_db');
const { createSession, setSessionCookie } = require('./_auth');

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'method_not_allowed' }); return; }
  if (!configured()) { res.status(501).json({ error: 'not_configured' }); return; }

  const { email, password } = req.body || {};
  const em = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(em) || typeof password !== 'string' || password.length < 6) {
    res.status(400).json({ error: 'bad_request' }); return;
  }

  try {
    const exists = await q('SELECT 1 FROM users WHERE email = $1', [em]);
    if (exists.rows.length) { res.status(409).json({ error: 'email_taken' }); return; }

    const id = 'u_' + crypto.randomBytes(9).toString('hex');
    const hash = await bcrypt.hash(password, 10);
    // No name is collected. first_name stays in the schema (NOT NULL) but we
    // write '' and never read it — identity is email + password only.
    await q("INSERT INTO users(id, first_name, email, password_hash) VALUES ($1,'',$2,$3)",
      [id, em, hash]);

    // Agent claim binding: if this signup came through an agent's connect link
    // (/claim/<code>), bind that claim to the new account — first come only, so
    // a code that is already claimed is ignored. Never block signup on this.
    const ref = typeof (req.body && req.body.ref) === 'string' ? req.body.ref.trim() : '';
    if (/^agt_[A-Za-z0-9]+$/.test(ref)) {
      try {
        const bound = await q(
          'UPDATE agent_claims SET user_id = $1, claimed_at = now() WHERE code = $2 AND user_id IS NULL AND revoked = false RETURNING code, placeholder_user_id',
          [id, ref]);
        if (bound.rows.length) {
          await q('UPDATE users SET referred_by_agent = $1 WHERE id = $2', [ref, id]);
          // Transfer the agent's pre-made work (banked clips + queued jobs) from
          // the placeholder account to this real human, then retire the
          // placeholder's channel so it can never post. The placeholder user row
          // is left in place (merged), only its channel is removed.
          const pid = bound.rows[0].placeholder_user_id;
          if (pid && pid !== id) {
            await q('UPDATE clips SET user_id = $1 WHERE user_id = $2', [id, pid]);
            await q('UPDATE jobs  SET user_id = $1 WHERE user_id = $2', [id, pid]);
            await q('DELETE FROM channel_settings WHERE user_id = $1', [pid]);
          }
        }
      } catch (e) { /* claim binding is best-effort; the account still succeeds */ }
    }

    const token = await createSession(id);
    setSessionCookie(res, token);
    res.status(200).json({ ok: true, user: { id, email: em, plan: 'free' } });
  } catch (e) {
    res.status(500).json({ error: 'server_error' });
  }
};
