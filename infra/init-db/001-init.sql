-- Optional first-boot initialization for shared Postgres.
-- Runs only when the Postgres data directory is empty (docker-entrypoint-initdb.d).
-- Use URL-safe passwords; DATABASE_URL will contain them.
-- Replace placeholders before first boot or provision roles manually.

-- Example (uncomment/adapt):
-- CREATE ROLE tulivu_prod LOGIN PASSWORD 'replace-with-url-safe-password';
-- CREATE DATABASE tulivu_prod OWNER tulivu_prod;
-- CREATE ROLE tulivu_dev LOGIN PASSWORD 'replace-with-url-safe-password';
-- CREATE DATABASE tulivu_dev OWNER tulivu_dev;
