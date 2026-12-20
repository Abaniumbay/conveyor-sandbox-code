// Migration 17 wrote this exact note; it is kept here so that migration's SQL never changes.
const TODO_CLOSEOUT_NOTE = "Closed by Conveyor when the implementation stage passed its gate.";

export interface Migration {
  version: number;
  sql: string;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE config_snapshots (
        hash TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE repositories (
        id TEXT PRIMARY KEY,
        config_name TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        address TEXT NOT NULL,
        folder TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        health TEXT NOT NULL DEFAULT 'unknown',
        last_reconciled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE issues (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        source_number INTEGER NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_state TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        source_updated_at TEXT NOT NULL,
        queue_rank REAL,
        parent_id TEXT REFERENCES issues(id) ON DELETE SET NULL,
        projected_stage TEXT,
        projected_state TEXT,
        warning TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(repository_id, source_number)
      );

      CREATE INDEX issues_repository_idx ON issues(repository_id);
      CREATE INDEX issues_queue_rank_idx ON issues(queue_rank);

      CREATE TABLE issue_relationships (
        parent_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        child_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        sibling_order INTEGER,
        PRIMARY KEY(parent_id, child_id)
      );

      CREATE TABLE dependencies (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        blocker_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        PRIMARY KEY(issue_id, blocker_id)
      );

      CREATE TABLE enrollments (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE(issue_id, generation)
      );

      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        removed_at TEXT
      );

      CREATE TABLE pull_requests (
        id TEXT PRIMARY KEY,
        enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
        source_number INTEGER NOT NULL,
        url TEXT NOT NULL,
        state TEXT NOT NULL,
        merged_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE stage_states (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        status TEXT NOT NULL,
        feedback_cycle INTEGER NOT NULL DEFAULT 0,
        config_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE stage_attempts (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        outcome TEXT,
        status TEXT NOT NULL,
        result_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(issue_id, stage_id, attempt)
      );

      CREATE TABLE stage_transitions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        from_stage TEXT,
        to_stage TEXT,
        status TEXT NOT NULL,
        source_mutation_id TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE feedback_cycles (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        boundary_stage TEXT NOT NULL,
        cycle INTEGER NOT NULL,
        reason TEXT NOT NULL,
        required_fixes_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        issue_id TEXT REFERENCES issues(id) ON DELETE SET NULL,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        session_id TEXT,
        pid INTEGER,
        started_at TEXT NOT NULL,
        heartbeat_at TEXT,
        finished_at TEXT,
        exit_code INTEGER,
        result_json TEXT
      );

      CREATE TABLE run_leases (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        owner TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, sequence)
      );

      CREATE TABLE questions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        prompt TEXT NOT NULL,
        reason TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        answered_at TEXT
      );

      CREATE UNIQUE INDEX questions_one_open_per_issue
        ON questions(issue_id) WHERE status = 'open';

      CREATE TABLE answers (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL UNIQUE REFERENCES questions(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        answer_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE source_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        UNIQUE(source, delivery_id)
      );

      CREATE TABLE source_mutations (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        request_json TEXT NOT NULL,
        response_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        media_type TEXT,
        size_bytes INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE log_files (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stream TEXT NOT NULL,
        path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE usage_cost_entries (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        amount REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        source TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE source_cursors (
        repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        cursor_type TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(repository_id, cursor_type)
      );

      CREATE TABLE web_sessions (
        id_hash TEXT PRIMARY KEY,
        csrf_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE questions ADD COLUMN min_selections INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE questions ADD COLUMN max_selections INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE questions ADD COLUMN allow_free_text INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE issues ADD COLUMN source_state_reason TEXT;
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE conversation_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        stage_id TEXT,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_title TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX conversation_messages_issue_idx
        ON conversation_messages(issue_id, id);
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE stage_transitions ADD COLUMN kind TEXT NOT NULL DEFAULT 'observed';
      ALTER TABLE stage_transitions ADD COLUMN detail_json TEXT NOT NULL DEFAULT '{}';

      CREATE INDEX stage_transitions_issue_idx
        ON stage_transitions(issue_id, created_at, id);

      WITH ordered_runs AS (
        SELECT
          id AS run_id,
          issue_id,
          stage_id,
          started_at,
          LAG(stage_id) OVER (
            PARTITION BY issue_id ORDER BY started_at, id
          ) AS previous_stage,
          LAG(result_json) OVER (
            PARTITION BY issue_id ORDER BY started_at, id
          ) AS previous_result
        FROM runs
        WHERE issue_id IS NOT NULL
      )
      INSERT INTO stage_transitions(
        id, issue_id, from_stage, to_stage, status, source_mutation_id,
        created_at, completed_at, kind, detail_json
      )
      SELECT
        'backfill:' || run_id,
        issue_id,
        previous_stage,
        stage_id,
        'completed',
        NULL,
        started_at,
        started_at,
        CASE
          WHEN previous_stage IS NULL THEN 'onboarded'
          WHEN json_extract(previous_result, '$.status') = 'changes-requested' THEN 'correction'
          ELSE 'advance'
        END,
        json_object(
          'reason', COALESCE(
            json_extract(previous_result, '$.reason'),
            json_extract(previous_result, '$.summary'),
            CASE WHEN previous_stage IS NULL THEN 'First recorded Conveyor run.' ELSE NULL END
          ),
          'requiredFixes', json('[]'),
          'resultStatus', json_extract(previous_result, '$.status')
        )
      FROM ordered_runs
      WHERE previous_stage IS NULL OR previous_stage <> stage_id;
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE item_contexts (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        schema_version INTEGER NOT NULL,
        config_hash TEXT NOT NULL,
        version INTEGER NOT NULL,
        stage_epoch INTEGER NOT NULL DEFAULT 0,
        context_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE context_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        stage TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        task_instance_id TEXT NOT NULL,
        context_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX context_history_issue_idx ON context_history(issue_id, version);

      CREATE TABLE task_executions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        list TEXT NOT NULL,
        task_instance_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        recovery_state TEXT NOT NULL,
        started_at TEXT NOT NULL,
        pending_since TEXT,
        wake_at TEXT,
        deadline_at TEXT,
        result_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX task_executions_issue_idx ON task_executions(issue_id, started_at);

      CREATE TABLE stage_cursors (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        returns INTEGER NOT NULL,
        list TEXT NOT NULL,
        task_instance_id TEXT,
        state TEXT NOT NULL,
        feedback_json TEXT,
        pending_since TEXT,
        wake_at TEXT,
        deadline_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX stage_cursors_wake_idx ON stage_cursors(wake_at);
    `,
  },
  {
    version: 7,
    sql: `
      -- Durable CI gate facts per (item, head): first sight, announcement, reruns, started checks.
      CREATE TABLE ci_marks (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, head_sha, kind, name)
      );
    `,
  },
  {
    version: 8,
    sql: `
      -- Durable advisory CI watches: outlive the stage that started them and never route the item.
      CREATE TABLE advisory_ci_watches (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        stage TEXT NOT NULL,
        change_id TEXT NOT NULL,
        change_url TEXT NOT NULL,
        state TEXT NOT NULL,
        started_at TEXT NOT NULL,
        settle_ms INTEGER NOT NULL,
        wake_at TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        announced_at TEXT,
        final_message_at TEXT,
        UNIQUE (repository_id, item_id, head_sha)
      );
      CREATE INDEX advisory_ci_watches_wake_idx ON advisory_ci_watches(state, wake_at);
    `,
  },
  {
    version: 9,
    sql: `
      -- Reviewer approvals of acceptance criteria, bound to the change head they were given for.
      CREATE TABLE criterion_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        criterion_id TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        PRIMARY KEY (issue_id, criterion_id)
      );
    `,
  },
  {
    version: 10,
    sql: `
      -- Review findings (agent-created and imported from the provider's native review) and their append-only audit.
      CREATE TABLE findings (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        run_id TEXT,
        provider_key TEXT,
        author TEXT NOT NULL,
        source TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        state TEXT NOT NULL,
        path TEXT,
        line INTEGER,
        url TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        projection_json TEXT,
        dismissal_json TEXT,
        withdrawal_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (issue_id, provider_key)
      );
      CREATE INDEX findings_run_idx ON findings(run_id);
      CREATE TABLE finding_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        at TEXT NOT NULL,
        detail_json TEXT
      );
      CREATE INDEX finding_events_finding_idx ON finding_events(finding_id, id);
    `,
  },
  {
    version: 11,
    sql: `
      -- The implementer's todo list for an item: one ordered list per item, kept across runs and returns.
      CREATE TABLE item_todos (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        items_json TEXT NOT NULL,
        run_id TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE dashboard_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('superuser', 'user')),
        avatar TEXT NOT NULL DEFAULT '🐼',
        session_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE push_preferences (
        account_id TEXT PRIMARY KEY REFERENCES dashboard_accounts(id) ON DELETE CASCADE,
        questions INTEGER NOT NULL DEFAULT 0 CHECK (questions IN (0, 1)),
        stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
        done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE push_subscriptions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES dashboard_accounts(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(account_id, endpoint)
      );
      CREATE INDEX push_subscriptions_account_idx ON push_subscriptions(account_id);
      CREATE TABLE push_events (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('questions', 'stopped', 'done')),
        target TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE push_event_subscriptions (
        event_id TEXT NOT NULL REFERENCES push_events(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, subscription_id)
      );
      CREATE TABLE push_deliveries (
        event_id TEXT NOT NULL REFERENCES push_events(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        PRIMARY KEY(event_id, subscription_id)
      );
    `,
  },
  {
    version: 14,
    sql: `
      CREATE TABLE harness_quota_events (
        event_id INTEGER PRIMARY KEY REFERENCES run_events(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX harness_quota_events_agent_idx
        ON harness_quota_events(agent_id, event_id DESC);
      INSERT INTO harness_quota_events(event_id, agent_id, payload_json, created_at)
      SELECT h.id,
        (SELECT json_extract(e.payload_json, '$.agentId')
         FROM run_events e WHERE e.run_id = h.run_id AND e.type = 'execution'
         ORDER BY e.id LIMIT 1),
        h.payload_json, h.created_at
      FROM run_events h
      WHERE h.type = 'harness'
        AND json_extract(h.payload_json, '$.type') = 'rate_limit_event'
        AND EXISTS (
          SELECT 1 FROM run_events e
          WHERE e.run_id = h.run_id AND e.type = 'execution'
            AND json_type(e.payload_json, '$.agentId') = 'text'
        );
    `,
  },
  {
    version: 15,
    sql: `
      -- Latest status indicator per (item, indicator id); see src/app/indicators.ts.
      CREATE TABLE item_indicators (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        indicator_id TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        label TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT NOT NULL,
        progress TEXT NOT NULL,
        url TEXT,
        observed_at TEXT NOT NULL,
        body_json TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, indicator_id)
      );
    `,
  },
  {
    version: 16,
    sql: `
      -- GitHub issue type and organization issue-field values; see IssueMetadata in store.ts.
      ALTER TABLE issues ADD COLUMN metadata_json TEXT;
    `,
  },
  {
    version: 17,
    sql: `
      -- Close the todo lists of items already past their implementing stage, or done, like the gate does.
      UPDATE item_todos
      SET items_json = (
        SELECT json_group_array(json(CASE
          WHEN json_extract(value, '$.status') IN ('pending', 'in_progress')
            THEN json_set(value, '$.status', 'skipped', '$.note', '${TODO_CLOSEOUT_NOTE}')
          ELSE value
        END))
        FROM json_each(item_todos.items_json)
      )
      WHERE issue_id IN (
        SELECT id FROM issues
        WHERE projected_state IN ('done', 'completed') OR COALESCE(projected_stage, 'implementation') NOT IN ('refinement', 'implementation')
      ) AND EXISTS (
        SELECT 1 FROM json_each(item_todos.items_json) WHERE json_extract(value, '$.status') IN ('pending', 'in_progress')
      );
    `,
  },
  {
    version: 18,
    sql: `
      -- What a dashboard asks per item (its runs and their cost) and per open tab (the newest run
      -- event) scanned whole tables, which grew to seconds per page on a busy installation.
      CREATE INDEX runs_issue_idx ON runs(issue_id, started_at);
      CREATE INDEX usage_cost_entries_run_idx ON usage_cost_entries(run_id);
      CREATE INDEX run_events_created_idx ON run_events(created_at);
    `,
  },
  {
    version: 19,
    sql: `
      -- A manual exit-gate choice belongs to one item and one native stage/gate pair.
      CREATE TABLE item_manual_gate_requirements (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id)
      );
      -- Receipts are intentionally keyed by the stage epoch, so an earlier visit cannot
      -- approve a return, restart, or later attempt of the same stage.
      CREATE TABLE manual_gate_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id, stage_epoch)
      );
      CREATE INDEX manual_gate_approvals_issue_idx
        ON manual_gate_approvals(issue_id, stage_id, stage_epoch);
    `,
  },
  {
    version: 20,
    sql: `
      -- A retry remains in the same stage epoch, but needs its own human approval.
      ALTER TABLE manual_gate_approvals RENAME TO manual_gate_approvals_before_attempt;
      CREATE TABLE manual_gate_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id, stage_epoch, attempt)
      );
      -- Existing receipts can only have been recorded for the initial attempt.
      INSERT INTO manual_gate_approvals(
        issue_id, stage_id, gate_id, stage_epoch, attempt, account_id, account_name, approved_at
      ) SELECT issue_id, stage_id, gate_id, stage_epoch, 1, account_id, account_name, approved_at
        FROM manual_gate_approvals_before_attempt;
      DROP TABLE manual_gate_approvals_before_attempt;
      CREATE INDEX manual_gate_approvals_issue_idx
        ON manual_gate_approvals(issue_id, stage_id, stage_epoch, attempt);
    `,
  },
  {
    version: 21,
    sql: `
      -- An accepted answer is also durable item context. The question link makes retries
      -- idempotent even when an earlier source-label sync failed after saving the answer.
      ALTER TABLE conversation_messages ADD COLUMN question_id TEXT REFERENCES questions(id) ON DELETE SET NULL;
      CREATE UNIQUE INDEX conversation_messages_question_idx
        ON conversation_messages(question_id) WHERE question_id IS NOT NULL;
    `,
  },
  {
    version: 22,
    sql: `
      -- A stale executor may release only the stage state it originally claimed.
      ALTER TABLE stage_states ADD COLUMN execution_epoch INTEGER;
    `,
  },
  {
    version: 23,
    sql: `
      -- Recent activity is ordered across all items by transition creation time, rather than by one issue.
      CREATE INDEX stage_transitions_created_at_idx
        ON stage_transitions(created_at DESC, id DESC);
    `,
  },
  {
    version: 24,
    sql: `
      -- Recent activity has independently timestamped Done sources as well as transitions.
      CREATE INDEX push_events_done_created_at_idx
        ON push_events(category, created_at DESC, id DESC);
      CREATE INDEX push_events_done_target_idx
        ON push_events(category, target);
      CREATE INDEX pull_requests_merged_at_idx
        ON pull_requests(merged_at DESC, id DESC) WHERE merged_at IS NOT NULL;
      CREATE INDEX pull_requests_enrollment_merged_at_idx
        ON pull_requests(enrollment_id, merged_at DESC, id DESC) WHERE merged_at IS NOT NULL;
      CREATE INDEX enrollments_issue_id_idx
        ON enrollments(issue_id, id);
    `,
  },
  {
    version: 25,
    sql: `
      CREATE TABLE criterion_test_evidence (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        criterion_id TEXT NOT NULL,
        manual INTEGER NOT NULL CHECK (manual IN (0, 1)),
        recorded_head_sha TEXT NOT NULL,
        source_link_head_sha TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, criterion_id)
      );
      CREATE TABLE criterion_test_evidence_tests (
        issue_id TEXT NOT NULL,
        criterion_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        name TEXT NOT NULL,
        file TEXT NOT NULL,
        line INTEGER,
        description TEXT,
        PRIMARY KEY (issue_id, criterion_id, ordinal),
        FOREIGN KEY (issue_id, criterion_id)
          REFERENCES criterion_test_evidence(issue_id, criterion_id) ON DELETE CASCADE
      );
      CREATE INDEX criterion_test_evidence_tests_issue_idx
        ON criterion_test_evidence_tests(issue_id, criterion_id);
    `,
  },
  {
    version: 26,
    sql: `
      -- Keep body-free provenance for native review artifacts excluded by repository trust.
      CREATE TABLE skipped_review_artifacts (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        provider_key TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        skipped_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (issue_id, provider_key)
      );
      CREATE INDEX skipped_review_artifacts_issue_idx
        ON skipped_review_artifacts(issue_id, active);
    `,
  },
  {
    version: 27,
    sql: `
      -- Existing projections are the only recoverable accepted snapshot for
      -- already-paused items, which do not have a current enrollment event.
      ALTER TABLE issues ADD COLUMN accepted_text_at TEXT;
      UPDATE issues SET accepted_text_at = source_updated_at;
    `,
  },
  {
    version: 28,
    sql: `
      -- This is observational status only; it never decides whether source input is trusted.
      CREATE TABLE repository_trust_statuses (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'unknown')),
        checked_at TEXT NOT NULL,
        warning TEXT
      );
    `,
  },
  {
    version: 29,
    sql: `
      -- Terminal-home cleanup can fail permanently when an artifact directory is externally altered.
      -- Keep a per-run receipt so automatic cleanup warns once without hiding new failures.
      CREATE TABLE terminal_home_reclamation_failures (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        reported_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 30,
    sql: `
      -- The relationship graph follows a prerequisite to its current and historical dependents.
      CREATE INDEX dependencies_blocker_idx ON dependencies(blocker_id, issue_id);
    `,
  },
  {
    version: 31,
    sql: `
      -- The append-only event log: one row per state change, written in the change's transaction.
      -- issue_id has no foreign key so an item's trail outlives it until retention prunes it.
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        repository_id TEXT,
        issue_id TEXT,
        actor_kind TEXT NOT NULL,
        actor_id TEXT,
        correlation_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX events_issue_seq ON events(issue_id, seq);
      CREATE INDEX events_type_seq ON events(type, seq);
      CREATE INDEX events_occurred_at ON events(occurred_at);
      CREATE INDEX events_correlation ON events(correlation_id) WHERE correlation_id IS NOT NULL;
      -- Durable consumers (event sinks) resume from their own cursor after a restart.
      CREATE TABLE event_consumers (
        name TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 32,
    sql: `
      -- What a parked task waits for (a commit's CI, a pull request, an issue). An event for a
      -- topic wakes the item; its cursor's wake_at is the fallback when the event never comes.
      -- Rows belong to one execution of one stage epoch and go when the wait ends.
      CREATE TABLE wait_subscriptions (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        execution_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        topic TEXT NOT NULL,
        fallback_kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX wait_subscriptions_topic ON wait_subscriptions(topic);
      CREATE INDEX wait_subscriptions_issue ON wait_subscriptions(issue_id);
      CREATE INDEX wait_subscriptions_execution ON wait_subscriptions(execution_id);
    `,
  },
  {
    version: 33,
    sql: `
      -- A board approval belongs to a stage, rather than to any one of its checks.
      CREATE TABLE item_board_approval_requirements (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id)
      );
      CREATE TABLE board_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, stage_epoch, attempt)
      );
      CREATE INDEX board_approvals_issue_idx
        ON board_approvals(issue_id, stage_id, stage_epoch, attempt);
      -- Old choices were per task. One requirement per stage preserves their intent,
      -- while deliberately leaving their receipts in the configured-gate table.
      INSERT INTO item_board_approval_requirements(issue_id, stage_id, changed_at)
      SELECT issue_id, stage_id, MAX(changed_at)
      FROM item_manual_gate_requirements
      GROUP BY issue_id, stage_id;
    `,
  },
  {
    version: 34,
    sql: `
      -- A repository pause is operational state, intentionally independent of its configuration.
      CREATE TABLE repository_pauses (
        repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
        actor TEXT NOT NULL,
        paused_at TEXT NOT NULL,
        reason TEXT
      );
    `,
  },
  {
    version: 35,
    sql: `
      -- Conveyor's copy of what it read from GitHub, kept current by webhook deliveries and its own
      -- writes. A restart reuses it instead of reading GitHub again.
      -- version is the item's format as the application writes it: a row of another version is read again.
      CREATE TABLE github_mirror (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 36,
    sql: `
      -- Recovery is based on workflow movement, not an unrelated source edit or comment.
      ALTER TABLE issues ADD COLUMN projection_changed_at TEXT;
      UPDATE issues SET projection_changed_at = updated_at WHERE projection_changed_at IS NULL;
      CREATE INDEX issues_recovery_candidates_idx
        ON issues(repository_id, projected_state, projection_changed_at);
    `,
  },
  {
    version: 37,
    sql: `
      -- A todo list belongs to the stage of the run that wrote it, not to a stage named in code.
      ALTER TABLE item_todos ADD COLUMN stage_id TEXT;
      UPDATE item_todos SET stage_id = (SELECT runs.stage_id FROM runs WHERE runs.id = item_todos.run_id);
    `,
  },
  {
    version: 38,
    sql: `
      -- Todo access is the agents' tool grants; a list has no owning stage after all.
      ALTER TABLE item_todos DROP COLUMN stage_id;
    `,
  },
  {
    version: 39,
    sql: `
      -- Completed required-CI observations make repeat-failure routing durable across restarts.
      CREATE TABLE ci_failure_windows (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        retry_window INTEGER NOT NULL
      );
      CREATE TABLE ci_gate_observations (
        id INTEGER PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        retry_window INTEGER NOT NULL,
        task_key TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('passed', 'failed')),
        fingerprint TEXT,
        check_names_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        change_url TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(issue_id, stage, retry_window, task_key)
      );
      CREATE INDEX ci_gate_observations_streak_idx
        ON ci_gate_observations(issue_id, retry_window, id DESC);
    `,
  },
  {
    version: 40,
    sql: `
      -- Test evidence can be claimed while the implementation branch has no pull request yet.
      -- The review gate fills the source-link revision only after it verifies the claim.
      CREATE TABLE criterion_test_evidence_new (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        criterion_id TEXT NOT NULL,
        manual INTEGER NOT NULL CHECK (manual IN (0, 1)),
        recorded_head_sha TEXT,
        source_link_head_sha TEXT,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, criterion_id)
      );
      CREATE TABLE criterion_test_evidence_tests_new (
        issue_id TEXT NOT NULL,
        criterion_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        name TEXT NOT NULL,
        file TEXT NOT NULL,
        line INTEGER,
        description TEXT,
        PRIMARY KEY (issue_id, criterion_id, ordinal),
        FOREIGN KEY (issue_id, criterion_id)
          REFERENCES criterion_test_evidence_new(issue_id, criterion_id) ON DELETE CASCADE
      );
      INSERT INTO criterion_test_evidence_new
        SELECT issue_id, criterion_id, manual, recorded_head_sha, source_link_head_sha, recorded_at
        FROM criterion_test_evidence;
      INSERT INTO criterion_test_evidence_tests_new
        SELECT issue_id, criterion_id, ordinal, name, file, line, description
        FROM criterion_test_evidence_tests;
      DROP TABLE criterion_test_evidence_tests;
      DROP TABLE criterion_test_evidence;
      ALTER TABLE criterion_test_evidence_new RENAME TO criterion_test_evidence;
      ALTER TABLE criterion_test_evidence_tests_new RENAME TO criterion_test_evidence_tests;
      CREATE INDEX criterion_test_evidence_tests_issue_idx
        ON criterion_test_evidence_tests(issue_id, criterion_id);
    `,
  },
  {
    version: 41,
    sql: `
      -- Classify every durable finding and retain its links to the reviewed acceptance criteria.
      ALTER TABLE findings ADD COLUMN type TEXT NOT NULL DEFAULT 'general' CHECK(type IN (
        'criterion-not-met', 'test-missing-case', 'test-not-real', 'test-not-discriminating',
        'test-not-run', 'bug', 'concurrency', 'security', 'error-handling', 'performance',
        'design', 'docs', 'style', 'general'
      ));
      ALTER TABLE findings ADD COLUMN criterion_ids_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 42,
    sql: `
      -- Conveyor's own pause can remove an item's last control label; this marker keeps that item
      -- paused instead of letting reconciliation read the empty label set as offboarding.
      ALTER TABLE issues ADD COLUMN paused_by_conveyor INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 43,
    sql: `
      -- Webhook delivery retention deletes by age.
      CREATE INDEX source_events_received_at_idx ON source_events(received_at);
    `,
  },
  {
    version: 44,
    sql: `
      -- The review threads read from the code host at the head they were imported for, with the
      -- comment count last acknowledged on a resolved thread (a later counted comment reopens it).
      CREATE TABLE review_thread_imports (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        head_sha TEXT NOT NULL,
        imported_at TEXT NOT NULL
      );
      CREATE TABLE review_thread_evidence (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        provider_key TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        counted INTEGER NOT NULL,
        resolved INTEGER NOT NULL,
        comment_count INTEGER NOT NULL,
        acknowledged_count INTEGER NOT NULL,
        new_comment INTEGER NOT NULL,
        PRIMARY KEY (issue_id, provider_key)
      );
    `,
  },
  {
    version: 45,
    sql: `
      -- Operator MCP bearer tokens; only the SHA-256 hash of a token is stored.
      CREATE TABLE operator_mcp_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `,
  },
  {
    version: 46,
    sql: `
      -- Pause is the conveyor:paused label now. Items paused the old way (enrollment label removed)
      -- are listed here so the service relabels them once, then the marker column goes.
      CREATE TABLE pending_pause_relabels (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE
      );
      INSERT INTO pending_pause_relabels(issue_id)
        SELECT id FROM issues
        WHERE source_state = 'open' AND (paused_by_conveyor = 1 OR projected_state = 'paused');
      ALTER TABLE issues DROP COLUMN paused_by_conveyor;
    `,
  },
  {
    version: 47,
    sql: `
      -- An item whose Conveyor labels went away is purged: stopped at once, its workspace removed,
      -- then its rows deleted. This row is the durable record of a purge in progress, so a restart
      -- finishes it. The states "missing" and "offboarded" are gone: rows found in them are queued
      -- here, and the service removes their workspaces before the rows are deleted.
      CREATE TABLE pending_purges (
        issue_id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      -- The highest enrollment generation a purged issue reached. Enrollment generations name the
      -- workspace and branch, so a re-onboarded issue continues after it and never adopts a branch the
      -- purge left on the remote.
      CREATE TABLE purged_generations (
        issue_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL
      );
      INSERT INTO pending_purges(issue_id, repository_id, created_at)
        SELECT id, repository_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM issues
        WHERE projected_state IN ('missing', 'offboarded');
      UPDATE issues SET projected_state = 'unlisted'
        WHERE projected_state IN ('missing', 'offboarded');
    `,
  },
  {
    version: 48,
    sql: `
      -- Tables no code has read or written for several releases: early run bookkeeping that the
      -- journal replaced, a session table the cookie sessions replaced, and the per-gate manual
      -- requirements that version 33 copied into item_board_approval_requirements.
      DROP TABLE IF EXISTS stage_attempts;
      DROP TABLE IF EXISTS feedback_cycles;
      DROP TABLE IF EXISTS run_leases;
      DROP TABLE IF EXISTS artifacts;
      DROP TABLE IF EXISTS log_files;
      DROP TABLE IF EXISTS source_cursors;
      DROP TABLE IF EXISTS web_sessions;
      DROP TABLE IF EXISTS item_manual_gate_requirements;
    `,
  },
  {
    version: 49,
    sql: `
      -- Every event says what kind it is (a fact Conveyor recorded, an observation a plugin reported,
      -- or a trace of the service's own activity), who produced it (the core or a plugin), and which
      -- event it was a reaction to, so a chain of events can be followed back to its cause.
      ALTER TABLE events ADD COLUMN class TEXT NOT NULL DEFAULT 'fact';
      ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'core';
      ALTER TABLE events ADD COLUMN causation_seq INTEGER;
      CREATE INDEX events_causation ON events(causation_seq) WHERE causation_seq IS NOT NULL;
      CREATE INDEX events_class_occurred_at ON events(class, occurred_at);
    `,
  },
  {
    version: 50,
    sql: `
      -- The Operator's short advice about an item's current stop. One row per item: the summary of the
      -- stop named by stop_id (a completed "stopped" stage transition). It is read only while that
      -- stop is still the item's latest completed transition, so a resumed or re-stopped item shows none.
      CREATE TABLE item_stop_summaries (
        issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
        stop_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 51,
    sql: `
      -- A linked test may name the planned test case (from the item's test plan) it implements.
      ALTER TABLE criterion_test_evidence_tests ADD COLUMN case_id TEXT;
    `,
  },
  {
    version: 52,
    sql: `
      -- A receipt for a gate that waits on one change head (protected paths) names that head, so a
      -- receipt for one head never satisfies another. Earlier receipts stay in manual_gate_approvals.
      CREATE TABLE manual_gate_head_approvals (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        stage_epoch INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (issue_id, stage_id, gate_id, stage_epoch, attempt, head_sha)
      );
    `,
  },
  {
    version: 53,
    sql: `
      -- Workers: other machines that may run jobs for this installation. Only a worker's public key is kept.
      CREATE TABLE workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL UNIQUE,
        joined_at TEXT NOT NULL,
        revoked_at TEXT,
        presence TEXT NOT NULL CHECK (presence IN ('connected', 'draining', 'lost')),
        presence_at TEXT NOT NULL,
        facts_json TEXT
      );
      CREATE UNIQUE INDEX workers_active_name ON workers(name) WHERE revoked_at IS NULL;

      -- Single-use enrollment tokens, by hash.
      CREATE TABLE worker_enrollments (
        token_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );

      -- Which worker runs which job. The index is what keeps a job from being active on two workers.
      CREATE TABLE worker_leases (
        id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL REFERENCES workers(id),
        job_id TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        ended_at TEXT,
        outcome TEXT CHECK (outcome IN ('released', 'lost'))
      );
      CREATE UNIQUE INDEX worker_leases_active_job ON worker_leases(job_id) WHERE ended_at IS NULL;
      CREATE INDEX worker_leases_active_worker ON worker_leases(worker_id) WHERE ended_at IS NULL;
    `,
  },
  {
    version: 54,
    sql: `
      -- What a worker's job was, so that people see where a step runs and a worker that has a repository's code is preferred.
      ALTER TABLE worker_leases ADD COLUMN repository_id TEXT;
      ALTER TABLE worker_leases ADD COLUMN item_id TEXT;
      ALTER TABLE worker_leases ADD COLUMN stage_id TEXT;
      ALTER TABLE worker_leases ADD COLUMN step_id TEXT;
      CREATE INDEX worker_leases_repository ON worker_leases(repository_id, worker_id);
      CREATE INDEX worker_leases_item ON worker_leases(item_id, granted_at);
    `,
  },
  {
    version: 55,
    sql: `
      -- Since when an operator lets a worker take no new jobs; it outlives restarts of both sides.
      ALTER TABLE workers ADD COLUMN drained_at TEXT;
    `,
  },
  {
    version: 56,
    sql: `
      -- A worker's step history is read newest first; without this it scans every lease ever granted.
      CREATE INDEX worker_leases_history ON worker_leases(worker_id, granted_at);
    `,
  },
];
