--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: agentrun_release_fixture; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA "agentrun_release_fixture";


--
-- Name: run_changed(); Type: FUNCTION; Schema: agentrun_release_fixture; Owner: -
--

CREATE FUNCTION "agentrun_release_fixture"."run_changed"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $_$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA || '.run_changes'));
  EXECUTE format('INSERT INTO %I.run_changes (run_id, state, ended_at, epoch, runner) VALUES ($1, $2, $3, $4, $5)', TG_TABLE_SCHEMA)
    USING NEW.id, NEW.state, NEW.ended_at, NEW.epoch, NEW.runner;
  RETURN NULL;
END
$_$;


--
-- Name: run_launch_census_erased(); Type: FUNCTION; Schema: agentrun_release_fixture; Owner: -
--

CREATE FUNCTION "agentrun_release_fixture"."run_launch_census_erased"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  IF OLD.sealed IS NOT NULL AND NEW.sealed IS NULL AND OLD.census IS NULL AND NEW.census IS NULL THEN
    NEW.census := '"unscanned"';
  END IF;
  RETURN NEW;
END
$$;


--
-- Name: run_list_moved(); Type: FUNCTION; Schema: agentrun_release_fixture; Owner: -
--

CREATE FUNCTION "agentrun_release_fixture"."run_list_moved"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $_$
BEGIN
  EXECUTE format('UPDATE %I.runs SET list_mark = list_mark + 1, list_status = CASE
      WHEN state = ''ended'' THEN ''completed''
      WHEN state = ''failed'' THEN ''failed''
      WHEN state = ''stopped'' AND (outcome IS NULL OR outcome <> ''stopped'' OR imported_from IS NOT NULL
        OR (SELECT kind FROM %I.revisions WHERE revisions.id = runs.revision_id) <> ''agentic'') THEN ''cancelled''
      ELSE NULL END
    WHERE id = $1', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA) USING NEW.id;
  RETURN NULL;
END
$_$;


--
-- Name: run_list_of_row(); Type: FUNCTION; Schema: agentrun_release_fixture; Owner: -
--

CREATE FUNCTION "agentrun_release_fixture"."run_list_of_row"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $_$
BEGIN
  EXECUTE format('UPDATE %I.runs SET list_mark = list_mark + 1 WHERE id = $1', TG_TABLE_SCHEMA) USING NEW.run_id;
  RETURN NULL;
END
$_$;


--
-- Name: run_list_parent(); Type: FUNCTION; Schema: agentrun_release_fixture; Owner: -
--

CREATE FUNCTION "agentrun_release_fixture"."run_list_parent"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $_$
BEGIN
  IF NEW.id LIKE 'audit.%' THEN
    EXECUTE format('UPDATE %I.runs SET list_mark = list_mark + 1 WHERE id = $1', TG_TABLE_SCHEMA) USING substr(NEW.id, 7);
  END IF;
  EXECUTE format('UPDATE %I.runs SET list_mark = list_mark + 1 WHERE id IN (SELECT run_id FROM %I.learning_proposals WHERE learning_run_id = $1)', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA) USING NEW.id;
  RETURN NULL;
END
$_$;


SET default_tablespace = '';

SET default_table_access_method = "heap";

--
-- Name: agent_attaches; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."agent_attaches" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "cli" "text" NOT NULL COLLATE "pg_catalog"."C",
    "host" "text" COLLATE "pg_catalog"."C",
    "port" bigint NOT NULL,
    "sealed" "bytea" NOT NULL,
    "at" bigint NOT NULL,
    "runner" "text" NOT NULL COLLATE "pg_catalog"."C",
    "epoch" bigint NOT NULL,
    CONSTRAINT "agent_attaches_cli_check" CHECK (("cli" = ANY (ARRAY['codex'::"text", 'pi'::"text", 'claude'::"text", 'agy'::"text"])))
);


--
-- Name: agent_panes; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."agent_panes" (
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C"
);


--
-- Name: agents; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."agents" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "description" "text" COLLATE "pg_catalog"."C",
    "current_revision" "text" COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "archived_at" bigint,
    "external_ref" "text" COLLATE "pg_catalog"."C",
    "purged_at" bigint,
    "workspace" "text" COLLATE "pg_catalog"."C"
);


--
-- Name: channel_attempts; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."channel_attempts" (
    "seq" bigint NOT NULL,
    "try_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "channel" "text" NOT NULL COLLATE "pg_catalog"."C",
    "post_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "moment" "text" NOT NULL COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    "status_code" bigint,
    "latency_ms" bigint NOT NULL,
    "error" "text" COLLATE "pg_catalog"."C",
    "retry_at" bigint,
    "redelivery" bigint NOT NULL,
    CONSTRAINT "channel_attempts_redelivery_check" CHECK (("redelivery" = ANY (ARRAY[(0)::bigint, (1)::bigint])))
);


--
-- Name: channel_attempts_seq_seq; Type: SEQUENCE; Schema: agentrun_release_fixture; Owner: -
--

CREATE SEQUENCE "agentrun_release_fixture"."channel_attempts_seq_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: channel_attempts_seq_seq; Type: SEQUENCE OWNED BY; Schema: agentrun_release_fixture; Owner: -
--

ALTER SEQUENCE "agentrun_release_fixture"."channel_attempts_seq_seq" OWNED BY "agentrun_release_fixture"."channel_attempts"."seq";


--
-- Name: channel_posts; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."channel_posts" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "channel" "text" NOT NULL COLLATE "pg_catalog"."C",
    "conversation" "text" COLLATE "pg_catalog"."C",
    "run_id" "text" COLLATE "pg_catalog"."C",
    "wait" "text" COLLATE "pg_catalog"."C",
    "moment" "text" NOT NULL COLLATE "pg_catalog"."C",
    "body" "text" NOT NULL COLLATE "pg_catalog"."C",
    "attempts" bigint DEFAULT 0 NOT NULL,
    "next_at" bigint NOT NULL,
    "claimed_until" bigint,
    "state" "text" NOT NULL COLLATE "pg_catalog"."C",
    "reason" "text" COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "claim" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "channel_posts_body_check" CHECK ((("body")::json IS NOT NULL)),
    CONSTRAINT "channel_posts_state_check" CHECK (("state" = ANY (ARRAY['queued'::"text", 'sending'::"text", 'sent'::"text", 'dropped'::"text"])))
);


--
-- Name: channel_told; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."channel_told" (
    "channel" "text" NOT NULL COLLATE "pg_catalog"."C",
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "marker" "text" NOT NULL COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL
);


--
-- Name: commands; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."commands" (
    "id" bigint NOT NULL,
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "body" "text" NOT NULL COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "taken_at" bigint,
    "refused" "text" COLLATE "pg_catalog"."C",
    "tries" bigint DEFAULT 0 NOT NULL,
    "answer" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "commands_answer_check" CHECK ((("answer" IS NULL) OR (("answer")::json IS NOT NULL))),
    CONSTRAINT "commands_body_check" CHECK ((("body")::json IS NOT NULL))
);


--
-- Name: commands_id_seq; Type: SEQUENCE; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE "agentrun_release_fixture"."commands" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "agentrun_release_fixture"."commands_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: computer_intervals; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."computer_intervals" (
    "provider" "text" NOT NULL COLLATE "pg_catalog"."C",
    "provider_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" COLLATE "pg_catalog"."C",
    "gpu_type" "text" COLLATE "pg_catalog"."C",
    "gpu_count" bigint,
    "cpus" double precision,
    "memory_mb" bigint,
    "started_at" bigint NOT NULL,
    "kept" bigint DEFAULT 0 NOT NULL,
    "ended_at" bigint,
    "disk_gb" double precision,
    "booked_ms" bigint DEFAULT 0 NOT NULL,
    CONSTRAINT "computer_intervals_booked_ms_check" CHECK (("booked_ms" >= 0)),
    CONSTRAINT "computer_intervals_kept_check" CHECK (("kept" = ANY (ARRAY[(0)::bigint, (1)::bigint])))
);


--
-- Name: computer_ledger; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."computer_ledger" (
    "provider" "text" NOT NULL COLLATE "pg_catalog"."C",
    "session_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "labels" "text" NOT NULL COLLATE "pg_catalog"."C",
    "detail" "text" NOT NULL COLLATE "pg_catalog"."C",
    "updated_at" bigint NOT NULL,
    CONSTRAINT "computer_ledger_detail_check" CHECK ((("detail")::json IS NOT NULL)),
    CONSTRAINT "computer_ledger_labels_check" CHECK ((("labels")::json IS NOT NULL))
);


--
-- Name: computer_viewers; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."computer_viewers" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "tag" "text" NOT NULL COLLATE "pg_catalog"."C",
    "port" bigint NOT NULL,
    "viewer_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "sealed" "bytea" NOT NULL,
    "at" bigint NOT NULL,
    "runner" "text" NOT NULL COLLATE "pg_catalog"."C",
    "epoch" bigint NOT NULL,
    "host" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "computer_viewers_kind_check" CHECK (("kind" = ANY (ARRAY['browser'::"text", 'desktop'::"text", 'phone'::"text"])))
);


--
-- Name: hand_backs; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."hand_backs" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "runner" "text" NOT NULL COLLATE "pg_catalog"."C",
    "epoch" bigint NOT NULL,
    "at" bigint NOT NULL
);


--
-- Name: idempotency; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."idempotency" (
    "scope" "text" NOT NULL COLLATE "pg_catalog"."C",
    "key" "text" NOT NULL COLLATE "pg_catalog"."C",
    "response" "text" NOT NULL COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    CONSTRAINT "idempotency_response_check" CHECK ((("response")::json IS NOT NULL))
);


--
-- Name: imported_templates; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."imported_templates" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "source" "text" NOT NULL COLLATE "pg_catalog"."C",
    "sha" "text" NOT NULL COLLATE "pg_catalog"."C",
    "publisher" "text" NOT NULL COLLATE "pg_catalog"."C",
    "files" "text" NOT NULL COLLATE "pg_catalog"."C",
    "imported_at" bigint NOT NULL,
    "workspace" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "imported_templates_files_check" CHECK ((("files")::json IS NOT NULL))
);


--
-- Name: learning; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning" (
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "key" "text" NOT NULL COLLATE "pg_catalog"."C",
    "value" "text" NOT NULL COLLATE "pg_catalog"."C",
    "updated_at" bigint NOT NULL,
    CONSTRAINT "learning_value_check" CHECK ((("value")::json IS NOT NULL))
);


--
-- Name: learning_items; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning_items" (
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "version" bigint NOT NULL,
    "body" "text" COLLATE "pg_catalog"."C",
    "by_run" "text" COLLATE "pg_catalog"."C",
    "change" "text" NOT NULL COLLATE "pg_catalog"."C",
    "person" bigint NOT NULL,
    "pos" bigint NOT NULL,
    "digest" "text" COLLATE "pg_catalog"."C",
    "writers" "text" COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    CONSTRAINT "learning_items_kind_check" CHECK (("kind" = ANY (ARRAY['note'::"text", 'workflow'::"text", 'label'::"text"]))),
    CONSTRAINT "learning_items_version_check" CHECK (("version" >= 1)),
    CONSTRAINT "learning_items_writers_check" CHECK ((("writers" IS NULL) OR (("writers")::json IS NOT NULL)))
);


--
-- Name: learning_ledger; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning_ledger" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "started_at" bigint NOT NULL,
    "path" "text" COLLATE "pg_catalog"."C",
    "workflow" "text" COLLATE "pg_catalog"."C",
    "digest" "text" COLLATE "pg_catalog"."C",
    "not_served" "text" COLLATE "pg_catalog"."C",
    "job_usd" double precision,
    "look_back_usd" double precision,
    "cost" "text" NOT NULL COLLATE "pg_catalog"."C",
    "workflow_calls" "text" DEFAULT '[]'::"text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "learning_ledger_cost_check" CHECK (("cost" = ANY (ARRAY['known'::"text", 'unknown'::"text", 'at_most'::"text"]))),
    CONSTRAINT "learning_ledger_not_served_check" CHECK ((("not_served" IS NULL) OR ("not_served" = ANY (ARRAY['cost_stop'::"text", 'cut'::"text"])))),
    CONSTRAINT "learning_ledger_path_check" CHECK ((("path" IS NULL) OR ("path" = ANY (ARRAY['agent'::"text", 'handed_back'::"text", 'workflow'::"text", 'replay'::"text", 'audit'::"text"])))),
    CONSTRAINT "learning_ledger_workflow_calls_check" CHECK ((("workflow_calls")::json IS NOT NULL))
);


--
-- Name: learning_proposals; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning_proposals" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "turn" "text" NOT NULL COLLATE "pg_catalog"."C",
    "proposal" "text" NOT NULL COLLATE "pg_catalog"."C",
    "learning_run_id" "text" COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "round" bigint NOT NULL,
    CONSTRAINT "learning_proposals_proposal_check" CHECK ((("proposal")::json IS NOT NULL)),
    CONSTRAINT "learning_proposals_round_check" CHECK (("round" >= 1)),
    CONSTRAINT "learning_proposals_turn_check" CHECK ((("turn")::json IS NOT NULL))
);


--
-- Name: learning_records; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning_records" (
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "seq" bigint NOT NULL,
    "run_id" "text" COLLATE "pg_catalog"."C",
    "workflow" "text" COLLATE "pg_catalog"."C",
    "digest" "text" COLLATE "pg_catalog"."C",
    "data" "text" NOT NULL COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    CONSTRAINT "learning_records_data_check" CHECK ((("data")::json IS NOT NULL)),
    CONSTRAINT "learning_records_kind_check" CHECK (("kind" = ANY (ARRAY['promotion'::"text", 'grade'::"text", 'audit'::"text", 'lifecycle'::"text", 'note'::"text"])))
);


--
-- Name: learning_saves; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning_saves" (
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "version" bigint NOT NULL,
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "by_run" "text" COLLATE "pg_catalog"."C",
    "merge_key" "text" COLLATE "pg_catalog"."C",
    "change" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "learning_saves_change_check" CHECK ((("change")::json IS NOT NULL)),
    CONSTRAINT "learning_saves_kind_check" CHECK (("kind" = ANY (ARRAY['init'::"text", 'run'::"text", 'person'::"text", 'purged'::"text"]))),
    CONSTRAINT "learning_saves_version_check" CHECK (("version" >= 1))
);


--
-- Name: learning_spend; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."learning_spend" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "round" bigint NOT NULL,
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "of_run" "text" COLLATE "pg_catalog"."C",
    "workflow" "text" COLLATE "pg_catalog"."C",
    "digest" "text" COLLATE "pg_catalog"."C",
    "usd" double precision,
    "at" bigint NOT NULL,
    CONSTRAINT "learning_spend_kind_check" CHECK (("kind" = ANY (ARRAY['compile'::"text", 'check'::"text", 'audit'::"text"]))),
    CONSTRAINT "learning_spend_round_check" CHECK (("round" >= 0))
);


--
-- Name: mcp_oauth_pending; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."mcp_oauth_pending" (
    "state" "text" NOT NULL COLLATE "pg_catalog"."C",
    "server" "text" NOT NULL COLLATE "pg_catalog"."C",
    "sealed" "bytea" NOT NULL,
    "working" "text" COLLATE "pg_catalog"."C",
    "expires_at" bigint NOT NULL,
    CONSTRAINT "mcp_oauth_pending_working_check" CHECK ((("working" IS NULL) OR (("working")::json IS NOT NULL)))
);


--
-- Name: mcp_servers; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."mcp_servers" (
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "url" "text" NOT NULL COLLATE "pg_catalog"."C",
    "auth" "text" NOT NULL COLLATE "pg_catalog"."C",
    "protocol" "text" COLLATE "pg_catalog"."C",
    "tools" "text" NOT NULL COLLATE "pg_catalog"."C",
    "prices" "text" NOT NULL COLLATE "pg_catalog"."C",
    "server_info" "text" COLLATE "pg_catalog"."C",
    "instructions" "text" COLLATE "pg_catalog"."C",
    "sealed" "bytea",
    "refresh_holder" "text" COLLATE "pg_catalog"."C",
    "refresh_until" bigint,
    "created_at" bigint NOT NULL,
    "updated_at" bigint NOT NULL,
    "listed_at" bigint,
    "credential_changed_at" bigint,
    "token_until" bigint,
    CONSTRAINT "mcp_servers_prices_check" CHECK ((("prices")::json IS NOT NULL)),
    CONSTRAINT "mcp_servers_server_info_check" CHECK ((("server_info" IS NULL) OR (("server_info")::json IS NOT NULL))),
    CONSTRAINT "mcp_servers_tools_check" CHECK ((("tools")::json IS NOT NULL))
);


--
-- Name: minted_tokens; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."minted_tokens" (
    "machine" "text" NOT NULL COLLATE "pg_catalog"."C",
    "token_sha256" "text" NOT NULL COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "os" "text" NOT NULL COLLATE "pg_catalog"."C",
    "arch" "text" NOT NULL COLLATE "pg_catalog"."C",
    "expires_at" bigint NOT NULL,
    "revoked_at" bigint,
    "created_at" bigint NOT NULL,
    "runner" "text" COLLATE "pg_catalog"."C",
    "incarnation" "text" COLLATE "pg_catalog"."C",
    "run" "text" COLLATE "pg_catalog"."C",
    "refused" "text"
);


--
-- Name: paired_computers; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."paired_computers" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "hello" "text" NOT NULL COLLATE "pg_catalog"."C",
    "driver" "text" NOT NULL COLLATE "pg_catalog"."C",
    "labels" "text" NOT NULL COLLATE "pg_catalog"."C",
    "token_sha256" "text" NOT NULL COLLATE "pg_catalog"."C",
    "pairing_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "seen_at" bigint,
    "revoked_at" bigint,
    CONSTRAINT "paired_computers_hello_check" CHECK ((("hello")::json IS NOT NULL)),
    CONSTRAINT "paired_computers_labels_check" CHECK ((("labels")::json IS NOT NULL))
);


--
-- Name: pairing_codes; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pairing_codes" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "code_sha256" "text" NOT NULL COLLATE "pg_catalog"."C",
    "expires_at" bigint NOT NULL
);


--
-- Name: pi_commit_writes; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_commit_writes" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "seq" bigint NOT NULL,
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "value" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_commit_writes_kind_check" CHECK (("kind" = ANY (ARRAY['task'::"text", 'submission'::"text", 'document'::"text"]))),
    CONSTRAINT "pi_commit_writes_value_check" CHECK ((("value")::json IS NOT NULL))
);


--
-- Name: pi_conversations; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_conversations" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "owner_conversation_id" bigint,
    "owner_task_id" bigint,
    "record" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_conversations_record_check" CHECK ((("record")::json IS NOT NULL))
);


--
-- Name: pi_document_revisions; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_document_revisions" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "document_id" bigint NOT NULL,
    "seq" bigint NOT NULL,
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "version" bigint NOT NULL,
    "content" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_document_revisions_content_check" CHECK ((("content")::json IS NOT NULL)),
    CONSTRAINT "pi_document_revisions_kind_check" CHECK (("kind" = ANY (ARRAY['base'::"text", 'delta'::"text"])))
);


--
-- Name: pi_documents; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_documents" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "family" bigint NOT NULL,
    "key_value" "text" NOT NULL COLLATE "pg_catalog"."C",
    "scope_kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "owner_id" bigint NOT NULL,
    "created_at" bigint NOT NULL,
    "retired_at" bigint,
    "record" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_documents_family_check" CHECK (("family" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "pi_documents_record_check" CHECK ((("record")::json IS NOT NULL)),
    CONSTRAINT "pi_documents_scope_kind_check" CHECK (("scope_kind" = ANY (ARRAY['session'::"text", 'conversation'::"text", 'task'::"text"])))
);


--
-- Name: pi_entries; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_entries" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "conversation_id" bigint NOT NULL,
    "head" bigint,
    "commit_seq" bigint NOT NULL,
    "record" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_entries_record_check" CHECK ((("record")::json IS NOT NULL))
);


--
-- Name: pi_metadata; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_metadata" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "next_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "next_seq" bigint NOT NULL
);


--
-- Name: pi_record_ids; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_record_ids" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "record_type" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_record_ids_record_type_check" CHECK (("record_type" = ANY (ARRAY['conversation'::"text", 'entry'::"text", 'task'::"text", 'submission'::"text", 'document'::"text"])))
);


--
-- Name: pi_submissions; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_submissions" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "conversation_id" bigint NOT NULL,
    "request_id" "text" COLLATE "pg_catalog"."C",
    "status" "text" NOT NULL COLLATE "pg_catalog"."C",
    "seq" bigint NOT NULL,
    "record" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_submissions_record_check" CHECK ((("record")::json IS NOT NULL)),
    CONSTRAINT "pi_submissions_status_check" CHECK (("status" = ANY (ARRAY['queued'::"text", 'placed'::"text", 'done'::"text", 'unanswered'::"text"])))
);


--
-- Name: pi_tasks; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."pi_tasks" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "id" bigint NOT NULL,
    "conversation_id" bigint NOT NULL,
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "status" "text" NOT NULL COLLATE "pg_catalog"."C",
    "abort_requested" bigint NOT NULL,
    "background" bigint NOT NULL,
    "seq" bigint NOT NULL,
    "record" "text" NOT NULL COLLATE "pg_catalog"."C",
    CONSTRAINT "pi_tasks_abort_requested_check" CHECK (("abort_requested" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "pi_tasks_background_check" CHECK (("background" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "pi_tasks_record_check" CHECK ((("record")::json IS NOT NULL)),
    CONSTRAINT "pi_tasks_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'running'::"text", 'waiting'::"text", 'sleeping'::"text", 'completing'::"text", 'terminal'::"text"])))
);


--
-- Name: review_ledger; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."review_ledger" (
    "repo" "text" NOT NULL COLLATE "pg_catalog"."C",
    "pr" bigint NOT NULL,
    "head_sha" "text" NOT NULL COLLATE "pg_catalog"."C",
    "firing_key" "text" DEFAULT ''::"text" NOT NULL COLLATE "pg_catalog"."C",
    "review_id" "text" COLLATE "pg_catalog"."C",
    "summary_comment_id" "text" COLLATE "pg_catalog"."C",
    "findings" "text" COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    CONSTRAINT "review_ledger_findings_check" CHECK ((("findings" IS NULL) OR (("findings")::json IS NOT NULL)))
);


--
-- Name: revisions; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."revisions" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "parent_id" "text" COLLATE "pg_catalog"."C",
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "body" "text" NOT NULL COLLATE "pg_catalog"."C",
    "skills" "text" COLLATE "pg_catalog"."C",
    "package" "text" COLLATE "pg_catalog"."C",
    "note" "text" COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "external_version" "text" COLLATE "pg_catalog"."C",
    "mcp_pin" "text" COLLATE "pg_catalog"."C",
    "monid_pin" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "revisions_body_check" CHECK ((("body")::json IS NOT NULL)),
    CONSTRAINT "revisions_kind_check" CHECK (("kind" = ANY (ARRAY['agentic'::"text", 'workflow'::"text"]))),
    CONSTRAINT "revisions_mcp_pin_check" CHECK ((("mcp_pin" IS NULL) OR (("mcp_pin")::json IS NOT NULL))),
    CONSTRAINT "revisions_monid_pin_check" CHECK ((("monid_pin" IS NULL) OR (("monid_pin")::json IS NOT NULL))),
    CONSTRAINT "revisions_package_check" CHECK ((("package" IS NULL) OR (("package")::json IS NOT NULL))),
    CONSTRAINT "revisions_skills_check" CHECK ((("skills" IS NULL) OR (("skills")::json IS NOT NULL)))
);


--
-- Name: run_attempts; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."run_attempts" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "epoch" bigint NOT NULL,
    "turn" bigint NOT NULL,
    "attempt" bigint NOT NULL,
    "cause" "text" COLLATE "pg_catalog"."C",
    "cut" "text" COLLATE "pg_catalog"."C",
    "runner" "text" NOT NULL COLLATE "pg_catalog"."C",
    "from_state" "text" NOT NULL COLLATE "pg_catalog"."C",
    "journal_from" bigint NOT NULL,
    "claimed_at" bigint NOT NULL,
    CONSTRAINT "run_attempts_attempt_check" CHECK (("attempt" >= 1)),
    CONSTRAINT "run_attempts_cause_check" CHECK ((("cause" IS NULL) OR ("cause" = ANY (ARRAY['drain'::"text", 'crash'::"text", 'lease_lapse'::"text", 'retry'::"text"])))),
    CONSTRAINT "run_attempts_cut_check" CHECK ((("cut" IS NULL) OR ("cut" = ANY (ARRAY['drain'::"text", 'lease_lapse'::"text", 'retry'::"text"])))),
    CONSTRAINT "run_attempts_turn_check" CHECK (("turn" >= 1))
);


--
-- Name: run_changes; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."run_changes" (
    "seq" bigint NOT NULL,
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "state" "text" NOT NULL COLLATE "pg_catalog"."C",
    "ended_at" bigint,
    "epoch" bigint NOT NULL,
    "runner" "text" COLLATE "pg_catalog"."C"
);


--
-- Name: run_changes_seq_seq; Type: SEQUENCE; Schema: agentrun_release_fixture; Owner: -
--

CREATE SEQUENCE "agentrun_release_fixture"."run_changes_seq_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: run_changes_seq_seq; Type: SEQUENCE OWNED BY; Schema: agentrun_release_fixture; Owner: -
--

ALTER SEQUENCE "agentrun_release_fixture"."run_changes_seq_seq" OWNED BY "agentrun_release_fixture"."run_changes"."seq";


--
-- Name: run_launch; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."run_launch" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "body" "text" NOT NULL COLLATE "pg_catalog"."C",
    "sealed" "bytea",
    "created_at" bigint NOT NULL,
    "census" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "run_launch_body_check" CHECK ((("body")::json IS NOT NULL)),
    CONSTRAINT "run_launch_census_check" CHECK ((("census" IS NULL) OR (("census")::json IS NOT NULL)))
);


--
-- Name: run_live; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."run_live" (
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "state" "text" NOT NULL COLLATE "pg_catalog"."C",
    "updated_at" bigint NOT NULL,
    CONSTRAINT "run_live_state_check" CHECK ((("state")::json IS NOT NULL))
);


--
-- Name: run_origins; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."run_origins" (
    "key" "text" NOT NULL COLLATE "pg_catalog"."C",
    "run_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "fingerprint" "text" COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL
);


--
-- Name: runners; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."runners" (
    "runner" "text" NOT NULL COLLATE "pg_catalog"."C",
    "incarnation" "text" NOT NULL COLLATE "pg_catalog"."C",
    "host" "text" COLLATE "pg_catalog"."C",
    "port" integer,
    "seen_at" bigint NOT NULL,
    "refused" "text",
    "version" "text" COLLATE "pg_catalog"."C",
    "slots" integer,
    "knows" integer
);


--
-- Name: runs; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."runs" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "revision_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "state" "text" NOT NULL COLLATE "pg_catalog"."C",
    "epoch" bigint DEFAULT 0 NOT NULL,
    "runner" "text" COLLATE "pg_catalog"."C",
    "claimed_until" bigint,
    "wake_at" bigint,
    "backoff_until" bigint,
    "cost_usd" double precision,
    "metrics" "text" COLLATE "pg_catalog"."C",
    "summary" "text" COLLATE "pg_catalog"."C",
    "outcome" "text" COLLATE "pg_catalog"."C",
    "archived_at" bigint,
    "imported_from" "text" COLLATE "pg_catalog"."C",
    "sign_in_handed" "text" COLLATE "pg_catalog"."C",
    "left_running_at" bigint,
    "started_at" bigint NOT NULL,
    "ended_at" bigint,
    "cost_upper_bound" bigint DEFAULT 0 NOT NULL,
    "labels" "text" COLLATE "pg_catalog"."C",
    "list_mark" bigint DEFAULT 1 NOT NULL,
    "listing" "text" COLLATE "pg_catalog"."C",
    "list_status" "text" COLLATE "pg_catalog"."C",
    "listing_mark" bigint DEFAULT 0 NOT NULL,
    "listing_live" bigint DEFAULT 0 NOT NULL,
    "listing_until" bigint,
    "listing_flags" bigint DEFAULT 0 NOT NULL,
    "purged_at" bigint,
    "disk" "text" COLLATE "pg_catalog"."C",
    "workspace" "text" COLLATE "pg_catalog"."C",
    "fetch_group" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "runs_cost_upper_bound_check" CHECK (("cost_upper_bound" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "runs_imported_from_check" CHECK ((("imported_from" IS NULL) OR (("imported_from")::json IS NOT NULL))),
    CONSTRAINT "runs_labels_check" CHECK ((("labels" IS NULL) OR (("labels")::json IS NOT NULL))),
    CONSTRAINT "runs_listing_check" CHECK ((("listing" IS NULL) OR (("listing")::json IS NOT NULL))),
    CONSTRAINT "runs_listing_live_check" CHECK (("listing_live" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "runs_metrics_check" CHECK ((("metrics" IS NULL) OR (("metrics")::json IS NOT NULL))),
    CONSTRAINT "runs_outcome_check" CHECK ((("outcome" IS NULL) OR ("outcome" = ANY (ARRAY['completed'::"text", 'escalated'::"text", 'stopped'::"text", 'cancelled'::"text"])))),
    CONSTRAINT "runs_sign_in_handed_check" CHECK ((("sign_in_handed" IS NULL) OR (("sign_in_handed")::json IS NOT NULL))),
    CONSTRAINT "runs_state_check" CHECK (("state" = ANY (ARRAY['queued'::"text", 'running'::"text", 'parked'::"text", 'ended'::"text", 'stopped'::"text", 'failed'::"text"])))
);


--
-- Name: schema_migrations; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."schema_migrations" (
    "version" bigint NOT NULL,
    "name" "text" NOT NULL,
    "sha256" "text" NOT NULL,
    "applied_at" bigint NOT NULL,
    "runners_breaking" boolean DEFAULT false NOT NULL
);


--
-- Name: sealed_keys; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."sealed_keys" (
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "sealed" "bytea" NOT NULL,
    "updated_at" bigint NOT NULL
);


--
-- Name: settings; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."settings" (
    "key" "text" NOT NULL COLLATE "pg_catalog"."C",
    "value" "text" NOT NULL COLLATE "pg_catalog"."C",
    "updated_at" bigint NOT NULL,
    "connector_id" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "settings_value_check" CHECK ((("value")::json IS NOT NULL))
);


--
-- Name: sign_in_tombstones; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."sign_in_tombstones" (
    "id" bigint NOT NULL,
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "provider" "text" NOT NULL COLLATE "pg_catalog"."C",
    "pointer_sealed" "bytea" NOT NULL,
    "forgotten_at" bigint NOT NULL
);


--
-- Name: sign_in_tombstones_id_seq; Type: SEQUENCE; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE "agentrun_release_fixture"."sign_in_tombstones" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "agentrun_release_fixture"."sign_in_tombstones_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: sign_ins; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."sign_ins" (
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "provider" "text" NOT NULL COLLATE "pg_catalog"."C",
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "pointer_sealed" "bytea" NOT NULL,
    "saved_at" bigint NOT NULL,
    "save" bigint DEFAULT 1 NOT NULL,
    "verified_at" bigint,
    CONSTRAINT "sign_ins_save_check" CHECK (("save" >= 1))
);


--
-- Name: store_meta; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."store_meta" (
    "singleton" bigint NOT NULL,
    "schema_version" bigint NOT NULL,
    "flushes" bigint DEFAULT 0 NOT NULL,
    "ledger_backfilled" bigint DEFAULT 0 NOT NULL,
    "ledger_rerecorded" bigint DEFAULT 0 NOT NULL,
    CONSTRAINT "store_meta_ledger_backfilled_check" CHECK (("ledger_backfilled" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "store_meta_ledger_rerecorded_check" CHECK (("ledger_rerecorded" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "store_meta_singleton_check" CHECK (("singleton" = 1))
);


--
-- Name: trigger_conversations; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."trigger_conversations" (
    "trigger_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "key" "text" NOT NULL COLLATE "pg_catalog"."C",
    "run_id" "text" COLLATE "pg_catalog"."C",
    "created_at" bigint NOT NULL,
    "last_at" bigint NOT NULL,
    "opener" "text" COLLATE "pg_catalog"."C"
);


--
-- Name: trigger_firings; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."trigger_firings" (
    "trigger_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "key" "text" NOT NULL COLLATE "pg_catalog"."C",
    "by" "text" COLLATE "pg_catalog"."C",
    "nominal_at" bigint,
    "status" "text" NOT NULL COLLATE "pg_catalog"."C",
    "at" bigint NOT NULL,
    "run_id" "text" COLLATE "pg_catalog"."C",
    "reason" "text" COLLATE "pg_catalog"."C",
    "error" "text" COLLATE "pg_catalog"."C",
    "count" bigint,
    "attempts" bigint DEFAULT 0 NOT NULL,
    "retry_at" bigint,
    "notified" bigint,
    "catch_up" bigint,
    "paused" bigint,
    "payload" "text" COLLATE "pg_catalog"."C",
    "attrs" "text" COLLATE "pg_catalog"."C",
    "shown" bigint,
    "waits_on" "text" COLLATE "pg_catalog"."C",
    "ord" bigint NOT NULL,
    "hooked" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "trigger_firings_attrs_check" CHECK ((("attrs" IS NULL) OR (("attrs")::json IS NOT NULL))),
    CONSTRAINT "trigger_firings_error_check" CHECK ((("error" IS NULL) OR (("error")::json IS NOT NULL))),
    CONSTRAINT "trigger_firings_hooked_check" CHECK ((("hooked" IS NULL) OR (("hooked")::json IS NOT NULL))),
    CONSTRAINT "trigger_firings_status_check" CHECK (("status" = ANY (ARRAY['due'::"text", 'started'::"text", 'sent'::"text", 'skipped'::"text", 'failed'::"text", 'missed'::"text", 'ignored'::"text"])))
);


--
-- Name: trigger_firings_ord_seq; Type: SEQUENCE; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE "agentrun_release_fixture"."trigger_firings" ALTER COLUMN "ord" ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME "agentrun_release_fixture"."trigger_firings_ord_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: trigger_scopes; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."trigger_scopes" (
    "kind" "text" NOT NULL COLLATE "pg_catalog"."C",
    "scope" "text" NOT NULL COLLATE "pg_catalog"."C",
    "trigger_id" "text" NOT NULL COLLATE "pg_catalog"."C"
);


--
-- Name: trigger_settings; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."trigger_settings" (
    "adapter" "text" NOT NULL COLLATE "pg_catalog"."C",
    "scope" "text" NOT NULL COLLATE "pg_catalog"."C",
    "field" "text" NOT NULL COLLATE "pg_catalog"."C",
    "sealed" "text" NOT NULL COLLATE "pg_catalog"."C",
    "updated_at" bigint NOT NULL
);


--
-- Name: triggers; Type: TABLE; Schema: agentrun_release_fixture; Owner: -
--

CREATE TABLE "agentrun_release_fixture"."triggers" (
    "id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "agent_id" "text" NOT NULL COLLATE "pg_catalog"."C",
    "name" "text" NOT NULL COLLATE "pg_catalog"."C",
    "enabled" bigint DEFAULT 1 NOT NULL,
    "source" "text" NOT NULL COLLATE "pg_catalog"."C",
    "target" "text" NOT NULL COLLATE "pg_catalog"."C",
    "next_at" bigint,
    "last_run_id" "text" COLLATE "pg_catalog"."C",
    "catchup_window_s" bigint,
    "failures_in_a_row" bigint DEFAULT 0 NOT NULL,
    "disabled" "text" COLLATE "pg_catalog"."C",
    "max_active_runs" bigint,
    "created_at" bigint NOT NULL,
    "updated_at" bigint NOT NULL,
    "template_id" "text" COLLATE "pg_catalog"."C",
    CONSTRAINT "triggers_disabled_check" CHECK ((("disabled" IS NULL) OR (("disabled")::json IS NOT NULL))),
    CONSTRAINT "triggers_enabled_check" CHECK (("enabled" = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT "triggers_max_active_runs_check" CHECK ((("max_active_runs" IS NULL) OR (("max_active_runs" >= 1) AND ("max_active_runs" <= 100)))),
    CONSTRAINT "triggers_source_check" CHECK ((("source")::json IS NOT NULL)),
    CONSTRAINT "triggers_target_check" CHECK ((("target")::json IS NOT NULL))
);


--
-- Name: channel_attempts seq; Type: DEFAULT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_attempts" ALTER COLUMN "seq" SET DEFAULT "nextval"('"agentrun_release_fixture"."channel_attempts_seq_seq"'::"regclass");


--
-- Name: run_changes seq; Type: DEFAULT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_changes" ALTER COLUMN "seq" SET DEFAULT "nextval"('"agentrun_release_fixture"."run_changes_seq_seq"'::"regclass");


--
-- PostgreSQL database dump complete
--

INSERT INTO "agentrun_release_fixture"."agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref", "purged_at", "workspace") VALUES ('agent-fixture', 'Fixture', NULL, 'rev-agent', '1767614400000', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref", "purged_at", "workspace") VALUES ('flow-fixture', 'Workflow fixture', NULL, 'rev-flow', '1767614400000', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref", "purged_at", "workspace") VALUES ('native-fixture', 'Native fixture', NULL, 'rev-native', '1767614400000', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES ('1', 'run-cancelled', 'cancel', 'null', '1767614400000', '1767614400000', NULL, '0', NULL);
INSERT INTO "agentrun_release_fixture"."commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES ('2', 'run-end-retry', 'stop', 'null', '1767614400000', NULL, NULL, '0', NULL);
INSERT INTO "agentrun_release_fixture"."commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES ('3', 'run-person-stopped', 'stop', 'null', '1767614400000', '1767614400000', NULL, '0', NULL);
INSERT INTO "agentrun_release_fixture"."commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES ('4', 'run-reopened', 'steer', '{"text":"Read the next page."}', '1767614400000', NULL, NULL, '0', NULL);
INSERT INTO "agentrun_release_fixture"."hand_backs" ("run_id", "runner", "epoch", "at") VALUES ('run-backoff', 'fixture-runner', '1', '1767614400000');
INSERT INTO "agentrun_release_fixture"."hand_backs" ("run_id", "runner", "epoch", "at") VALUES ('run-end-retry', 'fixture-runner', '1', '1767614400000');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-cancelled', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, NULL, '0', 'unknown', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-cli-interrupted', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, NULL, '0', 'unknown', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-completed', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, '0.01', '0', 'known', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-completed-workflow', 'flow-fixture', '1767614400000', 'agent', NULL, NULL, NULL, '0.01', '0', 'known', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-escalated', 'flow-fixture', '1767614400000', 'agent', NULL, NULL, NULL, NULL, '0', 'unknown', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-failed', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, NULL, '0', 'unknown', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-imported', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, '0.01', '0', 'known', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-person-stopped', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, NULL, '0', 'unknown', '[]');
INSERT INTO "agentrun_release_fixture"."learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-reopened', 'agent-fixture', '1767614400000', 'agent', NULL, NULL, NULL, '0.01', '0', 'known', '[]');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-backoff', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-cancelled', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-claimed', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-cli-interrupted', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-completed', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-completed-workflow', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-end-retry', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-escalated', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-failed', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-held-person', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-imported', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-native-busy', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-approval', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-budget', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-pause', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-question', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-person-stopped', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-reopened', '1', NULL, NULL, '{"id":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-backoff', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cancelled', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cancelled', '3', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"stopped","outcome":"cancelled","summary":"cancelled"},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-claimed', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', '3', '1', NULL, '1', '{"kind":"agentrun.turn.start","data":{"at":1767614400000},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', '4', '1', NULL, '1', '{"kind":"agentrun.turn.end","data":{"status":"interrupted"},"id":4,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', '5', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"stopped","outcome":"stopped","summary":"the turn was interrupted"},"id":5,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed', '3', '1', NULL, '1', '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"The fixture was read."}],"usage":{"cost":{"total":0.01}},"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed', '4', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"ended","outcome":"completed","summary":"The fixture was read.","costUsd":0.01},"id":4,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed-workflow', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed-workflow', '3', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"ended","outcome":"completed","summary":"The fixture was read.","costUsd":0.01,"output":{"answer":"The fixture was read."}},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-end-retry', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-escalated', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-escalated', '3', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"ended","outcome":"escalated","review":{"kind":"review","node":null,"reason":"Check the selected page."}},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-failed', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-failed', '3', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"failed","summary":"The fixture could not read the page."},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-held-person', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-held-person', '3', '1', NULL, '1', '{"kind":"agent.handover","data":{"state":"waiting","id":"handover-1","session":"browser-1","instruction":"Choose a page.","completion_condition":"The page is selected.","asked_at":"2026-01-05T12:00:01.000Z","expires_at":"2026-01-05T13:00:00.000Z"},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-imported', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-imported', '3', '1', NULL, '1', '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"The fixture was read."}],"usage":{"cost":{"total":0.01}},"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-native-busy', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-native-busy', '3', '1', NULL, '1', '{"kind":"agentrun.native.waiting","data":{"project":"/fixture/project"},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-approval', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-approval', '3', '1', NULL, '1', '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"tool_use","content":[{"type":"toolCall","id":"call-1","name":"web_fetch","arguments":{"url":"https://example.test/page"}}],"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-approval', '4', '1', NULL, '1', '{"kind":"agentrun.ask","data":{"callId":"call-1","tool":"web_fetch","args":{"url":"https://example.test/page"},"requestedAt":"2026-01-05T12:00:02.000Z","price":0.01},"id":4,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-budget', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-budget', '3', '1', NULL, '1', '{"kind":"agentrun.budget","data":{"pending":{"kind":"budget","cap_usd":0.5,"spent_usd":0.4,"held_usd":0.05,"needs_usd":0.2,"least_cap_usd":0.65,"suggested_cap_usd":1},"words":"Out of budget."},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-pause', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-pause', '3', '1', NULL, '1', '{"kind":"agentrun.pause","data":{"takes":[]},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-question', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-question', '3', '1', NULL, '1', '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"tool_use","content":[{"type":"toolCall","id":"call-1","name":"ask_person","arguments":{"question":"Which page should I read?"}}],"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-question', '4', '1', NULL, '1', '{"kind":"pi.tool-result","model":[{"role":"tool","toolCallId":"call-1","content":[{"type":"text","text":"ok"}],"timestamp":1767614402000}],"id":4,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-person-stopped', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-person-stopped', '3', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"stopped","outcome":"stopped","summary":"Stopped by the person."},"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-reopened', '2', '1', NULL, '1', '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-reopened', '3', '1', NULL, '1', '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"The fixture was read."}],"usage":{"cost":{"total":0.01}},"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-reopened', '4', '1', NULL, '1', '{"kind":"agentrun.end","data":{"state":"ended","outcome":"completed","summary":"The fixture was read.","costUsd":0.01},"id":4,"conversationId":1}');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-backoff', '3', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-cancelled', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-claimed', '3', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-cli-interrupted', '6', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-completed', '5', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-completed-workflow', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-end-retry', '3', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-escalated', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-failed', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-held-person', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-imported', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-native-busy', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-approval', '5', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-budget', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-pause', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-question', '5', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-person-stopped', '4', '2');
INSERT INTO "agentrun_release_fixture"."pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-reopened', '5', '2');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-backoff', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-backoff', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cancelled', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cancelled', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cancelled', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-claimed', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-claimed', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', '4', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', '5', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', '4', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed-workflow', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed-workflow', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed-workflow', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-end-retry', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-end-retry', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-escalated', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-escalated', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-escalated', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-failed', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-failed', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-failed', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-held-person', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-held-person', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-held-person', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-imported', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-imported', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-imported', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-native-busy', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-native-busy', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-native-busy', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', '4', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-budget', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-budget', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-budget', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-pause', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-pause', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-pause', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', '4', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-person-stopped', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-person-stopped', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-person-stopped', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', '1', 'conversation');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', '2', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', '3', 'entry');
INSERT INTO "agentrun_release_fixture"."pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', '4', 'entry');
INSERT INTO "agentrun_release_fixture"."revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "created_at", "external_version", "mcp_pin", "monid_pin") VALUES ('rev-agent', 'agent-fixture', NULL, 'agentic', '{"instructions":"Read the fixture."}', NULL, NULL, NULL, '1767614400000', NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "created_at", "external_version", "mcp_pin", "monid_pin") VALUES ('rev-flow', 'flow-fixture', NULL, 'workflow', '{"workflow":{"v":2,"name":"fixture","schemas":{"Input":{"type":"object"},"Output":{"type":"object"}},"input":{"schemaId":"Input"},"output":{"schemaId":"Output","path":"answer"},"root":{"node":"chain","steps":[{"node":"extract","label":"answer","instructions":"Read the fixture.","out":"Output","as":"answer"}]}}}', NULL, NULL, NULL, '1767614400000', NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "created_at", "external_version", "mcp_pin", "monid_pin") VALUES ('rev-native', 'native-fixture', NULL, 'agentic', '{"instructions":"Read the fixture.","native":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, NULL, NULL, '1767614400000', NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-backoff', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-cancelled', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-claimed', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-cli-interrupted', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-completed', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-completed-workflow', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-end-retry', '1', '1', '1', NULL, 'retry', 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-escalated', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-failed', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-held-person', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-native-busy', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-approval', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-budget', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-pause', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-question', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-person-stopped', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-reopened', '1', '1', '1', NULL, NULL, 'fixture-runner', 'queued', '2', '1767614400000');
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('1', 'run-backoff', 'running', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('10', 'run-native-busy', 'parked', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('11', 'run-parked-approval', 'parked', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('12', 'run-parked-budget', 'parked', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('13', 'run-parked-pause', 'parked', NULL, '1', 'fixture-runner');
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('14', 'run-parked-pause', 'parked', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('15', 'run-parked-question', 'parked', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('16', 'run-person-stopped', 'stopped', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('18', 'run-reopened', 'ended', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('19', 'run-reopened', 'running', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('2', 'run-cancelled', 'stopped', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('3', 'run-cli-interrupted', 'stopped', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('4', 'run-completed', 'ended', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('5', 'run-completed-workflow', 'ended', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('6', 'run-end-retry', 'running', NULL, '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('7', 'run-escalated', 'ended', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('8', 'run-failed', 'failed', '1767614400000', '2', NULL);
INSERT INTO "agentrun_release_fixture"."run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES ('9', 'run-native-busy', 'parked', NULL, '1', 'fixture-runner');
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-backoff', '{"input":{"content":"Read the fixture."},"title":"backoff","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-cancelled', '{"input":{"content":"Read the fixture."},"title":"cancelled","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-claimed', '{"input":{"content":"Read the fixture."},"title":"claimed","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-cli-interrupted', '{"input":{"content":"Read the fixture."},"title":"cli-interrupted","place":{"mode":"runner"},"harness":"codex"}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-completed', '{"input":{"content":"Read the fixture."},"title":"completed","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-completed-workflow', '{"input":{},"title":"completed-workflow","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-end-retry', '{"input":{"content":"Read the fixture."},"title":"end-retry","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-escalated', '{"input":{},"title":"escalated","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-failed', '{"input":{"content":"Read the fixture."},"title":"failed","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-held-person', '{"input":{"content":"Read the fixture."},"title":"held-person","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-imported', '{"input":{"content":"Read the fixture."},"title":"Imported fixture","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-learning', '{"input":{"runId":"run-completed"},"title":"learning","place":{"mode":"runner"},"harness":"learning"}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-native', '{"input":{"content":"Read the fixture."},"title":"native","place":{"mode":"runner"},"native":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-native-busy', '{"input":{"content":"Read the fixture."},"title":"native-busy","place":{"mode":"runner"},"native":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-parked-approval', '{"input":{"content":"Read the fixture."},"title":"parked-approval","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-parked-budget', '{"input":{"content":"Read the fixture."},"title":"parked-budget","place":{"mode":"runner"},"max_cost_usd":0.5}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-parked-pause', '{"input":{},"title":"parked-pause","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-parked-question', '{"input":{"content":"Read the fixture."},"title":"parked-question","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-person-stopped', '{"input":{"content":"Read the fixture."},"title":"person-stopped","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-queued', '{"input":{"content":"Read the fixture."},"title":"queued","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-reopened', '{"input":{"content":"Read the fixture."},"title":"reopened","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."run_launch" ("run_id", "body", "sealed", "created_at", "census") VALUES ('run-workflow', '{"input":{},"title":"workflow","place":{"mode":"runner"}}', NULL, '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-backoff', 'agent-fixture', 'rev-agent', 'running', '2', NULL, NULL, NULL, '1767614460000', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '4', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-cancelled', 'agent-fixture', 'rev-agent', 'stopped', '2', NULL, NULL, NULL, NULL, NULL, NULL, 'cancelled', 'cancelled', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '6', NULL, 'cancelled', '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-claimed', 'agent-fixture', 'rev-agent', 'running', '1', 'fixture-runner', '1767614460000', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '3', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-cli-interrupted', 'agent-fixture', 'rev-agent', 'stopped', '2', NULL, NULL, NULL, NULL, NULL, NULL, 'the turn was interrupted', 'stopped', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '4', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-completed', 'agent-fixture', 'rev-agent', 'ended', '2', NULL, NULL, NULL, NULL, '0.01', NULL, 'The fixture was read.', 'completed', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '4', NULL, 'completed', '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-completed-workflow', 'flow-fixture', 'rev-flow', 'ended', '2', NULL, NULL, NULL, NULL, '0.01', NULL, 'The fixture was read.', 'completed', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '4', NULL, 'completed', '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-end-retry', 'agent-fixture', 'rev-agent', 'running', '2', NULL, NULL, NULL, '1767614460000', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '5', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-escalated', 'flow-fixture', 'rev-flow', 'ended', '2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'escalated', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '4', NULL, 'completed', '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-failed', 'agent-fixture', 'rev-agent', 'failed', '2', NULL, NULL, NULL, NULL, NULL, NULL, 'The fixture could not read the page.', NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '4', NULL, 'failed', '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-held-person', 'agent-fixture', 'rev-agent', 'running', '1', 'fixture-runner', '1767614460000', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '3', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-imported', 'agent-fixture', 'rev-agent', 'ended', '0', NULL, NULL, NULL, NULL, '0.01', NULL, 'The fixture was read.', NULL, NULL, '{"source":"codex","session":"fixture-imported-session"}', NULL, NULL, '1767614400000', '1767614401000', '0', NULL, '2', NULL, 'completed', '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-learning', 'agent-fixture', 'rev-agent', 'queued', '0', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '1', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-native', 'native-fixture', 'rev-native', 'queued', '0', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '1', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-native-busy', 'native-fixture', 'rev-native', 'parked', '2', NULL, NULL, '1767614460000', NULL, NULL, NULL, 'Waiting for the other native job in this source project.', NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', NULL, '0', NULL, '5', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-parked-approval', 'agent-fixture', 'rev-agent', 'parked', '2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', NULL, '0', NULL, '4', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-parked-budget', 'agent-fixture', 'rev-agent', 'parked', '2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', NULL, '0', NULL, '4', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-parked-pause', 'flow-fixture', 'rev-flow', 'parked', '2', NULL, NULL, NULL, NULL, NULL, NULL, 'Paused.', NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', NULL, '0', NULL, '5', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-parked-question', 'agent-fixture', 'rev-agent', 'parked', '2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', NULL, '0', NULL, '4', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-person-stopped', 'agent-fixture', 'rev-agent', 'stopped', '2', NULL, NULL, NULL, NULL, NULL, NULL, 'Stopped by the person.', 'stopped', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '6', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-purged', 'agent-fixture', 'rev-agent', 'ended', '2', NULL, NULL, NULL, NULL, '0.01', '{"purged":{"meters":{},"spend":{"usd":0.01},"learning":null}}', NULL, 'completed', NULL, NULL, NULL, '1767614400000', '1767614400000', '1767614400000', '0', NULL, '5', NULL, NULL, '5', '0', NULL, '0', '1767614400000', NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-queued', 'agent-fixture', 'rev-agent', 'queued', '0', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '1', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-reopened', 'agent-fixture', 'rev-agent', 'running', '2', NULL, NULL, NULL, NULL, '0.01', NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', '1767614400000', NULL, '0', NULL, '6', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "started_at", "ended_at", "cost_upper_bound", "labels", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "disk", "workspace", "fetch_group") VALUES ('run-workflow', 'flow-fixture', 'rev-flow', 'queued', '0', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '1767614400000', NULL, '0', NULL, '1', NULL, NULL, '0', '0', NULL, '0', NULL, NULL, NULL, NULL);
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('1', 'initial', '2366e3fb5c94b31ecb8f412eb2bbe361cbd62a8e97cbc447ee0ff6a0ef7a288e', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('10', 'imported_templates', '281de698c10bd8617b78037f3290504c626cdf7a368c0efa421dc00cf58a4b37', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('11', 'revision_mcp_pin', 'efd07de248af267a4d436a7c52117d526b64310251a01e7c90ac9fe2dd8abd64', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('12', 'revision_monid_pin', 'feae2b9fa225e9d17cd080e6854771c7b8ed9c48fe68c40041605e4b316d9d65', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('13', 'native_command_owner', '52f41cde3b8ef57a2c1589cb0a90fde7ff7ea1b900cdc91aca28569f3fa8b887', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('14', 'run_cost_upper_bound', '2cdce94930f9d3877335056a06d0eaaec32db9fd3e1f2fb9d3ad7acaa87c8b4b', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('15', 'run_labels', '5377399f07f4400859ebfecc92da120eaabfd88bc85c4685f86308728265722c', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('16', 'minted_tokens', '7c04fb526b9667a67e908ae904989ff6466c5f31e64118d935e4c6eacff34afa', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('17', 'run_listing', '2b76dab974b42c09b0d201d3cc9cfa9af508e9ea6e69bdc396dece75dfe81b80', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('18', 'trigger_template', '46d5bd2a6c162093e01b3a51e810ce091c9aa29927debfa165c618de42507b4a', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('19', 'runner_relays', '795fa95cbf4a900996b7c0eb759c14f779f3ccf363bb0bae08294b47ebd62a59', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('2', 'external_agents', 'ce0220e6030da257db3ed541f4fff126e769af14eafb9775d5d396231bbb6a63', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('20', 'runners', 'bba86f350a904e8f7959f4ce2f42d597ef89666efa26f1adecbb4a0204bf8ccf', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('21', 'purged', '761742cac429582890c14590fbe6d2e0372eb44482f93a721dd659264d9085d5', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('22', 'computer_intervals', '9ad5ef331a554d5f2ffe4687e3de7306e2a0d3805a77b0dc0e811aae6169304c', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('23', 'computer_interval_resources', 'dc4164f278937b3c5115dca219f0a3784a2d7a14253b2d4bd838a20e64b65bac', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('24', 'runner_capacity', '3035c97e7576de5002d715babe89adb327b62816605c536faabb02bd0a2c11fe', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('25', 'run_attempts', '754fd93c991d1a734122d08c53a2df09629ec9ab754169a44f1959c800bd2e69', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('26', 'run_disk', '7cb333804f3cf94f887e9cd3a91191908ca52c711ecc6072b78d0127abc88de8', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('27', 'run_launch_census', '1742184904133a5a2941eb6b40e5f58d576082732f723a2307f979196e8aba6e', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('28', 'learning_ledger', 'c9bd9bbe9b3e2c705d02e14f97ad3dc26aa68aeb4c940f3da624207fb0c0d7f3', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('29', 'run_launch_census_settle', '1e2daaab445d86a5d0390e8560f20a62a298078343fb7c427156560d78843d6e', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('3', 'commands_one_answer', '3d113001529ecfa72ae1d2ed7fde4c12ba5aeb8c2b67c520ae07acf9232ffc35', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('30', 'learning_ledger_epoch', '600c68f88548c73e7e2d5da564f1328171da63a32d2b02a60cae5afa9f2fe770', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('31', 'learning_ledger_calls', '975484a807a6d1f460180a3484afa0e034bdf6875b5cb328b6f8236c83168e4b', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('32', 'learning_rows', 'c89b4a7ac555b149a43b6f3e35e0eaa13d10ebbf6376dcc36d34226035304e59', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('33', 'workspace', 'de024db4bd6f0ba89c6f5ece2c4ec645b360b57730898eb4a277abc5ef51e799', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('34', 'learning_ledger_rerecorded', 'd3f8d721a55c941b405bc13aade8e042d823e9c6abca1bb2897e48ad7bdc68ac', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('35', 'trigger_firing_hooked', 'c9b03f58b9e72e94b9708b17fca9e73070094715ee281e34fb60411ac0e692ba', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('36', 'imported_templates_by_workspace', '0cea782b721b903c2a0664ae854f773f89a1a2eb6d8fc5e53061dd26efe930e1', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('37', 'runner_floor', '63768c8b62e8235392e131aba7a9bed50b2fcba7a6a0b97ab1f9e6f18ff630b0', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('38', 'trigger_conversation_opener', '153ba57cf930c79867c8c2840f99c3c1a5712231847339d390846bec6d972f0e', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('39', 'agent_panes', 'e15084a71ccf2296935429fe08b38d96cc94925f7fc5666418c6888faf2ac176', '1767614400000', 'true');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('4', 'runs_outcome_stop_or_cancel', '426ae111a6a024c9f15dc1ba31ca152ffffbc19cf3fa5bf81e31eb92f59d6354', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('40', 'run_fetch_group', '2551235fe5d67cfb8be640269a89c397f36b73a6ed03e35ee7137152c232e99a', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('5', 'learning_rounds', '3e227ff940bb426adf1f8202e0a9515ee017cd642e92ca5770d05086dca4f107', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('6', 'run_changes_channel_attempts', '56408c1d2a33f8578963a733418caa5b44bd95267ce5ab68ed23ab461aade79c', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('7', 'viewer_host', '97b65245cb0b355d8b2fc9efaa14adc4f533a2dc6efff263414ad895f894b14a', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('8', 'paired_computers', 'bad32ac482725b2ac20e7e6ca406dcb5a09160100398fd678b34548950f58dab', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."schema_migrations" ("version", "name", "sha256", "applied_at", "runners_breaking") VALUES ('9', 'commands_answer', 'e0263518e38d7a1ab0326c682c2aaa5c650d0960732c35a8e323e4cda8c3bd87', '1767614400000', 'false');
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('agent.purging.fixture-removed', 'true', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('agent.run_learning.agent-fixture.run-completed', '{"run":"run-completed","at":1767614400000}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('agent_computer:agent-fixture', '{"provider":"docker","kind":"desktop","id":"fixture-computer","state":"kept"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('approvers', '{"approvers":[]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('archil', '{"diskId":"dsk-0000000000000001","region":"us-east-1","s3Url":"https://s3.example.test"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('archil.agent.agent-fixture', '{"diskId":"dsk-0000000000000001"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('archil.run.run-queued', '{"diskId":"dsk-0000000000000002"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('archil.workspace-disk', '{"diskId":"dsk-0000000000000003"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('browser_hold:run-held-person', '{"session":"browser-1","at":"2026-01-05T12:00:01.000Z","epoch":1}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('browser_wait_ended:run-parked-question', '{"at":"2026-01-05T12:00:02.000Z","why":"The fixture browser closed."}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('claude_login', '{"enabled":false}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('computer_kept:run-parked-budget', '{"provider":"docker","kind":"desktop","id":"fixture-parked","epoch":1,"until":1767614460000}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('harness-keys', '{"v":1,"rows":{}}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('idempotency.at_work.fixture.start', '1767614400000', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('learning.reset-at.agent-fixture', '{"at":1767614400000}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('learning_ask:fixture', '{"event_id":"fixture","run_id":"run-completed","at":"2026-01-05T12:00:00.000Z"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('learning_judge', '{"v":1,"judged":[],"relay":[]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('mcp.api_only_origins', '{"origins":["https://tools.example.test"]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('mcp.composio-account/fixture-mcp', '{"of":1767614400000,"state":"disconnected","checked_at":"2026-01-05T12:00:00.000Z"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('mcp.composio/fixture-mcp', '{"of":1767614400000,"toolkit":"fixture"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('mcp.private_oauth_hosts', '{"hosts":["tools.example.test"]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('mcp.server_own', '{"own":["fixture-mcp"]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('mcp.source/fixture-mcp', '{"of":1767614400000,"by":"fixture"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('model_gateway', '{"base_url":"https://models.example.test"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('native.remote.command.fixture', '{"connector_id":"fixture","command_id":"fixture","target_id":"fixture","state":"complete","batches":[]}', '1767614400000', 'fixture');
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('native.remote.enrollment.9283119b9008dfb1ff527cbbdc2ba455ab3b9ee1328162185c61069f2bb73ca2', '{"expires":1767614460000,"label":"Fixture machine"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('native.remote.target.fixture.fixture', '{"target_id":"fixture","agent_id":"native-fixture","name":"Fixture","target":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('run_listing_folders', '{}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('run_listing_keys', '{}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('sdk-run:run-imported', '{"run_id":"run-imported","batches":[]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('server.data_root', '{"v":1,"id":"fixture-data"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('server.run_env', '{"v":1,"names":[]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('server_id', '"fixture-server"', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('source-sync.checkpoint.native-fixture.6ac15aaecb867e46fbc573c274a162a6e6a9cdd863fc43f5daf6b53e2d153518', '{"run_id":"run-native","entry_id":null,"attempt_epoch":1,"status":"uncertain"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('source-sync.tool.native-fixture.bc0fbae597b44dd679d4568df8753ee7f22badab386d06dbd638986d539e3f93', '{"requirement":"b94a7c11136831b216ecdde5f5d7105223dba64cb588bd62679eb11fbf1c5c9e","server":"fixture-mcp","stamp":{"url":"https://tools.example.test/mcp","auth":"none","credential":null,"sealedHash":null,"tools":"4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"}}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('suggestions.item.fixture', '{"id":"fixture","status":"dismissed"}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('suggestions.scan.example/fixture', '{"at":"2026-01-05T12:00:00.000Z","items":[]}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('tool-key-checks', '{"v":1,"checks":{},"seals":{}}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('tool-settings', '{"web_search":{"provider":"off"}}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."settings" ("key", "value", "updated_at", "connector_id") VALUES ('webhook-out', '{"enabled":false}', '1767614400000', NULL);
INSERT INTO "agentrun_release_fixture"."store_meta" ("singleton", "schema_version", "flushes", "ledger_backfilled", "ledger_rerecorded") VALUES ('1', '40', '1', '1', '1');
SELECT pg_catalog.setval('"agentrun_release_fixture"."channel_attempts_seq_seq"', 1, false);
SELECT pg_catalog.setval('"agentrun_release_fixture"."commands_id_seq"', 4, true);
SELECT pg_catalog.setval('"agentrun_release_fixture"."run_changes_seq_seq"', 19, true);
SELECT pg_catalog.setval('"agentrun_release_fixture"."sign_in_tombstones_id_seq"', 1, false);
SELECT pg_catalog.setval('"agentrun_release_fixture"."trigger_firings_ord_seq"', 1, false);

--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

SET default_tablespace = '';

--
-- Name: agent_attaches agent_attaches_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."agent_attaches"
    ADD CONSTRAINT "agent_attaches_pkey" PRIMARY KEY ("run_id", "cli");


--
-- Name: agent_panes agent_panes_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."agent_panes"
    ADD CONSTRAINT "agent_panes_pkey" PRIMARY KEY ("agent_id");


--
-- Name: agents agents_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."agents"
    ADD CONSTRAINT "agents_pkey" PRIMARY KEY ("id");


--
-- Name: channel_attempts channel_attempts_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_attempts"
    ADD CONSTRAINT "channel_attempts_pkey" PRIMARY KEY ("seq");


--
-- Name: channel_attempts channel_attempts_try_id_key; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_attempts"
    ADD CONSTRAINT "channel_attempts_try_id_key" UNIQUE ("try_id");


--
-- Name: channel_posts channel_posts_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_posts"
    ADD CONSTRAINT "channel_posts_pkey" PRIMARY KEY ("id");


--
-- Name: channel_told channel_told_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_told"
    ADD CONSTRAINT "channel_told_pkey" PRIMARY KEY ("channel", "run_id", "marker");


--
-- Name: commands commands_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."commands"
    ADD CONSTRAINT "commands_pkey" PRIMARY KEY ("id");


--
-- Name: computer_intervals computer_intervals_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."computer_intervals"
    ADD CONSTRAINT "computer_intervals_pkey" PRIMARY KEY ("provider", "provider_id");


--
-- Name: computer_ledger computer_ledger_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."computer_ledger"
    ADD CONSTRAINT "computer_ledger_pkey" PRIMARY KEY ("provider", "session_id");


--
-- Name: computer_viewers computer_viewers_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."computer_viewers"
    ADD CONSTRAINT "computer_viewers_pkey" PRIMARY KEY ("run_id", "kind", "tag");


--
-- Name: idempotency idempotency_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."idempotency"
    ADD CONSTRAINT "idempotency_pkey" PRIMARY KEY ("scope", "key");


--
-- Name: learning_items learning_items_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_items"
    ADD CONSTRAINT "learning_items_pkey" PRIMARY KEY ("agent_id", "kind", "name", "version");


--
-- Name: learning_ledger learning_ledger_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_ledger"
    ADD CONSTRAINT "learning_ledger_pkey" PRIMARY KEY ("run_id");


--
-- Name: learning learning_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning"
    ADD CONSTRAINT "learning_pkey" PRIMARY KEY ("agent_id", "key");


--
-- Name: learning_proposals learning_proposals_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_proposals"
    ADD CONSTRAINT "learning_proposals_pkey" PRIMARY KEY ("run_id", "round");


--
-- Name: learning_records learning_records_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_records"
    ADD CONSTRAINT "learning_records_pkey" PRIMARY KEY ("agent_id", "kind", "seq");


--
-- Name: learning_saves learning_saves_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_saves"
    ADD CONSTRAINT "learning_saves_pkey" PRIMARY KEY ("agent_id", "version");


--
-- Name: learning_spend learning_spend_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_spend"
    ADD CONSTRAINT "learning_spend_pkey" PRIMARY KEY ("run_id", "kind", "round");


--
-- Name: mcp_oauth_pending mcp_oauth_pending_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."mcp_oauth_pending"
    ADD CONSTRAINT "mcp_oauth_pending_pkey" PRIMARY KEY ("state");


--
-- Name: mcp_servers mcp_servers_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."mcp_servers"
    ADD CONSTRAINT "mcp_servers_pkey" PRIMARY KEY ("name");


--
-- Name: minted_tokens minted_tokens_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."minted_tokens"
    ADD CONSTRAINT "minted_tokens_pkey" PRIMARY KEY ("machine");


--
-- Name: minted_tokens minted_tokens_token_sha256_key; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."minted_tokens"
    ADD CONSTRAINT "minted_tokens_token_sha256_key" UNIQUE ("token_sha256");


--
-- Name: paired_computers paired_computers_pairing_id_key; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."paired_computers"
    ADD CONSTRAINT "paired_computers_pairing_id_key" UNIQUE ("pairing_id");


--
-- Name: paired_computers paired_computers_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."paired_computers"
    ADD CONSTRAINT "paired_computers_pkey" PRIMARY KEY ("id");


--
-- Name: paired_computers paired_computers_token_sha256_key; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."paired_computers"
    ADD CONSTRAINT "paired_computers_token_sha256_key" UNIQUE ("token_sha256");


--
-- Name: pairing_codes pairing_codes_id_key; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pairing_codes"
    ADD CONSTRAINT "pairing_codes_id_key" UNIQUE ("id");


--
-- Name: pairing_codes pairing_codes_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pairing_codes"
    ADD CONSTRAINT "pairing_codes_pkey" PRIMARY KEY ("code_sha256");


--
-- Name: pi_commit_writes pi_commit_writes_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_commit_writes"
    ADD CONSTRAINT "pi_commit_writes_pkey" PRIMARY KEY ("run_id", "seq", "kind", "id");


--
-- Name: pi_conversations pi_conversations_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_conversations"
    ADD CONSTRAINT "pi_conversations_pkey" PRIMARY KEY ("run_id", "id");


--
-- Name: pi_document_revisions pi_document_revisions_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_document_revisions"
    ADD CONSTRAINT "pi_document_revisions_pkey" PRIMARY KEY ("run_id", "document_id", "seq");


--
-- Name: pi_documents pi_documents_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_documents"
    ADD CONSTRAINT "pi_documents_pkey" PRIMARY KEY ("run_id", "id");


--
-- Name: pi_entries pi_entries_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_entries"
    ADD CONSTRAINT "pi_entries_pkey" PRIMARY KEY ("run_id", "id");


--
-- Name: pi_metadata pi_metadata_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_metadata"
    ADD CONSTRAINT "pi_metadata_pkey" PRIMARY KEY ("run_id");


--
-- Name: pi_record_ids pi_record_ids_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_record_ids"
    ADD CONSTRAINT "pi_record_ids_pkey" PRIMARY KEY ("run_id", "id");


--
-- Name: pi_submissions pi_submissions_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_submissions"
    ADD CONSTRAINT "pi_submissions_pkey" PRIMARY KEY ("run_id", "id");


--
-- Name: pi_tasks pi_tasks_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."pi_tasks"
    ADD CONSTRAINT "pi_tasks_pkey" PRIMARY KEY ("run_id", "id");


--
-- Name: review_ledger review_ledger_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."review_ledger"
    ADD CONSTRAINT "review_ledger_pkey" PRIMARY KEY ("repo", "pr", "head_sha", "firing_key");


--
-- Name: revisions revisions_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."revisions"
    ADD CONSTRAINT "revisions_pkey" PRIMARY KEY ("id");


--
-- Name: run_attempts run_attempts_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_attempts"
    ADD CONSTRAINT "run_attempts_pkey" PRIMARY KEY ("run_id", "epoch");


--
-- Name: run_changes run_changes_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_changes"
    ADD CONSTRAINT "run_changes_pkey" PRIMARY KEY ("seq");


--
-- Name: run_launch run_launch_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_launch"
    ADD CONSTRAINT "run_launch_pkey" PRIMARY KEY ("run_id");


--
-- Name: run_live run_live_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_live"
    ADD CONSTRAINT "run_live_pkey" PRIMARY KEY ("run_id");


--
-- Name: run_origins run_origins_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_origins"
    ADD CONSTRAINT "run_origins_pkey" PRIMARY KEY ("key");


--
-- Name: runners runners_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."runners"
    ADD CONSTRAINT "runners_pkey" PRIMARY KEY ("runner");


--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."runs"
    ADD CONSTRAINT "runs_pkey" PRIMARY KEY ("id");


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."schema_migrations"
    ADD CONSTRAINT "schema_migrations_pkey" PRIMARY KEY ("version");


--
-- Name: sealed_keys sealed_keys_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."sealed_keys"
    ADD CONSTRAINT "sealed_keys_pkey" PRIMARY KEY ("name");


--
-- Name: settings settings_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."settings"
    ADD CONSTRAINT "settings_pkey" PRIMARY KEY ("key");


--
-- Name: sign_in_tombstones sign_in_tombstones_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."sign_in_tombstones"
    ADD CONSTRAINT "sign_in_tombstones_pkey" PRIMARY KEY ("id");


--
-- Name: sign_ins sign_ins_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."sign_ins"
    ADD CONSTRAINT "sign_ins_pkey" PRIMARY KEY ("agent_id", "provider");


--
-- Name: store_meta store_meta_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."store_meta"
    ADD CONSTRAINT "store_meta_pkey" PRIMARY KEY ("singleton");


--
-- Name: trigger_conversations trigger_conversations_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_conversations"
    ADD CONSTRAINT "trigger_conversations_pkey" PRIMARY KEY ("trigger_id", "key");


--
-- Name: trigger_firings trigger_firings_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_firings"
    ADD CONSTRAINT "trigger_firings_pkey" PRIMARY KEY ("trigger_id", "key");


--
-- Name: trigger_scopes trigger_scopes_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_scopes"
    ADD CONSTRAINT "trigger_scopes_pkey" PRIMARY KEY ("kind", "scope");


--
-- Name: trigger_settings trigger_settings_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_settings"
    ADD CONSTRAINT "trigger_settings_pkey" PRIMARY KEY ("adapter", "scope", "field");


--
-- Name: triggers triggers_agent_id_name_key; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."triggers"
    ADD CONSTRAINT "triggers_agent_id_name_key" UNIQUE ("agent_id", "name");


--
-- Name: triggers triggers_pkey; Type: CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."triggers"
    ADD CONSTRAINT "triggers_pkey" PRIMARY KEY ("id");


--
-- Name: agents_by_workspace; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "agents_by_workspace" ON "agentrun_release_fixture"."agents" USING "btree" ("workspace", "created_at");


--
-- Name: agents_external; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "agents_external" ON "agentrun_release_fixture"."agents" USING "btree" ("external_ref") WHERE ("external_ref" IS NOT NULL);


--
-- Name: channel_attempts_by_channel; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "channel_attempts_by_channel" ON "agentrun_release_fixture"."channel_attempts" USING "btree" ("channel", "seq");


--
-- Name: channel_posts_by_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "channel_posts_by_run" ON "agentrun_release_fixture"."channel_posts" USING "btree" ("run_id");


--
-- Name: channel_posts_due; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "channel_posts_due" ON "agentrun_release_fixture"."channel_posts" USING "btree" ("state", "next_at");


--
-- Name: commands_by_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "commands_by_run" ON "agentrun_release_fixture"."commands" USING "btree" ("run_id", "id");


--
-- Name: commands_one_answer; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "commands_one_answer" ON "agentrun_release_fixture"."commands" USING "btree" ("run_id", ((("body")::json ->> 'approval'::"text"))) WHERE (("kind" = ANY (ARRAY['approve'::"text", 'deny'::"text"])) AND ("refused" IS NULL));


--
-- Name: commands_untaken; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "commands_untaken" ON "agentrun_release_fixture"."commands" USING "btree" ("run_id") WHERE ("taken_at" IS NULL);


--
-- Name: computer_intervals_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "computer_intervals_run" ON "agentrun_release_fixture"."computer_intervals" USING "btree" ("run_id", "started_at");


--
-- Name: hand_backs_at; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "hand_backs_at" ON "agentrun_release_fixture"."hand_backs" USING "btree" ("at");


--
-- Name: hand_backs_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "hand_backs_run" ON "agentrun_release_fixture"."hand_backs" USING "btree" ("run_id");


--
-- Name: imported_templates_in_workspace; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "imported_templates_in_workspace" ON "agentrun_release_fixture"."imported_templates" USING "btree" ("workspace", "id") WHERE ("workspace" IS NOT NULL);


--
-- Name: imported_templates_of_none; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "imported_templates_of_none" ON "agentrun_release_fixture"."imported_templates" USING "btree" ("id") WHERE ("workspace" IS NULL);


--
-- Name: learning_items_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_items_run" ON "agentrun_release_fixture"."learning_items" USING "btree" ("by_run");


--
-- Name: learning_items_version; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_items_version" ON "agentrun_release_fixture"."learning_items" USING "btree" ("agent_id", "version");


--
-- Name: learning_ledger_agent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_ledger_agent" ON "agentrun_release_fixture"."learning_ledger" USING "btree" ("agent_id");


--
-- Name: learning_ledger_by_hand; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_ledger_by_hand" ON "agentrun_release_fixture"."learning_ledger" USING "btree" ("agent_id", "path", "started_at", "run_id");


--
-- Name: learning_proposals_by_agent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_proposals_by_agent" ON "agentrun_release_fixture"."learning_proposals" USING "btree" ("agent_id", "created_at" DESC);


--
-- Name: learning_proposals_by_learning_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_proposals_by_learning_run" ON "agentrun_release_fixture"."learning_proposals" USING "btree" ("learning_run_id") WHERE ("learning_run_id" IS NOT NULL);


--
-- Name: learning_records_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_records_run" ON "agentrun_release_fixture"."learning_records" USING "btree" ("run_id");


--
-- Name: learning_saves_id; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "learning_saves_id" ON "agentrun_release_fixture"."learning_saves" USING "btree" ("agent_id", "id");


--
-- Name: learning_saves_merge; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "learning_saves_merge" ON "agentrun_release_fixture"."learning_saves" USING "btree" ("agent_id", "merge_key");


--
-- Name: learning_saves_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_saves_run" ON "agentrun_release_fixture"."learning_saves" USING "btree" ("by_run");


--
-- Name: learning_spend_agent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_spend_agent" ON "agentrun_release_fixture"."learning_spend" USING "btree" ("agent_id");


--
-- Name: learning_spend_of_run; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "learning_spend_of_run" ON "agentrun_release_fixture"."learning_spend" USING "btree" ("of_run") WHERE ("of_run" IS NOT NULL);


--
-- Name: pi_conversations_by_owner_conversation; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_conversations_by_owner_conversation" ON "agentrun_release_fixture"."pi_conversations" USING "btree" ("run_id", "owner_conversation_id", "id");


--
-- Name: pi_conversations_by_owner_task; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_conversations_by_owner_task" ON "agentrun_release_fixture"."pi_conversations" USING "btree" ("run_id", "owner_task_id", "id");


--
-- Name: pi_document_revisions_by_kind; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_document_revisions_by_kind" ON "agentrun_release_fixture"."pi_document_revisions" USING "btree" ("run_id", "document_id", "kind", "seq" DESC);


--
-- Name: pi_documents_by_address; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_documents_by_address" ON "agentrun_release_fixture"."pi_documents" USING "btree" ("run_id", "kind", "scope_kind", "owner_id", "family", "key_value", "created_at" DESC, "retired_at");


--
-- Name: pi_documents_by_scope; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_documents_by_scope" ON "agentrun_release_fixture"."pi_documents" USING "btree" ("run_id", "scope_kind", "owner_id", "id");


--
-- Name: pi_documents_by_scope_kind; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_documents_by_scope_kind" ON "agentrun_release_fixture"."pi_documents" USING "btree" ("run_id", "scope_kind", "owner_id", "kind", "id");


--
-- Name: pi_entries_by_commit; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_entries_by_commit" ON "agentrun_release_fixture"."pi_entries" USING "btree" ("run_id", "commit_seq");


--
-- Name: pi_entries_by_conversation; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_entries_by_conversation" ON "agentrun_release_fixture"."pi_entries" USING "btree" ("run_id", "conversation_id", "id" DESC);


--
-- Name: pi_entry_heads_by_conversation; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_entry_heads_by_conversation" ON "agentrun_release_fixture"."pi_entries" USING "btree" ("run_id", "conversation_id", "id" DESC) WHERE ("head" IS NOT NULL);


--
-- Name: pi_submissions_by_conversation; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_submissions_by_conversation" ON "agentrun_release_fixture"."pi_submissions" USING "btree" ("run_id", "conversation_id", "id");


--
-- Name: pi_submissions_by_request; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_submissions_by_request" ON "agentrun_release_fixture"."pi_submissions" USING "btree" ("run_id", "conversation_id", "request_id");


--
-- Name: pi_submissions_by_seq; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_submissions_by_seq" ON "agentrun_release_fixture"."pi_submissions" USING "btree" ("run_id", "seq");


--
-- Name: pi_submissions_by_status; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_submissions_by_status" ON "agentrun_release_fixture"."pi_submissions" USING "btree" ("run_id", "status", "id");


--
-- Name: pi_tasks_by_abort_requested; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_tasks_by_abort_requested" ON "agentrun_release_fixture"."pi_tasks" USING "btree" ("run_id", "abort_requested", "id");


--
-- Name: pi_tasks_by_background; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_tasks_by_background" ON "agentrun_release_fixture"."pi_tasks" USING "btree" ("run_id", "background", "id");


--
-- Name: pi_tasks_by_conversation; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_tasks_by_conversation" ON "agentrun_release_fixture"."pi_tasks" USING "btree" ("run_id", "conversation_id", "id");


--
-- Name: pi_tasks_by_kind; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_tasks_by_kind" ON "agentrun_release_fixture"."pi_tasks" USING "btree" ("run_id", "kind", "id");


--
-- Name: pi_tasks_by_seq; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_tasks_by_seq" ON "agentrun_release_fixture"."pi_tasks" USING "btree" ("run_id", "seq");


--
-- Name: pi_tasks_by_status; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "pi_tasks_by_status" ON "agentrun_release_fixture"."pi_tasks" USING "btree" ("run_id", "status", "id");


--
-- Name: revisions_by_agent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "revisions_by_agent" ON "agentrun_release_fixture"."revisions" USING "btree" ("agent_id", "created_at");


--
-- Name: revisions_external_version; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "revisions_external_version" ON "agentrun_release_fixture"."revisions" USING "btree" ("agent_id", "external_version") WHERE ("external_version" IS NOT NULL);


--
-- Name: runs_by_agent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_by_agent" ON "agentrun_release_fixture"."runs" USING "btree" ("agent_id", "started_at");


--
-- Name: runs_by_list_status; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_by_list_status" ON "agentrun_release_fixture"."runs" USING "btree" ("list_status", "started_at");


--
-- Name: runs_by_revision; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_by_revision" ON "agentrun_release_fixture"."runs" USING "btree" ("revision_id", "started_at");


--
-- Name: runs_by_workspace; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_by_workspace" ON "agentrun_release_fixture"."runs" USING "btree" ("workspace", "started_at");


--
-- Name: runs_claimable; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_claimable" ON "agentrun_release_fixture"."runs" USING "btree" ("state", "started_at");


--
-- Name: runs_import; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE UNIQUE INDEX "runs_import" ON "agentrun_release_fixture"."runs" USING "btree" (((("imported_from")::json ->> 'source'::"text")), ((("imported_from")::json ->> 'session'::"text"))) WHERE ("imported_from" IS NOT NULL);


--
-- Name: runs_listing_behind; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_listing_behind" ON "agentrun_release_fixture"."runs" USING "btree" ("started_at") WHERE ("listing_mark" < "list_mark");


--
-- Name: runs_listing_flagged; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_listing_flagged" ON "agentrun_release_fixture"."runs" USING "btree" ("agent_id") WHERE ("listing_flags" <> 0);


--
-- Name: runs_listing_live; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_listing_live" ON "agentrun_release_fixture"."runs" USING "btree" ("started_at") WHERE ("listing_live" = 1);


--
-- Name: runs_listing_until; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "runs_listing_until" ON "agentrun_release_fixture"."runs" USING "btree" ("listing_until") WHERE ("listing_until" IS NOT NULL);


--
-- Name: settings_native_commands; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "settings_native_commands" ON "agentrun_release_fixture"."settings" USING "btree" ("connector_id", "key") WHERE (("key" >= 'native.remote.command.'::"text") AND ("key" < 'native.remote.command/'::"text"));


--
-- Name: sign_in_tombstones_by_agent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "sign_in_tombstones_by_agent" ON "agentrun_release_fixture"."sign_in_tombstones" USING "btree" ("agent_id", "id");


--
-- Name: trigger_firings_recent; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "trigger_firings_recent" ON "agentrun_release_fixture"."trigger_firings" USING "btree" ("trigger_id", "at" DESC);


--
-- Name: trigger_firings_retry; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "trigger_firings_retry" ON "agentrun_release_fixture"."trigger_firings" USING "btree" ("status", "retry_at");


--
-- Name: triggers_due; Type: INDEX; Schema: agentrun_release_fixture; Owner: -
--

CREATE INDEX "triggers_due" ON "agentrun_release_fixture"."triggers" USING "btree" ("enabled", "next_at");


--
-- Name: commands commands_list_moved; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE CONSTRAINT TRIGGER "commands_list_moved" AFTER INSERT ON "agentrun_release_fixture"."commands" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "agentrun_release_fixture"."run_list_of_row"();


--
-- Name: commands commands_list_settled; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE CONSTRAINT TRIGGER "commands_list_settled" AFTER UPDATE OF "taken_at", "refused" ON "agentrun_release_fixture"."commands" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "agentrun_release_fixture"."run_list_of_row"();


--
-- Name: learning_proposals learning_list_moved; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE CONSTRAINT TRIGGER "learning_list_moved" AFTER INSERT OR UPDATE ON "agentrun_release_fixture"."learning_proposals" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "agentrun_release_fixture"."run_list_of_row"();


--
-- Name: run_launch run_launch_census_erased; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE TRIGGER "run_launch_census_erased" BEFORE UPDATE OF "sealed" ON "agentrun_release_fixture"."run_launch" FOR EACH ROW EXECUTE FUNCTION "agentrun_release_fixture"."run_launch_census_erased"();


--
-- Name: runs runs_changed; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE CONSTRAINT TRIGGER "runs_changed" AFTER UPDATE OF "state", "runner" ON "agentrun_release_fixture"."runs" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((("old"."state" IS DISTINCT FROM "new"."state") OR ("old"."runner" IS DISTINCT FROM "new"."runner")) AND (("new"."state" = ANY (ARRAY['ended'::"text", 'stopped'::"text", 'failed'::"text", 'parked'::"text"])) OR (("new"."state" = 'running'::"text") AND ("new"."runner" IS NULL))))) EXECUTE FUNCTION "agentrun_release_fixture"."run_changed"();


--
-- Name: runs runs_list_moved; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE TRIGGER "runs_list_moved" AFTER UPDATE OF "state", "epoch", "runner", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "imported_from", "sign_in_handed", "labels", "ended_at" ON "agentrun_release_fixture"."runs" FOR EACH ROW EXECUTE FUNCTION "agentrun_release_fixture"."run_list_moved"();


--
-- Name: runs runs_list_parent; Type: TRIGGER; Schema: agentrun_release_fixture; Owner: -
--

CREATE TRIGGER "runs_list_parent" AFTER UPDATE OF "list_mark" ON "agentrun_release_fixture"."runs" FOR EACH ROW WHEN (("pg_trigger_depth"() < 3)) EXECUTE FUNCTION "agentrun_release_fixture"."run_list_parent"();


--
-- Name: agent_attaches agent_attaches_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."agent_attaches"
    ADD CONSTRAINT "agent_attaches_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id") ON DELETE CASCADE;


--
-- Name: agent_panes agent_panes_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."agent_panes"
    ADD CONSTRAINT "agent_panes_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id") ON DELETE CASCADE;


--
-- Name: agent_panes agent_panes_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."agent_panes"
    ADD CONSTRAINT "agent_panes_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id") ON DELETE CASCADE;


--
-- Name: channel_posts channel_posts_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_posts"
    ADD CONSTRAINT "channel_posts_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: channel_told channel_told_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."channel_told"
    ADD CONSTRAINT "channel_told_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: commands commands_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."commands"
    ADD CONSTRAINT "commands_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: computer_viewers computer_viewers_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."computer_viewers"
    ADD CONSTRAINT "computer_viewers_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id") ON DELETE CASCADE;


--
-- Name: learning learning_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning"
    ADD CONSTRAINT "learning_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: learning_proposals learning_proposals_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_proposals"
    ADD CONSTRAINT "learning_proposals_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: learning_proposals learning_proposals_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."learning_proposals"
    ADD CONSTRAINT "learning_proposals_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: revisions revisions_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."revisions"
    ADD CONSTRAINT "revisions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: revisions revisions_parent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."revisions"
    ADD CONSTRAINT "revisions_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "agentrun_release_fixture"."revisions"("id");


--
-- Name: run_launch run_launch_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_launch"
    ADD CONSTRAINT "run_launch_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: run_live run_live_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_live"
    ADD CONSTRAINT "run_live_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: run_origins run_origins_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."run_origins"
    ADD CONSTRAINT "run_origins_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: runs runs_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."runs"
    ADD CONSTRAINT "runs_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: runs runs_revision_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."runs"
    ADD CONSTRAINT "runs_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "agentrun_release_fixture"."revisions"("id");


--
-- Name: sign_in_tombstones sign_in_tombstones_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."sign_in_tombstones"
    ADD CONSTRAINT "sign_in_tombstones_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: sign_ins sign_ins_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."sign_ins"
    ADD CONSTRAINT "sign_ins_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: trigger_conversations trigger_conversations_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_conversations"
    ADD CONSTRAINT "trigger_conversations_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id");


--
-- Name: trigger_conversations trigger_conversations_trigger_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_conversations"
    ADD CONSTRAINT "trigger_conversations_trigger_id_fkey" FOREIGN KEY ("trigger_id") REFERENCES "agentrun_release_fixture"."triggers"("id") ON DELETE CASCADE;


--
-- Name: trigger_firings trigger_firings_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_firings"
    ADD CONSTRAINT "trigger_firings_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agentrun_release_fixture"."runs"("id") ON DELETE SET NULL;


--
-- Name: trigger_firings trigger_firings_trigger_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_firings"
    ADD CONSTRAINT "trigger_firings_trigger_id_fkey" FOREIGN KEY ("trigger_id") REFERENCES "agentrun_release_fixture"."triggers"("id") ON DELETE CASCADE;


--
-- Name: trigger_scopes trigger_scopes_trigger_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."trigger_scopes"
    ADD CONSTRAINT "trigger_scopes_trigger_id_fkey" FOREIGN KEY ("trigger_id") REFERENCES "agentrun_release_fixture"."triggers"("id") ON DELETE CASCADE;


--
-- Name: triggers triggers_agent_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."triggers"
    ADD CONSTRAINT "triggers_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agentrun_release_fixture"."agents"("id");


--
-- Name: triggers triggers_last_run_id_fkey; Type: FK CONSTRAINT; Schema: agentrun_release_fixture; Owner: -
--

ALTER TABLE ONLY "agentrun_release_fixture"."triggers"
    ADD CONSTRAINT "triggers_last_run_id_fkey" FOREIGN KEY ("last_run_id") REFERENCES "agentrun_release_fixture"."runs"("id") ON DELETE SET NULL;


--
-- PostgreSQL database dump complete
--
