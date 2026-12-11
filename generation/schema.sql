CREATE TABLE IF NOT EXISTS generation_jobs (
 id uuid PRIMARY KEY, book_id text NOT NULL REFERENCES books, stage text NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
 cancel_requested boolean NOT NULL DEFAULT false, error text, attempts integer NOT NULL DEFAULT 0,
 lease_until timestamptz, owner uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_generation_per_book ON generation_jobs(book_id) WHERE status IN ('queued','running');
