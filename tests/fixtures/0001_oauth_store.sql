-- dOAuth token store on D1 (roadmap Phase 2): the tables behind src/oauth-provider.ts's D1 store,
-- shared by every dOAuth server (doauth.org, algorand-remote-mcp, algorand-remote-mcp-lite), as the
-- `oauth-kv` namespace is today. doauth's client-worker owns this schema: apply it once, with
-- `wrangler d1 migrations apply <database> --remote` from client-worker.
--
-- Each record is kept whole as JSON in `record`, exactly as the KV value it replaces, next to the
-- columns the store's conditional writes, joins and cleanup need. Times are Unix seconds.

-- KV `client:<client_id>`
CREATE TABLE oauth_clients (
  client_id     TEXT PRIMARY KEY,
  record        TEXT NOT NULL,              -- ClientInfo JSON
  registered_at INTEGER NOT NULL,           -- ClientInfo.registrationDate (or the migration time)
  last_used_at  INTEGER,                    -- last code or token issued for it, to the hour; NULL: never used
  pinned        INTEGER NOT NULL DEFAULT 0  -- 1: never removed by the cleanup (the landing page's client)
);
CREATE INDEX oauth_clients_unused ON oauth_clients (pinned, last_used_at, registered_at);

-- KV `grant:<user_id>:<grant_id>`
CREATE TABLE oauth_grants (
  user_id                   TEXT NOT NULL,
  grant_id                  TEXT NOT NULL,
  client_id                 TEXT NOT NULL,  -- no foreign key: grants without a client record exist (orphans)
  record                    TEXT NOT NULL,  -- Grant JSON
  auth_code_id              TEXT,           -- Grant.authCodeId, while the code is unexchanged
  refresh_token_id          TEXT,           -- Grant.refreshTokenId
  previous_refresh_token_id TEXT,           -- Grant.previousRefreshTokenId
  created_at                INTEGER NOT NULL,
  expires_at                INTEGER,        -- an unexchanged code's grant: 10 minutes; NULL: permanent
  PRIMARY KEY (user_id, grant_id)
);
CREATE INDEX oauth_grants_client ON oauth_grants (client_id);
CREATE INDEX oauth_grants_expiry ON oauth_grants (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX oauth_grants_created ON oauth_grants (created_at);

-- KV `token:<user_id>:<grant_id>:<token_id>` (access tokens; refresh tokens live in their grant)
CREATE TABLE oauth_tokens (
  user_id    TEXT NOT NULL,
  grant_id   TEXT NOT NULL,
  token_id   TEXT NOT NULL,                 -- SHA-256 of the whole token, hex
  record     TEXT NOT NULL,                 -- Token JSON
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, grant_id, token_id),
  FOREIGN KEY (user_id, grant_id) REFERENCES oauth_grants (user_id, grant_id) ON DELETE CASCADE
);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens (expires_at);
