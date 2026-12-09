export const WORKFLOW_DELIVERY_SNAPSHOT_DDL = `
    CREATE TABLE IF NOT EXISTS workbench_workflow_delivery_snapshots (
      id TEXT PRIMARY KEY,
      source_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
      binding_json TEXT NOT NULL,
      files_json TEXT NOT NULL
    );`;

export const CEO_WORKBENCH_SCHEMA_DDL = `  CREATE TABLE IF NOT EXISTS workbench_ceo_goal_automation (
    target_id TEXT PRIMARY KEY REFERENCES workbench_ceo_goal_plans(target_id) ON DELETE CASCADE,
    plan_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    staff_handoff_id TEXT UNIQUE REFERENCES workbench_handoffs(id),
    pause_reason TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_ceo_project_workspaces (
    card_id TEXT PRIMARY KEY,
    project_name TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    source_handoff_id TEXT NOT NULL,
    source_grant_id TEXT NOT NULL,
    selection_json TEXT NOT NULL,
    selection_digest TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  ${WORKFLOW_DELIVERY_SNAPSHOT_DDL}
`;

export const WORKBENCH_BASE_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS workbench_cards (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    project_name TEXT,
    group_name TEXT,
    responsible_agent_id TEXT,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    archived_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_profiles (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    config_json TEXT NOT NULL,
    instructions_relative_path TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_profile_versions (
    version_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    config_json TEXT NOT NULL,
    instructions_relative_path TEXT NOT NULL,
    instructions_sha256 TEXT NOT NULL CHECK (length(instructions_sha256) = 64),
    owner_source TEXT NOT NULL CHECK (owner_source = 'owner-create-update'),
    created_at TEXT NOT NULL,
    UNIQUE (agent_id, version_number)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS workbench_agent_profile_versions_no_update
    BEFORE UPDATE ON workbench_agent_profile_versions BEGIN SELECT RAISE(ABORT, 'agent-profile-version-immutable'); END;
  CREATE TRIGGER IF NOT EXISTS workbench_agent_profile_versions_no_delete
    BEFORE DELETE ON workbench_agent_profile_versions BEGIN SELECT RAISE(ABORT, 'agent-profile-version-immutable'); END;
  CREATE TABLE IF NOT EXISTS workbench_agent_model_selections (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_metrics (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    value REAL,
    unit TEXT NOT NULL,
    period TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('manual', 'agent')),
    source_label TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_metrics_card ON workbench_metrics(card_id, updated_at);
  CREATE TABLE IF NOT EXISTS workbench_metric_history (
    history_id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
    metric_id TEXT NOT NULL, name TEXT NOT NULL, value REAL, unit TEXT NOT NULL, period TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('manual', 'agent')), source_label TEXT NOT NULL,
    updated_at TEXT NOT NULL, captured_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_metric_history_metric ON workbench_metric_history(card_id, metric_id, history_id DESC);
  CREATE TABLE IF NOT EXISTS workbench_card_links (
    card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
    related_card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (card_id, related_card_id),
    CHECK (card_id < related_card_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_card_links_related ON workbench_card_links(related_card_id, card_id);
  CREATE TABLE IF NOT EXISTS workbench_project_progress (
    project_name TEXT PRIMARY KEY,
    check_date TEXT,
    last_progress_date TEXT,
    last_progress_note TEXT NOT NULL DEFAULT '',
    business_status TEXT NOT NULL DEFAULT 'normal' CHECK (business_status IN ('normal', 'paused', 'blocked', 'waiting_input')),
    status_reason TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_topic_candidates (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status = 'pending_evaluation'),
    sources_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (topic_key, title_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_topic_candidates_updated ON workbench_topic_candidates(updated_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_public_topic_search_approvals (
    approval_id TEXT PRIMARY KEY CHECK (length(trim(approval_id)) BETWEEN 1 AND 120),
    topic TEXT NOT NULL CHECK (length(trim(topic)) BETWEEN 1 AND 120),
    expires_at INTEGER NOT NULL,
    consumed_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_model_trial_preparations (
    id TEXT PRIMARY KEY,
    input_signature TEXT NOT NULL UNIQUE,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
    amount_ceiling TEXT NOT NULL,
    billing_basis TEXT NOT NULL,
    billing_basis_status TEXT NOT NULL CHECK (billing_basis_status = 'unverified'),
    prompt_id TEXT NOT NULL,
    prompt_text TEXT NOT NULL,
    request_config_json TEXT,
    request_payload_json TEXT,
    request_digest TEXT,
    controls_materialized INTEGER NOT NULL DEFAULT 0 CHECK (controls_materialized IN (0,1)),
    route_assurance TEXT,
    request_count INTEGER NOT NULL CHECK (request_count = 1),
    status TEXT NOT NULL CHECK (status = 'preflight_blocked'),
    blockers_json TEXT NOT NULL,
    request_sent INTEGER NOT NULL CHECK (request_sent = 0),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_model_trial_created ON workbench_model_trial_preparations(created_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_model_trial_condition_confirmations (
    id TEXT PRIMARY KEY,
    preparation_id TEXT NOT NULL REFERENCES workbench_model_trial_preparations(id),
    input_signature TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    request_digest TEXT NOT NULL CHECK (length(request_digest)=64),
    contract_content_digest TEXT NOT NULL CHECK (length(contract_content_digest) = 64),
    confirmed_at TEXT NOT NULL,
    revoked_at TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_model_trial_condition_active
    ON workbench_model_trial_condition_confirmations(preparation_id) WHERE revoked_at IS NULL;
  CREATE TABLE IF NOT EXISTS workbench_model_trial_attempts (
    id TEXT PRIMARY KEY,
    preparation_id TEXT NOT NULL UNIQUE REFERENCES workbench_model_trial_preparations(id),
    approval_id TEXT NOT NULL UNIQUE,
    quote_id TEXT NOT NULL,
    input_signature TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_ceiling TEXT NOT NULL,
    quoted_total TEXT NOT NULL,
    condition_confirmation_id TEXT,
    contract_content_digest TEXT,
    request_digest TEXT,
    config_digest TEXT,
    route_assurance TEXT,
    cost_proof_id TEXT,
    cost_proof_version TEXT,
    cost_proof_digest TEXT,
    cost_policy_valid_until INTEGER,
    runtime_generation INTEGER,
    retry_policy_digest TEXT,
    supplier_name TEXT,
    destination_id TEXT,
    retention_policy_digest TEXT,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'transport_accepted', 'outcome_unknown')),
    sender_pid INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_model_trial_reconciliation_audit (
    attempt_id TEXT PRIMARY KEY REFERENCES workbench_model_trial_attempts(id),
    evidence_id TEXT NOT NULL UNIQUE CHECK (length(trim(evidence_id)) BETWEEN 1 AND 200),
    reconciled_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_model_trial_terminal_receipts (
    receipt_id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL UNIQUE REFERENCES workbench_model_trial_attempts(id),
    preparation_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    input_digest TEXT NOT NULL CHECK (length(input_digest)=64),
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_ceiling TEXT NOT NULL,
    quoted_total TEXT NOT NULL,
    condition_confirmation_id TEXT NOT NULL,
    contract_content_digest TEXT NOT NULL CHECK (length(contract_content_digest)=64),
    request_digest TEXT NOT NULL CHECK (length(request_digest)=64),
    config_digest TEXT NOT NULL CHECK (length(config_digest)=64),
    route_assurance TEXT NOT NULL CHECK (route_assurance='fixed-synthetic-text-no-tools-v1'),
    cost_proof_id TEXT NOT NULL,
    cost_proof_version TEXT NOT NULL,
    cost_proof_digest TEXT NOT NULL CHECK (length(cost_proof_digest)=64),
    cost_policy_valid_until INTEGER NOT NULL,
    runtime_generation INTEGER NOT NULL,
    retry_policy_digest TEXT NOT NULL CHECK (length(retry_policy_digest)=64),
    supplier_name TEXT NOT NULL,
    destination_id TEXT NOT NULL,
    retention_policy_digest TEXT NOT NULL CHECK (length(retention_policy_digest)=64),
    terminal_kind TEXT NOT NULL CHECK (terminal_kind IN ('stop','max-tokens')),
    evidence_id TEXT NOT NULL UNIQUE,
    binding_digest TEXT NOT NULL CHECK (length(binding_digest)=64),
    recorded_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_long_term_model_contract_draft (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    supplier_name TEXT NOT NULL CHECK (length(trim(supplier_name)) BETWEEN 1 AND 120),
    provider_id TEXT NOT NULL CHECK (length(trim(provider_id)) BETWEEN 1 AND 120),
    charge_policy TEXT NOT NULL CHECK (length(trim(charge_policy)) BETWEEN 1 AND 600),
    retention_policy TEXT NOT NULL CHECK (length(trim(retention_policy)) BETWEEN 1 AND 600),
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_handoffs (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    request_signature TEXT NOT NULL,
    goal TEXT NOT NULL,
    card_id TEXT REFERENCES workbench_cards(id),
    agent_id TEXT NOT NULL REFERENCES agents(id),
    snapshot_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status = 'pending_execution_adapter'),
    execution_status TEXT NOT NULL DEFAULT 'pending' CHECK (execution_status IN ('pending', 'starting', 'running', 'completed', 'failed', 'interrupted')),
    execution_session_id TEXT,
    execution_request_id TEXT,
    execution_source_id TEXT,
    execution_error TEXT,
    execution_diagnostic_json TEXT,
    execution_model_selection_json TEXT,
    execution_result_json TEXT,
    execution_telemetry_json TEXT,
    execution_started_at TEXT,
    execution_completed_at TEXT,
    execution_host_json TEXT,
    execution_prompt_intent_at TEXT,
    execution_prompt_intent_authorization_id TEXT,
    execution_prompt_intent_session_id TEXT,
    execution_prompt_intent_request_id TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_github_release_changes (
    project_name TEXT NOT NULL,
    repository TEXT NOT NULL,
    release_id INTEGER NOT NULL,
    tag TEXT NOT NULL,
    baseline_tag TEXT NOT NULL,
    url TEXT NOT NULL,
    published_at TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (project_name, repository, release_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_github_upgrade_tasks (
    handoff_id TEXT PRIMARY KEY REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    project_name TEXT NOT NULL,
    repository TEXT NOT NULL,
    change_id INTEGER NOT NULL,
    is_primary INTEGER NOT NULL CHECK (is_primary IN (0,1)),
    checklist_json TEXT NOT NULL,
    results_json TEXT NOT NULL DEFAULT '{}',
    checks_version INTEGER NOT NULL DEFAULT 0,
    decision TEXT CHECK (decision IN ('accepted','returned')),
    decided_at TEXT,
    decision_reason TEXT,
    checks_updated_at TEXT,
    source_receipts_json TEXT NOT NULL DEFAULT '[]',
    FOREIGN KEY (project_name, repository, change_id)
      REFERENCES workbench_github_release_changes(project_name, repository, release_id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_github_upgrade_primary
    ON workbench_github_upgrade_tasks(project_name, repository, change_id) WHERE is_primary=1;
  CREATE TABLE IF NOT EXISTS workbench_native_model_usage_receipts (
    receipt_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id TEXT NOT NULL UNIQUE,
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    authorization_id TEXT NOT NULL,
    model_request INTEGER NOT NULL CHECK (model_request > 0),
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    usage_status TEXT NOT NULL CHECK (usage_status IN ('pending','reported','missing','invalid','ambiguous','recording-error')),
    finish_status TEXT NOT NULL CHECK (finish_status IN ('pending','completed','error','aborted','unknown')),
    usage_chunks INTEGER NOT NULL DEFAULT 0 CHECK (usage_chunks >= 0),
    usage_json TEXT,
    created_at TEXT NOT NULL,
    observed_at TEXT,
    finished_at TEXT,
    observed_stream_ms REAL,
    model_queue_ms REAL,
    UNIQUE (authorization_id, model_request)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_native_model_usage_request
    ON workbench_native_model_usage_receipts(handoff_id, session_id, request_id, receipt_seq);
  CREATE INDEX IF NOT EXISTS idx_workbench_native_model_usage_authorization
    ON workbench_native_model_usage_receipts(authorization_id, model_request);
  CREATE INDEX IF NOT EXISTS idx_workbench_native_model_usage_history
    ON workbench_native_model_usage_receipts(handoff_id, receipt_seq);
  CREATE TABLE IF NOT EXISTS workbench_query_threads (
    thread_id TEXT PRIMARY KEY,
    root_handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    scope_digest TEXT NOT NULL CHECK (length(scope_digest)=64),
    native_authorization_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('open','closed')),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_query_turns (
    thread_id TEXT NOT NULL REFERENCES workbench_query_threads(thread_id) ON DELETE CASCADE,
    turn_number INTEGER NOT NULL CHECK (turn_number > 0),
    handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    parent_handoff_id TEXT REFERENCES workbench_handoffs(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (thread_id,turn_number)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_query_turns_handoff ON workbench_query_turns(handoff_id);
  CREATE TABLE IF NOT EXISTS workbench_agent_retirement_receipts (
    receipt_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    successor_agent_id TEXT REFERENCES agents(id),
    card_assignments_json TEXT NOT NULL,
    report_assignments_json TEXT NOT NULL,
    preview_digest TEXT NOT NULL CHECK (length(preview_digest) = 64),
    owner_source TEXT NOT NULL CHECK (owner_source = 'owner-product-action'),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_reactivation_receipts (
    receipt_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    prior_retirement_receipt_id TEXT REFERENCES workbench_agent_retirement_receipts(receipt_id),
    prior_reactivation_receipt_id TEXT REFERENCES workbench_agent_reactivation_receipts(receipt_id),
    preview_digest TEXT NOT NULL CHECK (length(preview_digest) = 64),
    owner_source TEXT NOT NULL CHECK (owner_source = 'owner-product-action'),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_unassigned_targets (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    request_signature TEXT NOT NULL,
    goal TEXT NOT NULL CHECK (length(trim(goal)) BETWEEN 1 AND 500),
    status TEXT NOT NULL CHECK (status = 'pending_attribution'),
    card_id TEXT REFERENCES workbench_cards(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    attribution_question TEXT,
    intent_json TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_unassigned_targets_created ON workbench_unassigned_targets(created_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_ceo_goal_plans (
    target_id TEXT PRIMARY KEY REFERENCES workbench_unassigned_targets(id) ON DELETE CASCADE,
    target_revision INTEGER NOT NULL,
    handoff_id TEXT UNIQUE NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    previous_handoff_id TEXT,
    clarification TEXT NOT NULL,
    scope_json TEXT NOT NULL,
    confirmation_digest TEXT,
    receipt_json TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_handoffs_created ON workbench_handoffs(created_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_review_requests (
    id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    result_digest TEXT NOT NULL CHECK (length(result_digest)=64),
    result_summary TEXT NOT NULL,
    risk TEXT NOT NULL CHECK (risk IN ('ordinary', 'important', 'irreversible', 'outside_scope')),
    rationale TEXT NOT NULL,
    authorization_ref TEXT,
    escalation_reason TEXT,
    escalated_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending_review', 'pending_user', 'accepted', 'rejected')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT CHECK (decided_by IN ('owner', 'independent')),
    reason TEXT NOT NULL DEFAULT '',
    reviewer_id TEXT,
    review_evidence TEXT,
    review_signature TEXT,
    reviewer_key_fingerprint TEXT,
    CHECK (risk != 'ordinary' OR (authorization_ref IS NOT NULL AND length(trim(authorization_ref)) > 0)),
    CHECK (
      (risk = 'ordinary' AND status IN ('pending_review', 'accepted', 'rejected'))
      OR (risk != 'ordinary' AND status IN ('pending_user', 'accepted', 'rejected'))
    ),
    CHECK (
        (status IN ('pending_review', 'pending_user') AND decided_at IS NULL AND decided_by IS NULL AND reason = '' AND reviewer_id IS NULL AND review_evidence IS NULL AND review_signature IS NULL AND reviewer_key_fingerprint IS NULL)
      OR (status IN ('accepted', 'rejected') AND decided_at IS NOT NULL AND length(trim(reason)) > 0 AND (
        (risk = 'ordinary' AND decided_by = 'independent' AND reviewer_id IS NOT NULL AND review_evidence IS NOT NULL AND review_signature IS NOT NULL AND reviewer_key_fingerprint IS NOT NULL)
        OR (risk != 'ordinary' AND decided_by = 'owner' AND reviewer_id IS NULL AND review_evidence IS NULL AND review_signature IS NULL AND reviewer_key_fingerprint IS NULL)
      ))
    )
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_execution_queue (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('queued', 'queued_paused', 'claimed', 'cancelled', 'done')),
    requested_at TEXT NOT NULL,
    pause_reason TEXT,
    scope_binding_sha256 TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_native_text_authorizations (
    authorization_id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    employee_id TEXT NOT NULL REFERENCES agents(id),
    snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest)=64),
    instructions_digest TEXT NOT NULL CHECK (length(instructions_digest)=64),
    model_selection_json TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    archive_scope_digest TEXT,
    allow_archive_excerpts INTEGER NOT NULL CHECK (allow_archive_excerpts IN (0,1)),
    allow_dsh_file_tools INTEGER NOT NULL DEFAULT 0 CHECK (allow_dsh_file_tools IN (0,1)),
    target_attribution_scope_digest TEXT,
    target_attribution_scope_json TEXT,
    max_model_requests INTEGER NOT NULL CHECK (max_model_requests BETWEEN 1 AND 100),
    model_requests INTEGER NOT NULL DEFAULT 0 CHECK (model_requests >= 0),
    expires_at INTEGER NOT NULL,
    revoked_at TEXT,
    issued_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_native_text_task ON workbench_native_text_authorizations(handoff_id,issued_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_execution_slot_parks (
    handoff_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    terminal_seq INTEGER NOT NULL CHECK (terminal_seq >= 0),
    terminal_turn TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('parked', 'reclaimed')),
    version INTEGER NOT NULL CHECK (version > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_execution_slot_park_history (
    handoff_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    terminal_seq INTEGER NOT NULL CHECK (terminal_seq >= 0),
    terminal_turn TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('parked', 'reclaimed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (handoff_id,version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_execution_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    max_concurrent INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent >= 1)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_session_records (
    session_id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('active', 'idle', 'terminal', 'blocked')),
    scope_digest TEXT NOT NULL CHECK (length(scope_digest) = 64),
    model_selection_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    terminal_at TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_agent_sessions_task ON workbench_agent_session_records(employee_id, task_id, last_used_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_agent_session_bindings (
    employee_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES workbench_agent_session_records(session_id),
    binding_version INTEGER NOT NULL CHECK (binding_version > 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (employee_id, task_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_managed_session_history_grants (
    grant_id TEXT PRIMARY KEY,
    source_session_id TEXT NOT NULL REFERENCES workbench_agent_session_records(session_id),
    source_employee_id TEXT NOT NULL REFERENCES agents(id),
    source_task_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
    source_project_name TEXT NOT NULL,
    source_route_json TEXT NOT NULL,
    lineage_json TEXT NOT NULL,
    history_boundary_json TEXT NOT NULL,
    target_employee_id TEXT NOT NULL REFERENCES agents(id),
    target_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
    target_project_name TEXT NOT NULL,
    target_native_authorization_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    recovery_source_json TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_managed_session_history_grants_target
    ON workbench_managed_session_history_grants(target_handoff_id,created_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_managed_session_reuse_assignments (
    assignment_id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES workbench_managed_session_history_grants(grant_id),
    source_session_id TEXT NOT NULL REFERENCES workbench_agent_session_records(session_id),
    source_employee_id TEXT NOT NULL REFERENCES agents(id),
    source_task_id TEXT NOT NULL REFERENCES workbench_handoffs(id),
    target_employee_id TEXT NOT NULL REFERENCES agents(id),
    target_handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id),
    target_native_authorization_id TEXT NOT NULL,
    history_boundary_json TEXT NOT NULL,
    target_scope_digest TEXT CHECK (target_scope_digest IS NULL OR length(target_scope_digest)=64),
    status TEXT NOT NULL CHECK (status IN ('reserved','starting','running','completed','failed','cancelled','unknown','revoked')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_managed_session_execution_choices (
    handoff_id TEXT PRIMARY KEY REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    employee_id TEXT NOT NULL REFERENCES agents(id),
    mode TEXT NOT NULL CHECK (mode IN ('new','reuse')),
    assignment_id TEXT REFERENCES workbench_managed_session_reuse_assignments(assignment_id),
    native_authorization_id TEXT NOT NULL,
    native_session_settings_json TEXT,
    choice_source TEXT CHECK (choice_source IS NULL OR choice_source IN ('owner','agent')),
    chosen_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_managed_session_reuse_active_session
    ON workbench_managed_session_reuse_assignments(source_session_id)
    WHERE status IN ('reserved','starting','running','unknown');
  CREATE TABLE IF NOT EXISTS workbench_agent_session_switch_intents (
    intent_id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    expected_binding_version INTEGER NOT NULL CHECK (expected_binding_version > 0),
    from_session_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
    status TEXT NOT NULL CHECK (status IN ('requested', 'ready', 'blocked', 'draining', 'completed')),
    blocked_reason TEXT NOT NULL DEFAULT '',
    resume_packet_json TEXT,
    target_session_id TEXT,
    target_request_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (employee_id, task_id, expected_binding_version, reason)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_agent_session_governance_events (
    event_id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type = 'compaction/start'),
    event_seq INTEGER NOT NULL CHECK (event_seq >= 0),
    status TEXT NOT NULL CHECK (status IN ('required', 'resolved', 'blocked')),
    checkpoint_version INTEGER,
    summary_digest TEXT,
    evidence_ref TEXT NOT NULL,
    assessment_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (session_id, event_type, event_seq)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_session_governance_queue ON workbench_agent_session_governance_events(status, created_at);
  CREATE TABLE IF NOT EXISTS workbench_agent_subagent_runs (
    delegation_id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    parent_session_id TEXT NOT NULL,
    parent_request_id TEXT NOT NULL,
    child_session_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('creating','running','completed','failed','canceled','unknown')),
    goal_digest TEXT NOT NULL CHECK (length(goal_digest)=64),
    scope_digest TEXT NOT NULL CHECK (length(scope_digest)=64),
    authorization_id TEXT NOT NULL,
    model_selection_json TEXT NOT NULL,
    result_summary TEXT,
    result_digest TEXT,
    terminal_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_subagent_task ON workbench_agent_subagent_runs(employee_id,task_id,created_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_execution_permission_requests (
    id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    handoff_goal TEXT NOT NULL,
    scope_signature TEXT NOT NULL,
    tools_json TEXT NOT NULL,
    terminal_commands_json TEXT NOT NULL DEFAULT '[]',
    directories_json TEXT NOT NULL,
    domains_json TEXT NOT NULL,
    side_effects_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status = 'recorded_unverified'),
    created_at TEXT NOT NULL,
    UNIQUE (handoff_id, scope_signature)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_execution_permission_handoff ON workbench_execution_permission_requests(handoff_id, created_at);
  CREATE TABLE IF NOT EXISTS workbench_execution_permission_grants (
    grant_id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    permission_request_id TEXT NOT NULL REFERENCES workbench_execution_permission_requests(id) ON DELETE CASCADE,
    snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest)=64),
    scope_signature TEXT NOT NULL,
    runner_id TEXT NOT NULL,
    policy_signature TEXT NOT NULL CHECK (length(policy_signature)=64),
    host_platform TEXT NOT NULL,
    project_root TEXT NOT NULL,
    plan_digest TEXT NOT NULL CHECK (length(plan_digest)=64),
    prompt_intent_id TEXT,
    prompt_intent_at TEXT,
    prompt_session_id TEXT,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','consumed','revoked')),
    request_id TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    consumed_at TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_execution_permission_one_active_grant
    ON workbench_execution_permission_grants(permission_request_id) WHERE status IN ('active','consumed');
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workbench_execution_permission_one_grant_per_handoff
    ON workbench_execution_permission_grants(handoff_id) WHERE status IN ('active','consumed');
  CREATE INDEX IF NOT EXISTS idx_workbench_execution_permission_grant_handoff
    ON workbench_execution_permission_grants(handoff_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS workbench_os_action_proposals (
    proposal_id TEXT PRIMARY KEY,
    source_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    source_agent_id TEXT NOT NULL,
    source_session_id TEXT NOT NULL,
    source_request_id TEXT NOT NULL,
    source_authorization_id TEXT NOT NULL,
    source_snapshot_digest TEXT NOT NULL CHECK (length(source_snapshot_digest)=64),
    proposal_digest TEXT NOT NULL CHECK (length(proposal_digest)=64),
    intent_text TEXT NOT NULL,
    proposed_scope_json TEXT NOT NULL,
    child_request_id TEXT NOT NULL UNIQUE,
    child_handoff_id TEXT UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    permission_request_id TEXT UNIQUE REFERENCES workbench_execution_permission_requests(id) ON DELETE SET NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(source_handoff_id,source_snapshot_digest,proposal_digest)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_os_action_proposals_source
    ON workbench_os_action_proposals(source_handoff_id,created_at);
  CREATE TABLE IF NOT EXISTS workbench_os_action_local_receipts (
    receipt_id TEXT PRIMARY KEY,
    proposal_id TEXT UNIQUE REFERENCES workbench_os_action_proposals(proposal_id) ON DELETE CASCADE,
    child_handoff_id TEXT NOT NULL UNIQUE REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('completed','failed','timed_out','cancelled','unknown')),
    exit_code INTEGER,
    stdout TEXT NOT NULL,
    stderr TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_workbench_execution_queue_state_seq ON workbench_execution_queue(state, seq);
`;

export const WORKBENCH_SCHEMA_DDL = WORKBENCH_BASE_SCHEMA_DDL + CEO_WORKBENCH_SCHEMA_DDL;
