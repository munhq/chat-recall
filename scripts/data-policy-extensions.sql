-- The extensions of PostgreSQL that the schema of the store uses. The check reads this file before it starts the
-- database, and it loads the extensions that the file names.
CREATE EXTENSION IF NOT EXISTS btree_gin;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
