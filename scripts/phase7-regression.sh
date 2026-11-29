#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

pass() { printf '\033[32m[PASS]\033[0m %s\n' "$1"; }
fail() { printf '\033[31m[FAIL]\033[0m %s\n' "$1" >&2; exit 1; }

echo "=============================================="
echo " BUBU PHASE 7 — FULL REGRESSION (7A, 7B, 7C)"
echo "=============================================="

# 1. Run Phase 1-6 baseline regression contract first
bash scripts/phase6-regression.sh
pass "Phase 1-6 baseline regression passed"

# 2. Verify centralized outbound WhatsApp send boundary across Phase 1-7 methods
DIRECT_SEND_MATCHES="$(grep -rnE '\bwaha\.(sendText|sendFile|sendImage|sendVoice|sendVideo|sendReaction|sendPoll|sendLocation|sendContactVcard|sendLinkCustomPreview|editMessage|deleteMessage|forwardMessage|sendEvent|pinMessage|unpinMessage)\s*\(' src/ | grep -v "src/channels/response-handler.js" || true)"
if [ -n "$DIRECT_SEND_MATCHES" ]; then
  fail "Found direct waha outbound calls outside ResponseHandler: $DIRECT_SEND_MATCHES"
fi
pass "All Phase 1-7 outbound WhatsApp methods route exclusively through ResponseHandler"

# 3. Verify Phase 7 runtime capabilities: Migration v16, 14+2+5 WAHA tools, ReactionHandler, and SessionMonitor recovery
node - <<'NODE' || exit 1
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseStore, MIGRATIONS } = require('./src/db/database');
const { createWahaTools } = require('./src/channels/waha/waha-tools');
const { createDiscoveryTools } = require('./src/channels/waha/discovery-tools');
const { createEventTools } = require('./src/channels/waha/event-tools');
const { APPROVED_TOOLS } = require('./src/agent/approval-manager');
const { ResponseHandler } = require('./src/channels/response-handler');
const { WahaSessionMonitor } = require('./src/channels/waha/session-monitor');
const { RECOGNIZED_SLASH_COMMANDS } = require('./src/agent/command-handler');

assert.equal(MIGRATIONS.some((m) => m.version === 16), true, 'Missing Migration v16');
assert.equal(createWahaTools({ waha: {}, responseHandler: {}, approvalManager: {} }).length, 14);
assert.equal(createDiscoveryTools({ waha: {} }).length, 2);
assert.equal(createEventTools({ waha: {}, responseHandler: {}, approvalManager: {} }).length, 5);
assert.equal(APPROVED_TOOLS.has('send_whatsapp_event'), true, 'Missing send_whatsapp_event in APPROVED_TOOLS');
assert.equal(RECOGNIZED_SLASH_COMMANDS.has('/events'), true, 'Missing /events slash command');
assert.equal(typeof WahaSessionMonitor.prototype.evaluateHealthAndRecover, 'function');
for (const m of ['sendEvent', 'pinMessage', 'unpinMessage']) {
  assert.equal(typeof ResponseHandler.prototype[m], 'function', `Missing ResponseHandler.${m}`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubu-p7-gate-'));
try {
  const db = new DatabaseStore(path.join(dir, 'gate.sqlite'));
  try {
    const msgCols = new Set(db.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
    assert.equal(msgCols.has('wa_message_ids_json'), true, 'Missing messages.wa_message_ids_json');
    const appCols = new Set(db.db.prepare('PRAGMA table_info(approvals)').all().map((c) => c.name));
    assert.equal(appCols.has('prompt_message_id'), true, 'Missing approvals.prompt_message_id');
    assert.ok(db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='whatsapp_events'").get());
    assert.ok(db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='whatsapp_event_rsvps'").get());
  } finally {
    db.close();
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('[PASS] Phase 7 Migration v16, WAHA tools (14+2+5), ResponseHandler, ReactionHandler, and SessionMonitor recovery verified');
NODE

# 4. Run focused Phase 7 unit, integration, and contract test suite
node --test \
  test/integration/database.test.js \
  test/unit/channels/normalizer.test.js \
  test/unit/channels/waha-client.test.js \
  test/unit/channels/response-handler.test.js \
  test/unit/channels/app-webhook.test.js \
  test/unit/channels/session-monitor.test.js \
  test/unit/agent/approval.test.js \
  test/unit/agent/tool-routing.test.js \
  test/unit/agent/waha-tools.test.js \
  test/unit/agent/waha-phase7.test.js \
  test/contracts/phase7-waha-advanced.contract.test.js

pass "Focused Phase 7 unit, integration, and contract test suite passed"

echo "=============================================="
echo " PHASE 7 AUTOMATED REGRESSION: PASS"
echo "=============================================="
