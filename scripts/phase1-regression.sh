#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

OFFLINE="${BUBU_REGRESSION_OFFLINE:-0}"

pass() { printf '\033[32m[PASS]\033[0m %s\n' "$1"; }
fail() { printf '\033[31m[FAIL]\033[0m %s\n' "$1" >&2; exit 1; }
warn() { printf '\033[33m[WARN]\033[0m %s\n' "$1"; }

echo "=============================================="
echo " BUBU PHASE 1 — FULL REGRESSION"
echo "=============================================="

# 1. Runtime version
if ! command -v node >/dev/null 2>&1; then fail "Node.js is not installed"; fi
NODE_MAJOR="$(node -e "process.stdout.write(String(Number(process.versions.node.split('.')[0])))")"
if (( NODE_MAJOR < 22 )); then fail "Node.js >=22 required; found $(node --version)"; fi
pass "Node.js $(node --version)"

# 2. Production dependencies needed by the complete test suite
node - <<'NODE' || exit 1
const required = ['dotenv','better-sqlite3','docx','exceljs','zod','fastify','@fastify/helmet','pino','axios','pdf-parse','mammoth'];
const missing = required.filter((name) => {
  try { require.resolve(name); return false; } catch { return true; }
});
if (missing.length) {
  console.error('[FAIL] Missing runtime/test dependencies:', missing.join(', '));
  process.exit(1);
}
console.log('[PASS] Required dependencies are installed');
NODE

# 3. Syntax-check all project JavaScript
node scripts/check-syntax.js || fail "Syntax check failed"
pass "Syntax check passed"

# 4. Validate effective configuration without printing secrets
if [[ "$OFFLINE" == "1" ]]; then
  warn "BUBU_REGRESSION_OFFLINE=1: skipping production .env check; validating loadConfig() with synthetic test values"
  node - <<'NODE' || exit 1
const { loadConfig } = require('./src/config/env');
const config = loadConfig({
  NODE_ENV: 'test',
  OWNER_JID: '628000000000@c.us',
  WAHA_BASE_URL: 'http://127.0.0.1:3000',
  WAHA_SESSION: 'offline-test',
  SUMOPOD_API_KEY: 'offline-test-key'
});
if (!config.ownerJid || !config.waha?.baseUrl || !config.waha?.session || !config.sumopod?.apiKey) {
  console.error('[FAIL] Synthetic offline configuration validation failed');
  process.exit(1);
}
console.log('[PASS] Synthetic offline configuration is valid');
NODE
else
  if [[ ! -s .env ]]; then fail "Production .env file is missing or empty (in sandbox/CI, run with BUBU_REGRESSION_OFFLINE=1)"; fi
  node - <<'NODE' || exit 1
require('dotenv').config();
const { loadConfig } = require('./src/config/env');
const config = loadConfig();
const required = [
  ['OWNER_JID', config.ownerJid],
  ['WAHA_BASE_URL', config.waha?.baseUrl],
  ['WAHA_SESSION', config.waha?.session],
  ['SUMOPOD_API_KEY', config.sumopod?.apiKey]
];
const missing = required.filter(([, value]) => !value).map(([name]) => name);
if (missing.length) {
  console.error('[FAIL] Missing required configuration:', missing.join(', '));
  process.exit(1);
}
if (config.nodeEnv === 'production' && !config.waha.webhookToken) {
  console.error('[FAIL] WAHA_WEBHOOK_TOKEN is required in production');
  process.exit(1);
}
console.log('[PASS] Effective configuration is valid (secrets hidden)');
console.log(`[INFO] Bubu port=${config.port}; WAHA=${config.waha.baseUrl}; session=${config.waha.session}`);
console.log(`[INFO] Agent rounds=${config.agent.maxRounds}; toolCalls=${config.agent.maxToolCalls}; outputTokens=${config.agent.maxOutputTokens}`);
console.log(`[INFO] Inbox attempts=${config.inbox.maxAttempts}; staleMs=${config.inbox.staleMs}`);
NODE
fi

# 5. Full automated suite
npm test
pass "Full unit + integration test suite"

# 6. SQLite integrity and expected storage paths
if [[ "$OFFLINE" == "1" ]]; then
  warn "BUBU_REGRESSION_OFFLINE=1: skipping production SQLite/storage check; verifying Phase 1 schema on temporary SQLite DB"
  node - <<'NODE' || exit 1
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseStore } = require('./src/db/database');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubu-p1-gate-'));
try {
  const store = new DatabaseStore(path.join(dir, 'phase1-gate.sqlite'));
  try {
    const result = store.db.pragma('integrity_check', { simple: true });
    assert.equal(result, 'ok', `SQLite integrity_check failed: ${result}`);
    console.log('[PASS] Temporary SQLite integrity_check: ok');
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const requiredTables = ['tasks', 'task_steps', 'documents', 'approvals', 'tool_executions', 'inbox_events'];
    const missing = requiredTables.filter((name) => !tables.includes(name));
    if (missing.length) {
      console.error('[FAIL] Required database tables missing:', missing.join(', '));
      process.exit(1);
    }
    console.log('[PASS] Core Phase 1 database tables exist (temporary DB)');
  } finally {
    store.close();
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
NODE
else
  node - <<'NODE' || exit 1
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { loadConfig } = require('./src/config/env');
const config = loadConfig();
const dbPath = config.databasePath;
if (!fs.existsSync(dbPath)) {
  console.error(`[FAIL] Database file not found: ${dbPath}`);
  process.exit(1);
}
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
try {
  const result = db.pragma('integrity_check', { simple: true });
  if (result !== 'ok') {
    console.error('[FAIL] SQLite integrity_check:', result);
    process.exit(1);
  }
  console.log('[PASS] SQLite integrity_check: ok');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  const requiredTables = ['tasks','task_steps','documents','approvals','tool_executions','inbox_events'];
  const missing = requiredTables.filter((name) => !tables.includes(name));
  if (missing.length) {
    console.error('[FAIL] Required database tables missing:', missing.join(', '));
    process.exit(1);
  }
  console.log('[PASS] Core Phase 1 database tables exist');
} finally {
  db.close();
}
if (!fs.existsSync(config.storageDir)) {
  console.error(`[FAIL] Storage directory not found: ${config.storageDir}`);
  process.exit(1);
}
console.log('[PASS] Document storage directory exists');
NODE
fi

echo "=============================================="
echo " PHASE 1 AUTOMATED REGRESSION: PASS"
echo "=============================================="
echo "Operational overview is documented in README.md"
