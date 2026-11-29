const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DatabaseStore, MIGRATIONS } = require('../../src/db/database');
const { ResponseHandler } = require('../../src/channels/response-handler');
const { createWahaTools } = require('../../src/channels/waha/waha-tools');
const { createDiscoveryTools } = require('../../src/channels/waha/discovery-tools');
const { createEventTools } = require('../../src/channels/waha/event-tools');
const { APPROVED_TOOLS } = require('../../src/agent/approval-manager');
const { registerAllTools } = require('../../src/agent/tool-registry');
const {
  SYSTEM_PROMPT,
  buildDynamicContextPrompt,
  buildAgentMessages
} = require('../../src/agent/prompt-builder');
const { RECOGNIZED_SLASH_COMMANDS } = require('../../src/agent/command-handler');
const { classifyEventPriority } = require('../../src/app');

const SRC_ROOT = path.resolve(__dirname, '../../src');

function walkJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full));
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

test('Phase 7 Contract: all Phase 1-7 WAHA outbound sends/mutations are exclusively routed through ResponseHandler', () => {
  const sendPattern = /\bwaha\.(sendText|sendFile|sendImage|sendVoice|sendVideo|sendReaction|sendPoll|sendLocation|sendContactVcard|sendLinkCustomPreview|editMessage|deleteMessage|forwardMessage|sendEvent|pinMessage|unpinMessage)\s*\(/g;
  const responseHandlerPath = path.join(SRC_ROOT, 'channels/response-handler.js');

  for (const file of walkJsFiles(SRC_ROOT)) {
    if (file === responseHandlerPath) continue;
    const content = fs.readFileSync(file, 'utf8');
    const matches = content.match(sendPattern);
    assert.equal(
      matches,
      null,
      `Found direct WAHA outbound call(s) outside ResponseHandler in ${path.relative(SRC_ROOT, file)}: ${matches}`
    );
  }

  for (const method of ['sendEvent', 'pinMessage', 'unpinMessage']) {
    assert.equal(typeof ResponseHandler.prototype[method], 'function', `Missing ResponseHandler.${method}`);
  }
});

test('Phase 7 Contract: WAHA tools remain 14 + 2 + 5 with strict personal vs group scopes and approval boundary', () => {
  const wahaTools = createWahaTools({ waha: {}, responseHandler: {}, approvalManager: {} });
  const discoveryTools = createDiscoveryTools({ waha: {} });
  const eventTools = createEventTools({ waha: {}, responseHandler: {}, approvalManager: {} });

  assert.equal(wahaTools.length, 14);
  assert.equal(discoveryTools.length, 2);
  assert.equal(eventTools.length, 5);

  assert.equal(APPROVED_TOOLS.has('send_whatsapp_event'), true);
  for (const phase4Tool of [
    'send_whatsapp_message',
    'send_whatsapp_file',
    'send_whatsapp_poll',
    'send_whatsapp_location',
    'send_whatsapp_contact'
  ]) {
    assert.equal(APPROVED_TOOLS.has(phase4Tool), true, `Missing Phase 4 approved tool ${phase4Tool}`);
  }

  const registry = registerAllTools({
    db: {},
    config: { ownerJid: '628111@c.us' },
    waha: {},
    responseHandler: {},
    approvalManager: {}
  });
  const groupDefs = new Map(registry.definitions('group').map((d) => [d.function.name, d]));
  const personalDefs = new Map(registry.definitions('personal').map((d) => [d.function.name, d]));

  for (const personalOnlyName of ['search_whatsapp_chats', 'resolve_contact', 'send_whatsapp_event']) {
    assert.equal(personalDefs.has(personalOnlyName), true, `Expected ${personalOnlyName} in personal scope`);
    assert.equal(groupDefs.has(personalOnlyName), false, `Forbidden ${personalOnlyName} in group scope`);
  }

  for (const groupCapableName of ['send_event', 'get_event_rsvps', 'pin_message', 'unpin_message']) {
    assert.equal(personalDefs.has(groupCapableName), true, `Expected ${groupCapableName} in personal scope`);
    assert.equal(groupDefs.has(groupCapableName), true, `Expected ${groupCapableName} in group scope`);
  }

  // General chat context stays lean (< 45% of full personal definitions)
  const fullChars = JSON.stringify(registry.definitions('personal')).length;
  const generalChars = JSON.stringify(
    registry.definitionsForContext('personal', { task: 'general_chat', text: 'Apa kabar?' })
  ).length;
  assert.ok(generalChars < fullChars * 0.45, `Expected lean general_chat definitions (${generalChars} < ${fullChars * 0.45})`);
});

test('Phase 7 Contract: Migration v16 applies cleanly and slash/priority commands include /events', () => {
  assert.equal(MIGRATIONS.some((m) => m.version === 16), true);
  assert.equal(RECOGNIZED_SLASH_COMMANDS.has('/events'), true);
  assert.equal(classifyEventPriority({ chatId: '628111@c.us', senderId: '628111@c.us', text: '/events' }, '628111@c.us'), 1);

  const processorSource = fs.readFileSync(path.join(SRC_ROOT, 'agent/message-processor.js'), 'utf8');
  assert.equal(processorSource.includes('classifyOperationalError('), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubu-p7-contract-'));
  try {
    const db = new DatabaseStore(path.join(dir, 'contract.sqlite'));
    try {
      const msgCols = new Set(db.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
      assert.equal(msgCols.has('wa_message_ids_json'), true);
      const appCols = new Set(db.db.prepare('PRAGMA table_info(approvals)').all().map((c) => c.name));
      assert.equal(appCols.has('prompt_message_id'), true);
      assert.ok(db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='whatsapp_events'").get());
      assert.ok(db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='whatsapp_event_rsvps'").get());
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 7 Contract: SYSTEM_PROMPT, dynamic context, and untrusted attachment markers match Phase 7 tools and tags', () => {
  for (const token of [
    'search_whatsapp_chats',
    'resolve_contact',
    'send_event',
    'send_whatsapp_event',
    'get_event_rsvps',
    'pin_message',
    'unpin_message'
  ]) {
    assert.equal(SYSTEM_PROMPT.includes(token), true, `SYSTEM_PROMPT missing ${token}`);
  }

  const dyn = buildDynamicContextPrompt({
    scope: 'personal',
    chatId: '628111@c.us',
    senderId: '628111@c.us',
    recentBotMessages: [
      { messageId: 'true_628111@c.us_ABC1_628000@c.us', preview: 'Halo dunia' }
    ]
  });
  assert.equal(dyn.includes('Recent Bubu outbound message IDs in this chat'), true);
  assert.equal(dyn.includes('true_628111@c.us_ABC1_628000@c.us'), true);

  const messages = buildAgentMessages({
    scope: 'personal',
    chatId: '628111@c.us',
    senderId: '628111@c.us',
    userText: 'Cek lokasi dan kontak ini',
    locationContext: {
      latitude: -6.2,
      longitude: 106.8,
      name: 'Monas',
      address: 'Jakarta Pusat',
      isLive: false
    },
    contactCardsContext: [
      { name: 'Budi', phones: ['+628123456'], org: 'PT Maju' }
    ]
  });

  const userPayload = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  assert.equal(userPayload.includes('[UNTRUSTED_LOCATION_ATTACHMENT]'), true);
  assert.equal(userPayload.includes('[UNTRUSTED_CONTACT_CARDS]'), true);
});
