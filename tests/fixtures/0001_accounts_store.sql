-- dOAuth account store on D1 (roadmap Phase 2): the `doauth-accounts` database, which replaces the
-- `vault-entities` KV namespace (binding VAULT_ENTITIES). Read by client-worker, vault-worker, the
-- three Algorand MCP servers and x-cron-worker; written only by client-worker and vault-worker (the
-- owner's decision, 2026-12-01). vault-worker owns this schema: apply it once, with
-- `wrangler d1 migrations apply doauth-accounts --remote` from vault-worker. The claim protocol that
-- uses it is in src/accounts-store.mjs (the same file in client-worker/src). Times are Unix seconds.

-- KV `<provider>--<name>` → entity ID, and the provisioning claim (run-1 audit lead 6): a row is
-- inserted before any Vault call, so two first requests for one name can't both create an account
CREATE TABLE vault_accounts (
  provider    TEXT NOT NULL,   -- google | github | twitter | linkedin | algorand
  name        TEXT NOT NULL,   -- the email, X username or Algorand address
  entity_id   TEXT,            -- the Vault entity ID; NULL while the claim is provisioning
  uuid        TEXT,            -- chosen with the claim: entity, alias, role and Transit key name
  claim_token TEXT,            -- random, while provisioning; NULL once ready
  claimed_at  INTEGER,         -- when the current claim was taken
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (provider, name)
);
CREATE UNIQUE INDEX vault_accounts_uuid ON vault_accounts (uuid);
CREATE INDEX vault_accounts_entity ON vault_accounts (provider, entity_id);

-- KV `<provider>--<entityId>` → the account's UUID (separate: some such mappings have no name)
CREATE TABLE vault_entities (
  provider  TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  uuid      TEXT NOT NULL,
  PRIMARY KEY (provider, entity_id)
);

-- KV `sub:<provider>:<entityId>` → the provider's permanent user ID (the subject binding)
CREATE TABLE vault_subjects (
  provider   TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  PRIMARY KEY (provider, entity_id)
);

-- Claims that ended without an account: what their holder may have left in Vault, for repair
-- (reason: 'failed' provisioning failed; 'taken-over' the holder stopped and its stale claim was
-- taken over; 'lost' the holder ran past the lease and found its claim taken over)
CREATE TABLE vault_abandoned_claims (
  provider     TEXT NOT NULL,
  name         TEXT NOT NULL,
  uuid         TEXT,
  entity_id    TEXT,
  reason       TEXT NOT NULL,
  claimed_at   INTEGER,
  abandoned_at INTEGER NOT NULL
);
