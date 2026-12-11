CREATE TABLE IF NOT EXISTS readers (id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS books (
 id text PRIMARY KEY, metadata jsonb NOT NULL DEFAULT '{}', product_id text UNIQUE NOT NULL,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), published boolean NOT NULL DEFAULT false,
 package_path text, package_sha256 text, package_size bigint,
 updated_at timestamptz NOT NULL DEFAULT now()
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
