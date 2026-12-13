CREATE TABLE IF NOT EXISTS readers (id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS books (
 id text PRIMARY KEY, metadata jsonb NOT NULL DEFAULT '{}', product_id text UNIQUE NOT NULL,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), published boolean NOT NULL DEFAULT false,
 package_path text, package_sha256 text, package_size bigint,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS book_catalog_previews (
 book_id text PRIMARY KEY REFERENCES books ON DELETE CASCADE,
 package_sha256 text NOT NULL,
 cover_type text CHECK(cover_type IN ('image/png','image/jpeg','image/webp')),
 cover bytea CHECK(octet_length(cover)<=8388608),
 excerpts jsonb NOT NULL,
 CHECK((cover_type IS NULL)=(cover IS NULL))
);
CREATE TABLE IF NOT EXISTS free_claims (
 reader_id text NOT NULL REFERENCES readers, book_id text NOT NULL REFERENCES books,
 slot smallint NOT NULL CHECK(slot BETWEEN 1 AND 3), claimed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(reader_id,book_id), UNIQUE(reader_id,slot)
);
CREATE TABLE IF NOT EXISTS purchases (
 token text PRIMARY KEY, reader_id text NOT NULL REFERENCES readers, book_id text NOT NULL REFERENCES books,
 state text NOT NULL CHECK(state IN ('pending','purchased','revoked')), acknowledged boolean NOT NULL DEFAULT false,
 checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS notification_receipts (id text PRIMARY KEY, completed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS families (
 id uuid PRIMARY KEY, name text NOT NULL, owner_id text UNIQUE NOT NULL REFERENCES readers,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS family_members (
 id uuid PRIMARY KEY, family_id uuid NOT NULL REFERENCES families ON DELETE CASCADE,
 reader_id text UNIQUE NOT NULL REFERENCES readers, display_name text NOT NULL,
 joined_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS family_members_family ON family_members(family_id);
CREATE TABLE IF NOT EXISTS family_invitations (
 code_hash text PRIMARY KEY, family_id uuid NOT NULL REFERENCES families ON DELETE CASCADE,
 expires_at timestamptz NOT NULL, used_by text REFERENCES readers,
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE books ADD COLUMN IF NOT EXISTS credit_price integer NOT NULL DEFAULT 1 CHECK(credit_price>0);
ALTER TABLE books ADD COLUMN IF NOT EXISTS membership_included boolean NOT NULL DEFAULT true;
ALTER TABLE readers ADD COLUMN IF NOT EXISTS play_account_id text;
ALTER TABLE readers ADD COLUMN IF NOT EXISTS free_claim_limit smallint NOT NULL DEFAULT 3 CHECK(free_claim_limit BETWEEN 0 AND 3);
ALTER TABLE readers ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS readers_play_account ON readers(play_account_id);

CREATE TABLE IF NOT EXISTS admin_invite_redemptions (
 email_hash text PRIMARY KEY,
 redeemed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_book_grants (
 reader_id text NOT NULL REFERENCES readers ON DELETE CASCADE,
 book_id text NOT NULL REFERENCES books ON DELETE CASCADE,
 PRIMARY KEY(reader_id,book_id)
);

CREATE TABLE IF NOT EXISTS credit_pack_purchases (
 token text PRIMARY KEY, reader_id text NOT NULL REFERENCES readers,
 settled boolean NOT NULL DEFAULT false
);
ALTER TABLE credit_pack_purchases ADD COLUMN IF NOT EXISTS product_id text NOT NULL DEFAULT 'narrivoy_credits_10';
CREATE TABLE IF NOT EXISTS memberships (
 token text PRIMARY KEY, reader_id text NOT NULL REFERENCES readers,
 access_until timestamptz, last_order_id text, settled boolean NOT NULL DEFAULT false, checked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS product_id text;
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS next_product_id text;
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS replaces_token text;
CREATE INDEX IF NOT EXISTS memberships_replaces_token ON memberships(replaces_token) WHERE replaces_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS memberships_reader ON memberships(reader_id);
CREATE TABLE IF NOT EXISTS voided_credit_orders (order_id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS retired_credit_orders (order_hash text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS play_voided_purchase_checkpoint (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 checked_through timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS credit_grants (
 order_id text PRIMARY KEY, reader_id text NOT NULL REFERENCES readers,
 amount integer NOT NULL CHECK(amount>0), revoked boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS credit_grants_reader ON credit_grants(reader_id);
CREATE TABLE IF NOT EXISTS credit_spends (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, reader_id text NOT NULL REFERENCES readers,
 purpose text NOT NULL, reference_id text NOT NULL, amount integer NOT NULL CHECK(amount>0),
 revoked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS credit_spends_active_reference
 ON credit_spends(reader_id,purpose,reference_id) WHERE NOT revoked;
CREATE TABLE IF NOT EXISTS credit_allocations (
 spend_id bigint NOT NULL REFERENCES credit_spends, order_id text NOT NULL REFERENCES credit_grants,
 amount integer NOT NULL CHECK(amount>0), PRIMARY KEY(spend_id,order_id)
);
CREATE INDEX IF NOT EXISTS credit_allocations_order ON credit_allocations(order_id);
