// Agent API — one Vercel function. The action is the path suffix, which
// vercel.json rewrites onto this function as ?action=<suffix>:
//   POST /api/agents/register  → create a claim, return code + api_key + connect_url
//   GET  /api/agents/status    → what the claimed account has posted / free left
//   POST /api/agents/submit    → queue a clip_request job, or watch a channel
//   GET  /api/agents/report    → last-7-days posting summary + a message seed
//
// Agents authenticate with `Authorization: Bearer <api_key>`. We store only the
// key's SHA-256 hash (agent_claims.api_key_hash); the plaintext key is shown
// once at registration and never again. A registration is unclaimed until a
// human signs up through connect_url, which binds the claim to their account
// (see api/signup.js). Underscore helpers aside, this is the only agent route.
const crypto = require('crypto');
const { q, configured } = require('./_db');

const SITE = 'https://www.clipsdoneforyou.com';
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// url-safe, no look-alike characters (0/O, 1/l/I)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

function randCode() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return 'agt_' + s;
}
function ipOf(req) {
  const xff = req.headers['x-forwarded-for'];
  return (xff ? String(xff).split(',')[0] : (req.socket && req.socket.remoteAddress) || '').trim();
}
function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  return {};
}
async function authClaim(req) {
  const h = req.headers['authorization'] || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const r = await q('SELECT * FROM agent_claims WHERE api_key_hash = $1 AND revoked = false', [sha256(m[1].trim())]);
  return r.rows[0] || null;
}

module.exports = async (req, res) => {
  if (!configured()) { res.status(501).json({ error: 'not_configured' }); return; }
  const action = String((req.query && req.query.action) || '').toLowerCase();

  try {
    // ---------- POST /register  (no auth; 5 per IP per day) ----------
    if (action === 'register' && req.method === 'POST') {
      const ip = ipOf(req);
      const rl = await q(
        "SELECT count(*)::int AS n FROM agent_claims WHERE ip = $1 AND created_at > now() - interval '1 day'",
        [ip]);
      if (rl.rows[0].n >= 5) {
        res.status(429).json({ error: 'rate_limited', detail: 'Max 5 registrations per IP per day.' }); return;
      }
      const b = body(req);
      const agentName = (typeof b.agent_name === 'string' ? b.agent_name.trim() : '').slice(0, 120) || null;
      const contact = (typeof b.contact === 'string' ? b.contact.trim() : '').slice(0, 200) || null;
      const apiKey = 'cdfy_' + crypto.randomBytes(24).toString('base64url');
      let code;
      for (let i = 0; i < 5; i++) {
        code = randCode();
        try {
          await q('INSERT INTO agent_claims(code, api_key_hash, agent_name, contact, ip) VALUES ($1,$2,$3,$4,$5)',
            [code, sha256(apiKey), agentName, contact, ip]);
          break;
        } catch (e) {
          if (i === 4 || !/duplicate key/i.test(e.message)) throw e; // retry only on a code collision
        }
      }
      res.status(200).json({ claim_code: code, api_key: apiKey, connect_url: SITE + '/claim/' + code });
      return;
    }

    // ---------- everything below requires a valid Bearer key ----------
    const claim = await authClaim(req);
    if (!claim) { res.status(401).json({ error: 'unauthorized' }); return; }

    // ---------- GET /status ----------
    if (action === 'status' && req.method === 'GET') {
      if (!claim.user_id) { res.status(200).json({ claimed: false }); return; }
      const uid = claim.user_id;
      const [u, ch, posted, clips] = await Promise.all([
        q('SELECT plan FROM users WHERE id = $1', [uid]),
        q("SELECT handle FROM channel_settings WHERE user_id = $1 AND handle IS NOT NULL ORDER BY platform LIMIT 1", [uid]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status = 'posted'", [uid]),
        q("SELECT COALESCE(NULLIF(title,''), source_title) AS title, url FROM clips WHERE user_id = $1 AND status = 'posted' ORDER BY posted_at DESC NULLS LAST, id DESC LIMIT 10", [uid]),
      ]);
      const plan = (u.rows[0] && u.rows[0].plan) || 'free';
      const postedN = posted.rows[0].n;
      const channel = (ch.rows[0] && ch.rows[0].handle) || null;
      const freeRemaining = plan === 'free' ? Math.max(0, 10 - postedN) : null;
      const next_step = !channel
        ? 'Connect a channel to start posting.'
        : (plan === 'free' && freeRemaining === 0
            ? 'Free clips used up — subscribe to keep posting.'
            : 'Submit a source video URL to generate clips.');
      res.status(200).json({
        claimed: true,
        channel,
        posted: postedN,
        free_remaining: freeRemaining,
        clips: clips.rows.map((c) => ({ title: c.title, url: c.url })),
        next_step,
      });
      return;
    }

    // ---------- POST /submit  { source_url } | { watch_channel } ----------
    if (action === 'submit' && req.method === 'POST') {
      if (!claim.user_id) { res.status(409).json({ error: 'not_claimed' }); return; }
      const uid = claim.user_id;
      const b = body(req);
      const rl = await q(
        "SELECT count(*)::int AS n FROM jobs WHERE user_id = $1 AND payload->>'via' = 'agent' AND created_at > now() - interval '1 day'",
        [uid]);
      if (rl.rows[0].n >= 10) {
        res.status(429).json({ error: 'rate_limited', detail: 'Max 10 submits per account per day.' }); return;
      }
      if (typeof b.watch_channel === 'string' && b.watch_channel.trim()) {
        const src = b.watch_channel.trim().slice(0, 500);
        await q('INSERT INTO watch_channels(user_id, source, active) VALUES ($1,$2,true) ON CONFLICT (user_id, source) DO UPDATE SET active = true', [uid, src]);
        res.status(200).json({ ok: true, watching: src });
        return;
      }
      const url = typeof b.source_url === 'string' ? b.source_url.trim() : '';
      if (!url) { res.status(400).json({ error: 'bad_request', detail: 'source_url or watch_channel required.' }); return; }
      const payload = JSON.stringify({ url, count: 3, via: 'agent', agent_code: claim.code });
      const j = await q("INSERT INTO jobs(user_id, type, payload, status, priority) VALUES ($1,'clip_request',$2::jsonb,'queued',40) RETURNING id", [uid, payload]);
      res.status(200).json({ job_id: j.rows[0].id });
      return;
    }

    // ---------- GET /report ----------
    if (action === 'report' && req.method === 'GET') {
      if (!claim.user_id) { res.status(409).json({ error: 'not_claimed' }); return; }
      const uid = claim.user_id;
      const [u, total, win, winClips] = await Promise.all([
        q('SELECT plan FROM users WHERE id = $1', [uid]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status = 'posted'", [uid]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status = 'posted' AND posted_at > now() - interval '7 days'", [uid]),
        q("SELECT COALESCE(NULLIF(title,''), source_title) AS title, url FROM clips WHERE user_id = $1 AND status = 'posted' AND posted_at > now() - interval '7 days' ORDER BY posted_at DESC LIMIT 50", [uid]),
      ]);
      const plan = (u.rows[0] && u.rows[0].plan) || 'free';
      const postedWindow = win.rows[0].n;
      const freeRemaining = plan === 'free' ? Math.max(0, 10 - total.rows[0].n) : null;
      const freeMsg = freeRemaining == null ? '' : ' ' + freeRemaining + ' free clips left.';
      res.status(200).json({
        period: 'last_7_days',
        posted: postedWindow,
        clips: winClips.rows.map((c) => ({ title: c.title, url: c.url })),
        free_remaining: freeRemaining,
        message_seed: postedWindow + ' new clips posted this week.' + freeMsg,
      });
      return;
    }

    res.status(404).json({ error: 'not_found' });
  } catch (e) {
    res.status(500).json({ error: 'server_error' });
  }
};
