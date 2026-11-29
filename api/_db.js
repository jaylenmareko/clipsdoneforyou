// Shared Postgres access for all API routes.
// Works with any standard Postgres connection string (Neon, Vercel Postgres,
// Supabase, etc.) supplied as DATABASE_URL. Creates the schema on first use,
// so a brand-new empty database just works — no separate migration step.
const { Pool } = require('pg');

let pool;
function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 10000,
    });
  }
  return pool;
}

let schemaReady;
function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    const p = getPool();
    await p.query(`
      CREATE TABLE IF NOT EXISTS users (
        id            text PRIMARY KEY,
        first_name    text NOT NULL,
        email         text UNIQUE NOT NULL,
        password_hash text NOT NULL,
        plan          text NOT NULL DEFAULT 'free',
        free_clips_used int NOT NULL DEFAULT 0,
        paused        boolean NOT NULL DEFAULT false,
        daily_pace    int NOT NULL DEFAULT 3,
        rules         text NOT NULL DEFAULT '',
        stripe_customer_id text,
        created_at    timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token      text PRIMARY KEY,
        user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS channel_settings (
        user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        platform     text NOT NULL,
        shorts_length text NOT NULL DEFAULT 'auto',
        medium_form  boolean NOT NULL DEFAULT false,
        PRIMARY KEY (user_id, platform)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id         bigserial PRIMARY KEY,
        user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role       text NOT NULL,
        text       text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS messages_user_idx ON messages(user_id);
      CREATE TABLE IF NOT EXISTS jobs (
        id         bigserial PRIMARY KEY,
        user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type       text NOT NULL,
        payload    jsonb NOT NULL DEFAULT '{}',
        status     text NOT NULL DEFAULT 'queued',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS jobs_user_idx ON jobs(user_id, status);
      CREATE TABLE IF NOT EXISTS clips (
        id           bigserial PRIMARY KEY,
        user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        source_title text NOT NULL,
        platform     text,
        status       text NOT NULL DEFAULT 'banked',
        created_at   timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS clips_user_idx ON clips(user_id);
      ALTER TABLE jobs  ADD COLUMN IF NOT EXISTS priority int NOT NULL DEFAULT 0;
      ALTER TABLE jobs  ADD COLUMN IF NOT EXISTS channel text;
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS url text;
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS posted_at timestamptz;
      -- per-clip editable fields (the clip's own title/description, set by the
      -- engine and editable from the Clips tab) + duration in seconds.
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS title text;
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS description text;
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS duration int;
      -- a preview image the engine renders for the clip (a frame, or the source
      -- video's thumbnail) so every card shows a real preview, not a placeholder.
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS thumbnail_url text;
      -- a playable https URL for the rendered clip (engine-hosted mp4), so the
      -- Clips tab can show a real video player per card like the clip machine.
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS video_url text;
      -- Provenance v1: the engine persists a per-clip provenance object here
      -- (source ids/hashes, in/out seconds, settings, output hash, tool, etc).
      -- Added defensively so the agent API can read it even before a backfill.
      ALTER TABLE clips ADD COLUMN IF NOT EXISTS provenance jsonb;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS journey jsonb NOT NULL DEFAULT '{}'::jsonb;
      -- Stripe billing (test pass): the active subscription, a one-time DFY
      -- purchase flag, and a past-due flag set on a failed invoice.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS dfy_purchased boolean NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS past_due boolean NOT NULL DEFAULT false;
      -- Paddle Billing (merchant of record; replaces Stripe)
      ALTER TABLE users ADD COLUMN IF NOT EXISTS paddle_customer_id text;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS paddle_subscription_id text;
      -- Agent API: a claim is an agent-owned registration that binds to one user
      -- account on signup. api_key_hash is SHA-256 of the key (key never stored).
      -- ip is kept only for registration rate-limiting. (see api/agents.js)
      ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by_agent text;
      CREATE TABLE IF NOT EXISTS agent_claims (
        code          text PRIMARY KEY,
        api_key_hash  text NOT NULL,
        agent_name    text,
        contact       text,
        user_id       text,
        ip            text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        claimed_at    timestamptz,
        revoked       boolean NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS agent_claims_keyhash_idx ON agent_claims(api_key_hash);
      CREATE INDEX IF NOT EXISTS agent_claims_ip_idx ON agent_claims(ip, created_at);
      -- agent-first: register creates a placeholder (paused, bank-everything)
      -- account the agent works against before any human claims. On signup the
      -- placeholder's clips/jobs transfer to the human. (see api/agents.js)
      ALTER TABLE agent_claims ADD COLUMN IF NOT EXISTS placeholder_user_id text;
      -- per-channel conversations: every message belongs to one conversation
      -- ('all' = All channels, or 'platform:handle' = a channel). Existing rows
      -- migrate to 'all' via the default.
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS conversation text NOT NULL DEFAULT 'all';
      CREATE INDEX IF NOT EXISTS messages_conv_idx ON messages(user_id, conversation, id);
      -- per-channel settings + the connected handle (so conversations/routing
      -- survive a disconnect). NULL pace/paused fall back to the account.
      ALTER TABLE channel_settings ADD COLUMN IF NOT EXISTS rules text NOT NULL DEFAULT '';
      ALTER TABLE channel_settings ADD COLUMN IF NOT EXISTS daily_pace int;
      ALTER TABLE channel_settings ADD COLUMN IF NOT EXISTS paused boolean;
      ALTER TABLE channel_settings ADD COLUMN IF NOT EXISTS handle text;
    `);
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

async function q(text, params) {
  // Boundary: the SITE never creates clips. Only the external engine writes
  // clips rows (and a 'posted' row only ever exists behind a real upload). The
  // site reads clips, and may UPDATE/DELETE a user's own clips (queue, retitle,
  // remove) — but it must never INSERT one. Blocked at the data layer so no
  // route, script, or future mistake can seed fake/demo clips for any user.
  if (/insert\s+into\s+clips\b/i.test(text)) {
    throw new Error('blocked: the site never inserts into clips — only the engine writes clips rows');
  }
  await ensureSchema();
  return getPool().query(text, params);
}

function configured() {
  return !!process.env.DATABASE_URL;
}

module.exports = { getPool, ensureSchema, q, configured };
