-- Non-breaking classification comments for legacy and migration-ledger tables
-- that exist in chat_recall.public outside PG_SCHEMA (no DROP, no rewrite, no
-- data move). Only writes a comment when the table exists and its comment
-- differs, so it is a safe no-op on fresh databases and avoids unnecessary locks.
-- Only the owner of a table can write its comment. In production another role owns
-- session_tombstones_bak_20261114, so the step names such a table in a notice.
DO $$
DECLARE
  r record;
  oid oid;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('conversations', 'data-class: record; Legacy unused empty table superseded by memory_metadata and content_cache'),
      ('messages', 'data-class: record; Legacy unused empty table superseded by memory_chunks and content_cache'),
      ('oauthAccessToken_v16', 'data-class: record; better-auth 1.6 oauthAccessToken renamed aside by setAside16Tables during migration'),
      ('oauthApplication', 'data-class: record; better-auth 1.6 oauthApplication rows copied to oauthClient during migration'),
      ('oauthConsent_v16', 'data-class: record; better-auth 1.6 oauthConsent renamed aside by setAside16Tables during migration'),
      ('pool_stats', 'data-class: analytics; Legacy connection pool metrics table replaced by Prometheus metrics'),
      ('rateLimit', 'data-class: counter; Legacy better-auth rate-limit table replaced by Dragonfly authRateLimitStorage'),
      ('request_cost', 'data-class: analytics; Legacy per-request cost samples table replaced by chatrecall_request_cost_* Prometheus metrics'),
      ('rl_buckets', 'data-class: counter; Legacy rate-limit buckets table replaced by Dragonfly'),
      ('schema_migrations', 'data-class: record; retention: forever, ledger of applied one-off SQL migrations in migrate.mjs'),
      ('session_tombstones_bak_20261114', 'data-class: backup; One-off backup copy of session_tombstones taken on 2026-11-14'),
      ('summary_leases', 'data-class: lease; Legacy summary worker lease table')
    ) AS t(tbl, comment)
  LOOP
    oid := to_regclass(format('public.%I', r.tbl));
    IF oid IS NULL OR obj_description(oid, 'pg_class') IS NOT DISTINCT FROM r.comment THEN
      CONTINUE;
    END IF;
    IF NOT pg_has_role((SELECT c.relowner FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', r.tbl))), 'USAGE') THEN
      RAISE NOTICE 'no comment on %: another role owns it', r.tbl;
      CONTINUE;
    END IF;
    EXECUTE format('COMMENT ON TABLE public.%I IS %L', r.tbl, r.comment);
  END LOOP;
END $$;
