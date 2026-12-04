export const name = "001-initial";

export const TABLES = `
CREATE TABLE orgs (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', plan_id TEXT NOT NULL DEFAULT 'trial', is_demo INTEGER NOT NULL DEFAULT 0,
  brand TEXT NOT NULL DEFAULT '{}', settings TEXT NOT NULL DEFAULT '{}', meta_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, closing_at TEXT, closed_at TEXT
);
CREATE TABLE roles (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT
);
CREATE INDEX roles_org ON roles (org_id);
CREATE TABLE users (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, password_hash TEXT NOT NULL,
  role_id TEXT, profile TEXT NOT NULL DEFAULT 'standard', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
  default_currency TEXT, mfa_secret TEXT, mfa_enabled INTEGER NOT NULL DEFAULT 0, mfa_recovery TEXT,
  failed_logins INTEGER NOT NULL DEFAULT 0, locked_until TEXT, password_changed_at TEXT, last_login_at TEXT,
  sso_subject TEXT, deleted_at TEXT,
  UNIQUE (org_id, email)
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'cookie',
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE TABLE objects (
  org_id TEXT NOT NULL, name TEXT NOT NULL, label TEXT NOT NULL, plural TEXT NOT NULL, prefix TEXT NOT NULL,
  custom INTEGER NOT NULL DEFAULT 0, name_field TEXT NOT NULL DEFAULT 'name', sharing TEXT NOT NULL DEFAULT 'public_rw',
  path_field TEXT, icon TEXT, description TEXT, sort INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, name), UNIQUE (org_id, prefix)
);
CREATE TABLE fields (
  org_id TEXT NOT NULL, object TEXT NOT NULL, name TEXT NOT NULL, label TEXT NOT NULL, type TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 0, is_unique INTEGER NOT NULL DEFAULT 0, picklist TEXT, reference_to TEXT,
  cascade INTEGER NOT NULL DEFAULT 0, formula TEXT, rollup TEXT, autonumber TEXT, default_value TEXT,
  searchable INTEGER NOT NULL DEFAULT 0, custom INTEGER NOT NULL DEFAULT 0, readonly INTEGER NOT NULL DEFAULT 0,
  return_type TEXT, help TEXT, sort INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, object, name)
);
CREATE TABLE layouts (
  org_id TEXT NOT NULL, object TEXT NOT NULL, sections TEXT NOT NULL, related TEXT NOT NULL, highlights TEXT NOT NULL,
  PRIMARY KEY (org_id, object)
);
CREATE TABLE list_views (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, object TEXT NOT NULL, name TEXT NOT NULL, owner_id TEXT,
  shared INTEGER NOT NULL DEFAULT 1, scope TEXT NOT NULL DEFAULT 'all', filters TEXT NOT NULL DEFAULT '[]',
  columns TEXT NOT NULL DEFAULT '[]', sort TEXT, kanban_field TEXT, position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX list_views_object ON list_views (org_id, object);
CREATE TABLE records (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, object TEXT NOT NULL, name TEXT, owner_id TEXT, data {{JSON}} NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT, updated_at TEXT NOT NULL, updated_by TEXT, deleted_at TEXT,
  deleted_by TEXT, deleted_parent TEXT
);
CREATE INDEX records_object ON records (org_id, object, deleted_at);
CREATE INDEX records_owner ON records (org_id, owner_id);
CREATE INDEX records_parent ON records (deleted_parent);
CREATE TABLE field_history (
  id {{ID}}, org_id TEXT NOT NULL, record_id TEXT NOT NULL, object TEXT NOT NULL, field TEXT NOT NULL,
  old_value TEXT, new_value TEXT, user_id TEXT, at TEXT NOT NULL
);
CREATE INDEX field_history_record ON field_history (record_id);
CREATE TABLE validation_rules (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, object TEXT NOT NULL, name TEXT NOT NULL, condition TEXT NOT NULL,
  message TEXT NOT NULL, field TEXT, active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX validation_rules_object ON validation_rules (org_id, object);
CREATE TABLE automations (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, object TEXT NOT NULL, name TEXT NOT NULL, trigger TEXT NOT NULL,
  criteria TEXT NOT NULL, actions TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX automations_object ON automations (org_id, object);
CREATE TABLE reports (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, owner_id TEXT, def TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX reports_org ON reports (org_id);
CREATE TABLE dashboards (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, owner_id TEXT,
  components TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX dashboards_org ON dashboards (org_id);
CREATE TABLE recent_items (
  org_id TEXT NOT NULL, user_id TEXT NOT NULL, record_id TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (user_id, record_id)
);
CREATE TABLE org_settings (
  org_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (org_id, key)
);
CREATE TABLE currencies (
  org_id TEXT NOT NULL, iso_code TEXT NOT NULL, name TEXT NOT NULL, rate {{REAL}} NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (org_id, iso_code)
);
CREATE TABLE counters (
  org_id TEXT NOT NULL, object TEXT NOT NULL, field TEXT NOT NULL, next {{BIG}} NOT NULL,
  PRIMARY KEY (org_id, object, field)
);
CREATE TABLE files (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, record_id TEXT, object TEXT, kind TEXT NOT NULL DEFAULT 'record',
  name TEXT NOT NULL, type TEXT NOT NULL, size {{BIG}} NOT NULL, owner_id TEXT, created_at TEXT NOT NULL, deleted_at TEXT
);
CREATE INDEX files_record ON files (record_id, deleted_at);
CREATE INDEX files_org ON files (org_id, deleted_at);
CREATE TABLE feed_items (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, record_id TEXT NOT NULL, object TEXT NOT NULL, type TEXT NOT NULL,
  body TEXT, changes TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT
);
CREATE INDEX feed_items_record ON feed_items (record_id, created_at);
CREATE INDEX feed_items_org ON feed_items (org_id, created_at);
CREATE TABLE feed_comments (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, item_id TEXT NOT NULL, body TEXT NOT NULL, created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, deleted_at TEXT
);
CREATE INDEX feed_comments_item ON feed_comments (item_id);
CREATE TABLE feed_likes (
  org_id TEXT NOT NULL, item_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (item_id, user_id)
);
CREATE TABLE feed_mentions (
  org_id TEXT NOT NULL, item_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (item_id, user_id)
);
CREATE TABLE follows (
  org_id TEXT NOT NULL, user_id TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY (user_id, record_id)
);
CREATE TABLE notifications (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT, link TEXT, created_at TEXT NOT NULL, read_at TEXT
);
CREATE INDEX notifications_user ON notifications (user_id, created_at);
CREATE TABLE approval_processes (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, object TEXT NOT NULL, name TEXT NOT NULL, criteria TEXT NOT NULL,
  approver_type TEXT NOT NULL, approver_id TEXT, lock_record INTEGER NOT NULL DEFAULT 1,
  approve_actions TEXT NOT NULL DEFAULT '[]', reject_actions TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX approval_processes_object ON approval_processes (org_id, object);
CREATE TABLE approval_requests (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, process_id TEXT NOT NULL, object TEXT NOT NULL, record_id TEXT NOT NULL,
  status TEXT NOT NULL, submitted_by TEXT NOT NULL, approver_id TEXT NOT NULL, submitted_at TEXT NOT NULL, decided_at TEXT
);
CREATE INDEX approval_requests_record ON approval_requests (record_id, status);
CREATE INDEX approval_requests_approver ON approval_requests (approver_id, status);
CREATE TABLE approval_history (
  id {{ID}}, org_id TEXT NOT NULL, request_id TEXT NOT NULL, action TEXT NOT NULL, actor_id TEXT NOT NULL,
  comment TEXT, at TEXT NOT NULL
);
CREATE INDEX approval_history_request ON approval_history (request_id);
CREATE TABLE email_templates (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, name TEXT NOT NULL, object TEXT, subject TEXT NOT NULL,
  body TEXT NOT NULL, created_by TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX email_templates_org ON email_templates (org_id);
CREATE TABLE email_messages (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, record_id TEXT NOT NULL, object TEXT NOT NULL, from_address TEXT NOT NULL,
  to_addresses TEXT NOT NULL, cc_addresses TEXT, bcc_addresses TEXT, subject TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL, transport TEXT NOT NULL, error TEXT, sent_by TEXT NOT NULL, sent_at TEXT NOT NULL
);
CREATE INDEX email_messages_org ON email_messages (org_id, sent_at);
CREATE TABLE subscriptions (
  org_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL,
  provider_customer TEXT, provider_ref TEXT, card_last4 TEXT, trial_ends_at TEXT, current_period_start TEXT,
  current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE invoices (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, number TEXT NOT NULL, plan_id TEXT NOT NULL, amount_cents {{BIG}} NOT NULL,
  currency TEXT NOT NULL, status TEXT NOT NULL, period_start TEXT, period_end TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  issued_at TEXT NOT NULL, paid_at TEXT, last_error TEXT
);
CREATE INDEX invoices_org ON invoices (org_id, issued_at);
CREATE TABLE invites (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, profile TEXT NOT NULL, role_id TEXT,
  token_hash TEXT NOT NULL UNIQUE, invited_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  accepted_at TEXT, revoked_at TEXT
);
CREATE INDEX invites_org ON invites (org_id);
CREATE TABLE audit_log (
  id {{ID}}, org_id TEXT NOT NULL, actor_id TEXT, actor_name TEXT, action TEXT NOT NULL, target_type TEXT,
  target_id TEXT, details TEXT, ip TEXT, at TEXT NOT NULL
);
CREATE INDEX audit_log_org ON audit_log (org_id, at);
CREATE TABLE consents (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, purpose TEXT NOT NULL,
  granted INTEGER NOT NULL, source TEXT, recorded_by TEXT, at TEXT NOT NULL
);
CREATE INDEX consents_subject ON consents (org_id, subject_id);
CREATE TABLE deletion_requests (
  org_id TEXT NOT NULL, id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
  requested_by TEXT NOT NULL, reason TEXT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
  resolved_at TEXT, resolved_by TEXT, notes TEXT
);
CREATE INDEX deletion_requests_org ON deletion_requests (org_id, status);
CREATE TABLE licences (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, body TEXT NOT NULL, uploaded_by TEXT, uploaded_at TEXT NOT NULL
);
CREATE TABLE system_emails (
  id TEXT PRIMARY KEY, org_id TEXT, to_address TEXT NOT NULL, from_name TEXT, subject TEXT NOT NULL, body TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL
);
CREATE INDEX system_emails_org ON system_emails (org_id, created_at);
CREATE TABLE one_time_tokens (
  token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, org_id TEXT NOT NULL, user_id TEXT, data TEXT,
  expires_at TEXT NOT NULL, used_at TEXT
);
CREATE TABLE system_locks (
  name TEXT PRIMARY KEY, holder TEXT NOT NULL, until TEXT NOT NULL
);
CREATE TABLE install (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
`;

export const ORG_TABLES = ["roles", "users", "sessions", "objects", "fields", "layouts", "list_views", "records",
  "field_history", "validation_rules", "automations", "reports", "dashboards", "recent_items", "org_settings",
  "currencies", "counters", "files", "feed_items", "feed_comments", "feed_likes", "feed_mentions", "follows",
  "notifications", "approval_processes", "approval_requests", "approval_history", "email_templates", "email_messages",
  "subscriptions", "invoices", "invites", "audit_log", "consents", "deletion_requests", "licences", "system_emails",
  "one_time_tokens"];
