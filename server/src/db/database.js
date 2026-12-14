import initSqlJs from 'sql.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, readdirSync, unlinkSync, statSync } from 'fs';
import { seedDefaultTemplates, seedAdminUser } from './seedTemplates.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Use DB_DIR env var for persistent storage (Render Disk), fallback to local for dev
const DATA_DIR = process.env.DB_DIR || join(__dirname, '..', '..', 'data');
const DB_BASENAME = 'calo-reports.db';
const DB_PATH = join(DATA_DIR, DB_BASENAME);
const BACKUP_KEEP = 7; // dated daily backups retained on the /data disk

const SAVE_DEBOUNCE_MS = 1000;
const PERIODIC_SAVE_MS = 30000;
const DAILY_MS = 24 * 60 * 60 * 1000;

const normalizeParams = (params) => params.length === 1 && Array.isArray(params[0]) ? params[0] : params;

let wrapper = null;
let saveTimer = null;
let lastSaveAt = null;
let lastSaveError = null;

// Wrapper around sql.js to match better-sqlite3 API
class DbWrapper {
  constructor(sqlDb) {
    this._db = sqlDb;
  }

  prepare(sql) {
    const db = this._db;
    return {
      get(...params) {
        const stmt = db.prepare(sql);
        stmt.bind(normalizeParams(params));
        const result = stmt.step() ? stmt.getAsObject() : undefined;
        stmt.free();
        return result;
      },
      all(...params) {
        const results = [];
        const stmt = db.prepare(sql);
        stmt.bind(normalizeParams(params));
        while (stmt.step()) {
          results.push(stmt.getAsObject());
        }
        stmt.free();
        return results;
      },
      run(...params) {
        db.run(sql, normalizeParams(params));
        scheduleSave();
        return { changes: db.getRowsModified() };
      }
    };
  }

  exec(sql) {
    this._db.run(sql);
    scheduleSave();
  }

  pragma(pragma) {
    try {
      this._db.run(`PRAGMA ${pragma}`);
    } catch { /* some pragmas may not be supported in sql.js */ }
  }

  close() {
    saveToDisk();
    this._db.close();
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveToDisk();
    saveTimer = null;
  }, SAVE_DEBOUNCE_MS);
}

function saveToDisk() {
  if (!wrapper) return;
  try {
    const data = wrapper._db.export();
    const buffer = Buffer.from(data);
    const tmp = DB_PATH + '.tmp';
    try {
      // Atomic on POSIX (Render): write a temp file then rename over the target,
      // so a crash mid-write can never leave a truncated/corrupt DB file.
      writeFileSync(tmp, buffer);
      renameSync(tmp, DB_PATH);
    } catch {
      // Windows can reject rename-over-existing under a file lock; fall back to
      // a direct write so a dev save is never silently lost. (Prod uses rename.)
      writeFileSync(DB_PATH, buffer);
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    }
    lastSaveAt = Date.now();
    lastSaveError = null;
  } catch (err) {
    lastSaveError = err.message;
    console.error('Failed to save database:', err.message);
  }
}

// Exposed for callers that must persist immediately (e.g. after Zelt token rotation)
export function persistNow() {
  saveToDisk();
}

// ─── Backups & corruption recovery ───────────────────────────────────────────

function listBackups() {
  try {
    return readdirSync(DATA_DIR)
      .filter(f => f.startsWith(DB_BASENAME + '.') && f.endsWith('.bak'))
      .sort(); // dated 'YYYY-MM-DD' suffix sorts chronologically (oldest first)
  } catch { return []; }
}

// Copy the current DB to a dated .bak and keep only the newest BACKUP_KEEP.
// Runs at boot and daily, so a corrupt or accidentally-wiped DB can be restored
// from the last good day — on the same Render disk, no external service needed.
function backupDb() {
  if (!existsSync(DB_PATH)) return;
  try {
    const stamp = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    copyFileSync(DB_PATH, join(DATA_DIR, `${DB_BASENAME}.${stamp}.bak`));
    const backups = listBackups();
    while (backups.length > BACKUP_KEEP) {
      const old = backups.shift();
      try { unlinkSync(join(DATA_DIR, old)); } catch { /* ignore */ }
    }
  } catch (err) {
    console.error('DB backup failed:', err.message);
  }
}

// Open a sql.js DB from a buffer and prove it's readable (throws if corrupt).
function openValidated(SQL, buffer) {
  const d = new SQL.Database(buffer);
  d.exec('SELECT 1 FROM sqlite_master LIMIT 1'); // throws on a corrupt image
  return d;
}

// Load the DB, falling back to the newest readable backup if the main file is
// corrupt — instead of crashing the whole platform on one bad file.
function loadDbWithRecovery(SQL) {
  const tmp = DB_PATH + '.tmp';
  if (existsSync(tmp)) { try { unlinkSync(tmp); } catch { /* leftover from a crashed write */ } }
  try {
    return openValidated(SQL, readFileSync(DB_PATH));
  } catch (err) {
    console.error(`Main DB file is unreadable (${err.message}) — trying backups`);
    for (const b of listBackups().reverse()) { // newest first
      try {
        const d = openValidated(SQL, readFileSync(join(DATA_DIR, b)));
        console.warn(`Recovered database from backup: ${b}`);
        return d;
      } catch { /* try the next-newest backup */ }
    }
    console.error('No readable backup — starting fresh. Corrupt file left in place at ' + DB_PATH);
    return new SQL.Database();
  }
}

// Surfaced via /api/health so a silently failing save / missing backups is detectable.
export function getDbHealth() {
  let fileSize = null;
  try { fileSize = existsSync(DB_PATH) ? statSync(DB_PATH).size : 0; } catch { /* ignore */ }
  return {
    lastSaveAt: lastSaveAt ? new Date(lastSaveAt).toISOString() : null,
    lastSaveError,
    fileSize,
    backups: listBackups().length,
  };
}

export async function initDb() {
  if (wrapper) return wrapper;

  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }

  const SQL = await initSqlJs();

  const db = existsSync(DB_PATH) ? loadDbWithRecovery(SQL) : new SQL.Database();

  wrapper = new DbWrapper(db);
  wrapper.pragma('journal_mode = WAL');
  wrapper.pragma('foreign_keys = ON');

  initSchema();

  // Seed default templates and admin user
  try { seedDefaultTemplates(); } catch (e) { console.error('Template seed error:', e.message); }
  try { await seedAdminUser(); } catch (e) { console.error('Admin seed error:', e.message); }

  saveToDisk();

  // Take a dated backup at boot and daily thereafter (kept on the /data disk).
  backupDb();
  setInterval(backupDb, DAILY_MS);

  // Save periodically and on exit
  setInterval(saveToDisk, PERIODIC_SAVE_MS);
  process.on('exit', saveToDisk);
  process.on('SIGINT', () => { saveToDisk(); process.exit(); });
  process.on('SIGTERM', () => { saveToDisk(); process.exit(); });

  return wrapper;
}

export function getDb() {
  if (!wrapper) throw new Error('Database not initialized. Call initDb() first.');
  return wrapper;
}

function initSchema() {
  wrapper.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'employee',
      avatar_url TEXT,
      department TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_login DATETIME,
      is_active INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      report_data TEXT NOT NULL,
      report_html TEXT,
      source_filename TEXT,
      source_data TEXT,
      ai_provider TEXT,
      status TEXT DEFAULT 'draft',
      tags TEXT DEFAULT '[]',
      netlify_url TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS templates (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      category TEXT DEFAULT 'general',
      template_data TEXT NOT NULL,
      preview_thumbnail TEXT,
      is_default INTEGER DEFAULT 0,
      is_shared INTEGER DEFAULT 1,
      usage_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      details TEXT,
      ip_address TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS ai_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      tokens_in INTEGER DEFAULT 0,
      tokens_out INTEGER DEFAULT 0,
      request_type TEXT,
      duration_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS zelt_tokens (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS zelt_oauth_states (
      state TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      consumed INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS zelt_bot_session (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      cookie_jar TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS zelt_balance_snapshots (
      entity TEXT NOT NULL,
      as_of_date TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      PRIMARY KEY (entity, as_of_date)
    );

    CREATE TABLE IF NOT EXISTS zelt_audit_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      captured_at INTEGER,
      as_of TEXT,
      total_users INTEGER,
      total_flagged INTEGER,
      by_severity TEXT,
      summary TEXT,
      checks TEXT
    );

    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS zelt_entity_admins (
      entity TEXT PRIMARY KEY,
      hr_admin_name TEXT,
      hr_admin_email TEXT,
      slack_user_id TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS hr_entity_access (
      user_id INTEGER,
      entity TEXT,
      PRIMARY KEY (user_id, entity)
    );

    CREATE TABLE IF NOT EXISTS tool_access (
      user_id TEXT,
      tool_key TEXT,
      PRIMARY KEY (user_id, tool_key)
    );

    CREATE TABLE IF NOT EXISTS ot_runs (
      id TEXT PRIMARY KEY,
      company TEXT,
      company_name TEXT,
      currency TEXT,
      label TEXT,
      period_from TEXT,
      period_to TEXT,
      status TEXT DEFAULT 'draft',
      source_file TEXT,
      master_file TEXT,
      totals TEXT,
      rules TEXT,
      data TEXT,
      created_by INTEGER,
      created_by_name TEXT,
      created_at TEXT,
      updated_at TEXT,
      finalized_at TEXT
    );
  `);

  // Create indexes individually (sql.js exec doesn't support multiple statements well with IF NOT EXISTS)
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_reports_user ON reports(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status)',
    'CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_templates_category ON templates(category)',
    'CREATE INDEX IF NOT EXISTS idx_templates_shared ON templates(is_shared)',
    'CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action)',
    'CREATE INDEX IF NOT EXISTS idx_ai_usage_user ON ai_usage(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)',
  ];
  for (const idx of indexes) {
    try { wrapper._db.run(idx); } catch { /* ignore if exists */ }
  }

  // Migrations — add columns that may not exist in older databases
  const migrations = [
    "ALTER TABLE reports ADD COLUMN visibility TEXT DEFAULT 'private'",
    "ALTER TABLE reports ADD COLUMN netlify_site_id TEXT",
    "ALTER TABLE reports ADD COLUMN shared_with TEXT DEFAULT '[]'",
    "ALTER TABLE reports ADD COLUMN report_type TEXT",
    "ALTER TABLE zelt_audit_snapshots ADD COLUMN flagged_employees INTEGER",
    "ALTER TABLE zelt_audit_snapshots ADD COLUMN live_users INTEGER",
  ];
  for (const m of migrations) {
    try { wrapper._db.run(m); } catch { /* column already exists, ignore */ }
  }

  // Index for visibility queries
  try { wrapper._db.run('CREATE INDEX IF NOT EXISTS idx_reports_visibility ON reports(visibility)'); } catch {}
}

// Tiny key/value store — timestamps and other one-off state (e.g. the
// watcher's last-digest-at) without inventing a table per value.
export function kvGet(key) {
  const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function kvSet(key, value) {
  getDb().prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

// --- Entity → HR-admin mapping (drives the per-entity comp-expiry DMs) --------
// One row per Zelt payroll entity: who the People-Ops owner is, their work email
// (used to resolve a Slack user via users.lookupByEmail), and an optional Slack
// user ID override. Admin-managed from the Entity Admins page.
export function listEntityAdmins() {
  return getDb().prepare('SELECT entity, hr_admin_name, hr_admin_email, slack_user_id, updated_at FROM zelt_entity_admins ORDER BY entity').all();
}

export function getEntityAdmin(entity) {
  return getDb().prepare('SELECT entity, hr_admin_name, hr_admin_email, slack_user_id, updated_at FROM zelt_entity_admins WHERE entity = ?').get(entity);
}

export function upsertEntityAdmin({ entity, hr_admin_name = '', hr_admin_email = '', slack_user_id = '' }) {
  getDb().prepare(`
    INSERT INTO zelt_entity_admins (entity, hr_admin_name, hr_admin_email, slack_user_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(entity) DO UPDATE SET
      hr_admin_name = excluded.hr_admin_name,
      hr_admin_email = excluded.hr_admin_email,
      slack_user_id = excluded.slack_user_id,
      updated_at = excluded.updated_at
  `).run(entity, hr_admin_name, hr_admin_email, slack_user_id, new Date().toISOString());
  persistNow();
  return getEntityAdmin(entity);
}

export function deleteEntityAdmin(entity) {
  const { changes } = getDb().prepare('DELETE FROM zelt_entity_admins WHERE entity = ?').run(entity);
  persistNow();
  return changes > 0;
}

// --- HR → entity salary access (which entities an HR user may see salaries for) --
export function listHrEntityAccess() {
  return getDb().prepare('SELECT user_id, entity FROM hr_entity_access').all();
}
export function getHrEntitiesForUser(userId) {
  return getDb().prepare('SELECT entity FROM hr_entity_access WHERE user_id = ?').all(userId).map((r) => r.entity);
}
export function setHrEntityAccess(userId, entities) {
  const db = getDb();
  db.prepare('DELETE FROM hr_entity_access WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT OR IGNORE INTO hr_entity_access (user_id, entity) VALUES (?, ?)');
  for (const e of entities || []) { const en = String(e || '').trim(); if (en) ins.run(userId, en); }
  persistNow();
  return getHrEntitiesForUser(userId);
}

// --- Per-user tool access (an allowlist beyond roles; admins pass implicitly) --
export function listToolAccess(toolKey) {
  return getDb().prepare('SELECT user_id FROM tool_access WHERE tool_key = ?').all(toolKey).map((r) => r.user_id);
}
export function getToolsForUser(userId) {
  return getDb().prepare('SELECT tool_key FROM tool_access WHERE user_id = ?').all(userId).map((r) => r.tool_key);
}
export function grantToolAccess(userId, toolKey) {
  getDb().prepare('INSERT OR IGNORE INTO tool_access (user_id, tool_key) VALUES (?, ?)').run(userId, toolKey);
  persistNow();
}
export function revokeToolAccess(userId, toolKey) {
  getDb().prepare('DELETE FROM tool_access WHERE user_id = ? AND tool_key = ?').run(userId, toolKey);
  persistNow();
}

// --- Saved OT calculator runs (shared history, draft/final) -------------------
// `totals`, `rules`, `data` are JSON strings. `data` holds per-employee summary
// rows (amounts/totals, NOT raw basic pay). Admin/HR managed.
export function listOtRuns() {
  return getDb().prepare(
    `SELECT id, company, company_name, currency, label, period_from, period_to, status,
            source_file, master_file, totals, created_by, created_by_name, created_at, updated_at, finalized_at
     FROM ot_runs ORDER BY datetime(created_at) DESC`
  ).all();
}
export function getOtRun(id) {
  return getDb().prepare('SELECT * FROM ot_runs WHERE id = ?').get(id);
}
export function createOtRun(r) {
  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO ot_runs (id, company, company_name, currency, label, period_from, period_to, status,
       source_file, master_file, totals, rules, data, created_by, created_by_name, created_at, updated_at, finalized_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    r.id, r.company || '', r.company_name || '', r.currency || '', r.label || '',
    r.period_from || '', r.period_to || '', r.status || 'draft', r.source_file || '', r.master_file || '',
    r.totals || '{}', r.rules || '{}', r.data || '[]', r.created_by ?? null, r.created_by_name || '', now, now, null,
  );
  persistNow();
  return getOtRun(r.id);
}
export function updateOtRun(id, r) {
  getDb().prepare(
    `UPDATE ot_runs SET label=?, totals=?, rules=?, data=?, source_file=?, master_file=?,
       period_from=?, period_to=?, company=?, company_name=?, currency=?, updated_at=? WHERE id=?`
  ).run(
    r.label || '', r.totals || '{}', r.rules || '{}', r.data || '[]', r.source_file || '', r.master_file || '',
    r.period_from || '', r.period_to || '', r.company || '', r.company_name || '', r.currency || '', new Date().toISOString(), id,
  );
  persistNow();
  return getOtRun(id);
}
export function finalizeOtRun(id) {
  const now = new Date().toISOString();
  getDb().prepare("UPDATE ot_runs SET status='final', finalized_at=?, updated_at=? WHERE id=?").run(now, now, id);
  persistNow();
  return getOtRun(id);
}
export function deleteOtRun(id) {
  const { changes } = getDb().prepare('DELETE FROM ot_runs WHERE id = ?').run(id);
  persistNow();
  return changes > 0;
}

export function closeDb() {
  if (wrapper) {
    wrapper.close();
    wrapper = null;
  }
}
