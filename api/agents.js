// Agent API — one Vercel function. The action is the path suffix, which
// vercel.json rewrites onto this function as ?action=<suffix>:
//   POST /api/agents/register  → create a placeholder account + claim; return code/key/url
//   GET  /api/agents/status    → produced clips, cap state, what the human must do
//   POST /api/agents/submit    → queue a clip_request job (no claim needed), or watch
//   GET  /api/agents/report    → last-7-days summary + a message seed
//
// Agent-first: an agent never waits on a human. register() spins up a paused
// "placeholder" user that banks everything (never posts); the agent submits and
// reads produced clips against it immediately. A human enters only at the free
// cap, to pay: signing up through connect_url transfers all the placeholder's
// clips/jobs to their real account (see api/signup.js). Agents authenticate with
// `Authorization: Bearer <api_key>`; only the key's SHA-256 hash is stored.
const crypto = require('crypto');
const { q, configured } = require('./_db');

const SITE = 'https://www.clipsdoneforyou.com';
const FREE_CAP = 10;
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
const mapClip = (c) => ({
  title: c.title, url: c.url, video_url: c.video_url, thumbnail_url: c.thumbnail_url,
  media_pending: !c.video_url,
  // Provenance v1 — the row's stored object, EXACTLY as persisted (fields never
  // renamed/filtered/reordered; nulls preserved). Missing column/row → null.
  provenance: c.provenance == null ? null : c.provenance,
});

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
      const pwHash = crypto.randomBytes(24).toString('hex'); // placeholder: not a valid hash → login impossible
      let code, placeholderId;
      for (let i = 0; i < 5; i++) {
        code = randCode();
        placeholderId = 'u_' + crypto.randomBytes(9).toString('hex');
        const email = 'agent-' + code + '@placeholder.local';
        try {
          // placeholder account: free plan, paused youtube channel → banks everything, never posts
          await q("INSERT INTO users(id, first_name, email, password_hash, plan, referred_by_agent) VALUES ($1,'',$2,$3,'free',$4)",
            [placeholderId, email, pwHash, code]);
          await q("INSERT INTO channel_settings(user_id, platform, paused) VALUES ($1,'youtube',true) ON CONFLICT (user_id, platform) DO NOTHING",
            [placeholderId]);
          await q('INSERT INTO agent_claims(code, api_key_hash, agent_name, contact, ip, placeholder_user_id) VALUES ($1,$2,$3,$4,$5,$6)',
            [code, sha256(apiKey), agentName, contact, ip, placeholderId]);
          break;
        } catch (e) {
          await q('DELETE FROM users WHERE id = $1', [placeholderId]).catch(() => {}); // roll back partial insert
          if (/duplicate key/i.test(e.message) && i < 4) continue; // code/email collision → fresh attempt
          throw e;
        }
      }
      res.status(200).json({ claim_code: code, api_key: apiKey, connect_url: SITE + '/claim/' + code });
      return;
    }

    // ---------- everything below requires a valid Bearer key ----------
    const claim = await authClaim(req);
    if (!claim) { res.status(401).json({ error: 'unauthorized' }); return; }
    const isClaimed = !!claim.user_id;
    const effId = claim.user_id || claim.placeholder_user_id; // the account the agent operates on
    const connectUrl = SITE + '/claim/' + claim.code;

    // ---------- GET /status ----------
    if (action === 'status' && req.method === 'GET') {
      const [u, ch, made, posted, clips] = await Promise.all([
        q('SELECT plan FROM users WHERE id = $1', [effId]),
        q("SELECT handle FROM channel_settings WHERE user_id = $1 AND handle IS NOT NULL ORDER BY platform LIMIT 1", [effId]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status <> 'deleted'", [effId]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status = 'posted'", [effId]),
        q("SELECT COALESCE(NULLIF(title,''), source_title) AS title, url, video_url, thumbnail_url, provenance FROM clips WHERE user_id = $1 AND status <> 'deleted' ORDER BY COALESCE(posted_at, created_at) DESC, id DESC LIMIT 10", [effId]),
      ]);
      const plan = (u.rows[0] && u.rows[0].plan) || 'free';
      const clipsMade = made.rows[0].n;
      const postedN = posted.rows[0].n;
      const channel = (ch.rows[0] && ch.rows[0].handle) || null;
      let freeRemaining, capReached;
      if (!isClaimed) { freeRemaining = Math.max(0, FREE_CAP - clipsMade); capReached = clipsMade >= FREE_CAP; }
      else if (plan === 'free') { freeRemaining = Math.max(0, FREE_CAP - postedN); capReached = postedN >= FREE_CAP; }
      else { freeRemaining = null; capReached = false; }
      let next_step;
      if (!isClaimed) {
        next_step = capReached ? 'Free cap reached — your human needs a plan to continue.'
          : (clipsMade > 0 ? 'Show your human the finished clips and the connect link.'
            : 'Submit a source video URL to generate clips.');
      } else {
        next_step = !channel ? 'Connect a channel to start posting.'
          : (plan === 'free' && freeRemaining === 0 ? 'Free clips used up — subscribe to keep posting.'
            : 'Submit a source video URL to generate clips.');
      }
      res.status(200).json({
        claimed: isClaimed,
        channel,
        posted: postedN,
        clips_made: clipsMade,
        free_remaining: freeRemaining,
        cap_reached: capReached,
        human_action_url: connectUrl,
        clips: clips.rows.map(mapClip),
        next_step,
      });
      return;
    }

    // ---------- POST /submit  { source_url } | { watch_channel } ----------
    if (action === 'submit' && req.method === 'POST') {
      const b = body(req);
      const rl = await q(
        "SELECT count(*)::int AS n FROM jobs WHERE user_id = $1 AND payload->>'via' = 'agent' AND created_at > now() - interval '1 day'",
        [effId]);
      if (rl.rows[0].n >= 10) {
        res.status(429).json({ error: 'rate_limited', detail: 'Max 10 submits per account per day.' }); return;
      }
      // watching is a post-claim feature — it needs a real human account
      if (typeof b.watch_channel === 'string' && b.watch_channel.trim()) {
        if (!isClaimed) { res.status(409).json({ error: 'not_claimed' }); return; }
        const src = b.watch_channel.trim().slice(0, 500);
        await q('INSERT INTO watch_channels(user_id, source, active) VALUES ($1,$2,true) ON CONFLICT (user_id, source) DO UPDATE SET active = true', [claim.user_id, src]);
        res.status(200).json({ ok: true, watching: src });
        return;
      }
      const url = typeof b.source_url === 'string' ? b.source_url.trim() : '';
      if (!url) { res.status(400).json({ error: 'bad_request', detail: 'source_url or watch_channel required.' }); return; }
      // production cap: an unclaimed agent may bank up to FREE_CAP clips before a human must pay
      if (!isClaimed) {
        const made = await q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status <> 'deleted'", [effId]);
        if (made.rows[0].n >= FREE_CAP) {
          res.status(403).json({ error: 'free_cap_reached', human_action_url: connectUrl }); return;
        }
      }
      const payload = JSON.stringify({ url, count: 3, via: 'agent', agent_code: claim.code });
      const j = await q("INSERT INTO jobs(user_id, type, payload, status, priority) VALUES ($1,'clip_request',$2::jsonb,'queued',40) RETURNING id", [effId, payload]);
      res.status(200).json({ job_id: j.rows[0].id });
      return;
    }

    // ---------- GET /report ----------
    if (action === 'report' && req.method === 'GET') {
      const [u, totalPosted, made, win, winClips] = await Promise.all([
        q('SELECT plan FROM users WHERE id = $1', [effId]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status = 'posted'", [effId]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status <> 'deleted'", [effId]),
        q("SELECT count(*)::int AS n FROM clips WHERE user_id = $1 AND status = 'posted' AND posted_at > now() - interval '7 days'", [effId]),
        q("SELECT COALESCE(NULLIF(title,''), source_title) AS title, url, video_url, thumbnail_url, provenance FROM clips WHERE user_id = $1 AND status <> 'deleted' AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 50", [effId]),
      ]);
      const plan = (u.rows[0] && u.rows[0].plan) || 'free';
      const clipsMade = made.rows[0].n;
      const postedWindow = win.rows[0].n;
      let freeRemaining, capReached;
      if (!isClaimed) { freeRemaining = Math.max(0, FREE_CAP - clipsMade); capReached = clipsMade >= FREE_CAP; }
      else if (plan === 'free') { freeRemaining = Math.max(0, FREE_CAP - totalPosted.rows[0].n); capReached = totalPosted.rows[0].n >= FREE_CAP; }
      else { freeRemaining = null; capReached = false; }
      const freeMsg = freeRemaining == null ? '' : ' ' + freeRemaining + ' free clips left.';
      res.status(200).json({
        period: 'last_7_days',
        posted: postedWindow,
        clips_made: clipsMade,
        clips: winClips.rows.map(mapClip),
        free_remaining: freeRemaining,
        cap_reached: capReached,
        human_action_url: connectUrl,
        message_seed: postedWindow + ' new clips posted this week.' + freeMsg,
      });
      return;
    }

    res.status(404).json({ error: 'not_found' });
  } catch (e) {
    res.status(500).json({ error: 'server_error' });
  }
};
