const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DatabaseStore } = require('../../../src/db/database');
const { ResponseHandler } = require('../../../src/channels/response-handler');
const { ApprovalManager } = require('../../../src/agent/approval-manager');
const { createWahaTools, assertSameChatMessageId } = require('../../../src/channels/waha/waha-tools');
const { createDiscoveryTools } = require('../../../src/channels/waha/discovery-tools');
const { createEventTools } = require('../../../src/channels/waha/event-tools');
const {
  classifyReactionAction,
  handleReactionEvent
} = require('../../../src/agent/reaction-handler');
const { MessageProcessor } = require('../../../src/agent/message-processor');
const { handleSlashCommand } = require('../../../src/agent/command-handler');

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubu-p7-unit-'));
  const db = new DatabaseStore(path.join(dir, 'test.sqlite'));
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeSilentLogger() {
  const noop = () => {};
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => makeSilentLogger()
  };
}

function findTool(tools, name) {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `Expected tool ${name} to exist`);
  return tool;
}

// =========================================================================
// 1. Stage 7B Discovery Tools (search_whatsapp_chats, resolve_contact)
// =========================================================================

test('search_whatsapp_chats enforces personal scope, merges overview+groups, filters, and handles overview fallback', async () => {
  const waha = {
    getChatsOverview: async () => ([
      {
        id: { _serialized: '628111111111@c.us' },
        name: 'Budi Kantor',
        unreadCount: 2,
        lastMessage: { body: 'Halo bro, besok meeting ya', timestamp: 1730000100 }
      },
      {
        id: 'status@broadcast',
        name: 'Status',
        unreadCount: 0
      },
      {
        id: '120363000001@g.us',
        name: '120363000001@g.us',
        isGroup: true,
        unreadCount: 5,
        lastMessage: { body: 'Agenda rilis', timestamp: 1730000200 }
      }
    ]),
    getGroups: async () => ([
      { id: '120363000001@g.us', subject: 'Tim Backend ID' },
      { id: '120363000002@g.us', subject: 'Keluarga Besar' }
    ])
  };
  const tools = createDiscoveryTools({ waha });
  const searchChats = findTool(tools, 'search_whatsapp_chats');

  await assert.rejects(
    () => searchChats.execute({ query: 'Budi' }, { scope: 'group' }),
    /hanya tersedia pada workspace personal/i
  );

  const allRes = await searchChats.execute({ type: 'all', limit: 10 }, { scope: 'personal' });
  assert.equal(allRes.untrusted, true);
  assert.equal(allRes.count, 3);
  assert.equal(allRes.chats.some((c) => c.chatId === 'status@broadcast'), false);
  const backendGroup = allRes.chats.find((c) => c.chatId === '120363000001@g.us');
  assert.equal(backendGroup.name, 'Tim Backend ID');
  assert.equal(backendGroup.isGroup, true);
  assert.equal(backendGroup.untrusted, true);

  const directRes = await searchChats.execute({ type: 'direct', query: 'budi' }, { scope: 'personal' });
  assert.equal(directRes.count, 1);
  assert.equal(directRes.chats[0].chatId, '628111111111@c.us');

  const failingOverviewWaha = {
    getChatsOverview: async () => {
      throw Object.assign(new Error('Not Found'), { statusCode: 404 });
    },
    getGroups: async () => [{ id: '120363999@g.us', subject: 'Grup Siaga' }]
  };
  const fallbackTool = findTool(createDiscoveryTools({ waha: failingOverviewWaha }), 'search_whatsapp_chats');
  const fallbackRes = await fallbackTool.execute({ type: 'all' }, { scope: 'personal' });
  assert.equal(fallbackRes.count, 1);
  assert.equal(fallbackRes.chats[0].chatId, '120363999@g.us');
  assert.equal(fallbackRes.chats[0].name, 'Grup Siaga');
});

test('resolve_contact enforces personal scope, deduplicates number check + contacts list, and handles contacts/all failure', async () => {
  const waha = {
    checkNumberStatus: async () => ({ numberExists: true, chatId: '628555000111@c.us' }),
    getContactInfo: async () => ({
      id: '628555000111@c.us',
      name: 'Siti Rahma',
      pushname: 'Siti',
      number: '628555000111'
    }),
    getContactsAll: async () => ([
      { id: '628555000111@c.us', name: 'Siti Rahma', pushname: 'Siti R', number: '628555000111' },
      { id: '628555000222@c.us', name: 'Andi Wijaya', pushname: 'Andi', number: '628555000222' },
      { id: '120363111@g.us', name: 'Ignored Group' }
    ])
  };
  const resolveContact = findTool(createDiscoveryTools({ waha }), 'resolve_contact');

  await assert.rejects(
    () => resolveContact.execute({ query: 'Siti' }, { scope: 'group' }),
    /hanya tersedia pada workspace personal/i
  );

  const byPhone = await resolveContact.execute({ query: '+62 855-5000-111' }, { scope: 'personal' });
  assert.equal(byPhone.untrusted, true);
  assert.equal(byPhone.count, 1);
  assert.equal(byPhone.contacts[0].contactId, '628555000111@c.us');
  assert.equal(byPhone.contacts[0].numberExists, true);

  const byName = await resolveContact.execute({ query: 'andi' }, { scope: 'personal' });
  assert.equal(byName.count, 1);
  assert.equal(byName.contacts[0].contactId, '628555000222@c.us');

  const partialWaha = {
    checkNumberStatus: async () => ({ numberExists: true, chatId: '628777888999@c.us' }),
    getContactInfo: async () => ({ id: '628777888999@c.us', pushname: 'Rina' }),
    getContactsAll: async () => {
      throw Object.assign(new Error('Not Implemented'), { statusCode: 501 });
    }
  };
  const fallbackResolve = findTool(createDiscoveryTools({ waha: partialWaha }), 'resolve_contact');
  const phoneOnly = await fallbackResolve.execute({ query: '628777888999' }, { scope: 'personal' });
  assert.equal(phoneOnly.count, 1);
  assert.equal(phoneOnly.contacts[0].pushName, 'Rina');
});

// =========================================================================
// 2. Stage 7C Event & Pin Tools (send_event, send_whatsapp_event, get_event_rsvps, pin/unpin)
// =========================================================================

test('event tools persist sent calendar events, summarize RSVPs safely, and guard cross-chat/group pin permissions', async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const sentEvents = [];
    const pinCalls = [];
    const unpinCalls = [];
    const waha = {
      sendEvent: async (chatId, eventPayload, options) => {
        sentEvents.push({ chatId, eventPayload, options });
        return { id: `true_${chatId}_EV100_628111@c.us` };
      },
      pinMessage: async (chatId, messageId, durationSeconds) => {
        pinCalls.push({ chatId, messageId, durationSeconds });
        return { ok: true };
      },
      unpinMessage: async (chatId, messageId) => {
        unpinCalls.push({ chatId, messageId });
        return { ok: true };
      }
    };
    const responseHandler = new ResponseHandler({ waha, logger: makeSilentLogger() });
    const approvalManager = new ApprovalManager({
      db,
      responseHandler,
      ownerJid: '628111000000@c.us',
      logger: makeSilentLogger()
    });
    const tools = createEventTools({
      waha,
      responseHandler,
      approvalManager,
      db,
      config: { ownerJid: '628111000000@c.us' }
    });

    const sendEvent = findTool(tools, 'send_event');
    const sendWhatsappEvent = findTool(tools, 'send_whatsapp_event');
    const getEventRsvps = findTool(tools, 'get_event_rsvps');
    const pinMessage = findTool(tools, 'pin_message');
    const unpinMessage = findTool(tools, 'unpin_message');

    const futureStart = new Date(Date.now() + 3600_000).toISOString();
    const futureEnd = new Date(Date.now() + 7200_000).toISOString();
    const earlierEnd = new Date(Date.now() + 1800_000).toISOString();

    await assert.rejects(
      () => sendEvent.execute({ name: 'Retro', startTime: new Date(Date.now() - 60_000).toISOString() }, {
        chatId: '628111000000@c.us',
        scope: 'personal'
      }),
      /masa depan/i
    );
    await assert.rejects(
      () => sendEvent.execute({ name: 'Retro', startTime: futureStart, endTime: earlierEnd }, {
        chatId: '628111000000@c.us',
        scope: 'personal'
      }),
      /lebih besar daripada startTime/i
    );
    assert.equal(sentEvents.length, 0);

    const groupChat = '120363999@g.us';
    const created = await sendEvent.execute({
      name: 'Sprint Review',
      startTime: futureStart,
      endTime: futureEnd,
      locationName: 'Google Meet',
      extraGuestsAllowed: true,
      replyToCurrent: true
    }, {
      chatId: groupChat,
      scope: 'group',
      incomingMessageId: `false_${groupChat}_REQ1_628222@c.us`
    });
    assert.equal(created.ok, true);
    assert.equal(created.messageId, `true_${groupChat}_EV100_628111@c.us`);
    assert.equal(sentEvents.length, 1);
    assert.equal(sentEvents[0].eventPayload.replyTo, `false_${groupChat}_REQ1_628222@c.us`);

    db.recordWhatsappEventRsvp({
      eventMessageId: created.messageId,
      chatId: groupChat,
      responderId: '628222000@c.us',
      response: 'GOING',
      extraGuestCount: 1
    });
    db.recordWhatsappEventRsvp({
      eventMessageId: created.messageId,
      chatId: groupChat,
      responderId: '628333000@c.us',
      response: 'NOT_GOING',
      extraGuestCount: 0
    });

    const rsvpReport = await getEventRsvps.execute({ eventMessageId: 'EV100' }, {
      chatId: groupChat,
      scope: 'group'
    });
    assert.equal(rsvpReport.found, true);
    assert.equal(rsvpReport.summary.going, 1);
    assert.equal(rsvpReport.summary.notGoing, 1);
    assert.equal(rsvpReport.summary.totalExtraGuests, 1);
    assert.equal(rsvpReport.rsvps.length, 2);

    const otherGroupView = await getEventRsvps.execute({ eventMessageId: created.messageId }, {
      chatId: '120363888@g.us',
      scope: 'group'
    });
    assert.equal(otherGroupView.found, false);

    // send_whatsapp_event requires personal scope + queues approval
    await assert.rejects(
      () => sendWhatsappEvent.execute({
        targetId: groupChat,
        name: 'Sync',
        startTime: futureStart
      }, { chatId: groupChat, scope: 'group' }),
      /hanya tersedia pada workspace personal/i
    );

    const approvalRes = await sendWhatsappEvent.execute({
      targetId: '628999000111@c.us',
      name: '1-on-1',
      startTime: futureStart
    }, {
      chatId: '628111000000@c.us',
      scope: 'personal',
      requesterId: '628111000000@c.us',
      taskId: null
    });
    assert.equal(approvalRes.pendingApproval, true);
    assert.ok(approvalRes.approvalId);

    // Pin & unpin with 4-part GOWS group ID + owner checks
    const groupMsgId = `true_${groupChat}_3EB0PIN99_628111000000@c.us`;
    const foreignMsgId = 'true_120363888@g.us_3EB0OTHER_628111000000@c.us';

    await assert.rejects(
      () => pinMessage.execute({ messageId: groupMsgId }, {
        chatId: groupChat,
        scope: 'group',
        requesterId: '628222000@c.us'
      }),
      /Hanya pemilik Bubu/
    );
    await assert.rejects(
      () => pinMessage.execute({ messageId: foreignMsgId }, {
        chatId: groupChat,
        scope: 'group',
        requesterId: '628111000000@c.us'
      }),
      /different WhatsApp chat/i
    );

    const pinRes = await pinMessage.execute({ messageId: groupMsgId, durationHours: 24 }, {
      chatId: groupChat,
      scope: 'group',
      requesterId: '628111000000@c.us'
    });
    assert.equal(pinRes.pinned, true);
    assert.equal(pinRes.durationSeconds, 86400);
    assert.deepEqual(pinCalls[0], { chatId: groupChat, messageId: groupMsgId, durationSeconds: 86400 });

    const unpinRes = await unpinMessage.execute({ messageId: groupMsgId }, {
      chatId: groupChat,
      scope: 'group',
      requesterId: '628111000000@c.us'
    });
    assert.equal(unpinRes.unpinned, true);
    assert.deepEqual(unpinCalls[0], { chatId: groupChat, messageId: groupMsgId });
  } finally {
    cleanup();
  }
});

// =========================================================================
// 3. Stage 7A waha-tools Enhancements (4-part GOWS IDs & group participant names)
// =========================================================================

test('waha-tools accepts 4-part GOWS group IDs, blocks non-bot edits/deletes, and enriches group participant names', async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const groupChat = '120363777@g.us';
    const botGroupMsgId = `true_${groupChat}_3EB0BOT1_628000999@c.us`;
    const userGroupMsgId = `false_${groupChat}_3EB0USR1_628222111@c.us`;
    db.addGroupPassiveMessage({
      chatId: groupChat,
      senderId: 'Budi DB (628222111@c.us)',
      messageId: 'm-passive-1',
      content: 'Halo tim'
    });
    db.addMessage({
      chatId: groupChat,
      scope: 'group',
      role: 'user',
      senderId: '628222111@c.us',
      content: 'Halo tim'
    });
    db.addMessage({
      chatId: groupChat,
      scope: 'group',
      role: 'assistant',
      content: 'Siap Budi',
      waMessageId: botGroupMsgId
    });

    assert.equal(assertSameChatMessageId(botGroupMsgId, groupChat), botGroupMsgId);
    assert.throws(
      () => assertSameChatMessageId('true_120363999@g.us_ABC_628@c.us', groupChat),
      /different WhatsApp chat/i
    );

    const edited = [];
    const deleted = [];
    const contacted = [];
    const waha = {
      sendReaction: async () => ({ ok: true }),
      editMessage: async (chatId, msgId, text) => {
        edited.push({ chatId, msgId, text });
        return { ok: true };
      },
      deleteMessage: async (chatId, msgId) => {
        deleted.push({ chatId, msgId });
        return { ok: true };
      },
      getGroupInfo: async () => ({
        id: groupChat,
        subject: 'Grup Dev',
        participants: [
          { id: '628222111@c.us', role: 'participant' },
          { id: '628333444@c.us', role: 'admin' }
        ]
      }),
      getContactInfo: async (jid) => {
        contacted.push(jid);
        return { id: jid, pushname: 'Admin WAHA', name: 'Sari Admin' };
      }
    };
    const responseHandler = new ResponseHandler({ waha, logger: makeSilentLogger() });
    const tools = createWahaTools({
      waha,
      responseHandler,
      approvalManager: { create: async () => ({}) },
      db,
      config: { ownerJid: '628111000@c.us' }
    });

    const editBot = findTool(tools, 'edit_bot_message');
    const deleteBot = findTool(tools, 'delete_bot_message');
    const groupInfoTool = findTool(tools, 'get_group_info');

    await assert.rejects(
      () => editBot.execute({ messageId: userGroupMsgId, text: 'hijack' }, { chatId: groupChat, scope: 'group' }),
      /only edit its own outbound messages/i
    );
    await editBot.execute({ messageId: botGroupMsgId, text: 'Revisi siap' }, { chatId: groupChat, scope: 'group' });
    assert.equal(edited.length, 1);
    assert.equal(edited[0].msgId, botGroupMsgId);

    await deleteBot.execute({ messageId: botGroupMsgId }, { chatId: groupChat, scope: 'group' });
    assert.equal(deleted.length, 1);

    const groupInfo = await groupInfoTool.execute({}, { chatId: groupChat, scope: 'group' });
    const budi = groupInfo.participants.find((p) => p.id === '628222111@c.us');
    const sari = groupInfo.participants.find((p) => p.id === '628333444@c.us');
    assert.equal(budi.name, 'Budi DB');
    assert.equal(sari.name, 'Sari Admin');
    assert.deepEqual(contacted, ['628333444@c.us']);
  } finally {
    cleanup();
  }
});

// =========================================================================
// 4. Stage 7B ReactionHandler
// =========================================================================

test('classifyReactionAction and handleReactionEvent process approve/deny/bookmark/speak/delete and reject non-owners', async () => {
  assert.equal(classifyReactionAction('✅'), 'approve');
  assert.equal(classifyReactionAction('👍🏻'), 'approve');
  assert.equal(classifyReactionAction('❌'), 'deny');
  assert.equal(classifyReactionAction('👎'), 'deny');
  assert.equal(classifyReactionAction('📌'), 'bookmark');
  assert.equal(classifyReactionAction('🔖'), 'bookmark');
  assert.equal(classifyReactionAction('🔊'), 'speak');
  assert.equal(classifyReactionAction('🗣️'), 'speak');
  assert.equal(classifyReactionAction('🗑️'), 'delete');
  assert.equal(classifyReactionAction('😂'), null);

  const { db, cleanup } = makeTempDb();
  try {
    const ownerJid = '628111000000@c.us';
    const sentTexts = [];
    const spoken = [];
    const deleted = [];
    const fakeWaha = {
      resolveLid: async (lid) => (lid === '99887766@lid' ? ownerJid : lid),
      getChatMessageById: async (_chatId, msgId) => ({
        id: msgId,
        body: 'Catatan penting dari arsitektur Phase 7'
      }),
      sendText: async (text, chatId, options) => {
        sentTexts.push({ chatId, text, options });
        return { id: `true_${chatId}_ACK_628@c.us` };
      },
      deleteMessage: async (chatId, msgId) => {
        deleted.push({ chatId, msgId });
        return { ok: true };
      }
    };
    const responseHandler = new ResponseHandler({ waha: fakeWaha, logger: makeSilentLogger() });
    responseHandler.sendAssistantResponse = async (text, chatId, mode, opts) => {
      spoken.push({ text, chatId, mode, opts });
      return { sent: true, mode };
    };
    const approvalManager = new ApprovalManager({
      db,
      responseHandler,
      ownerJid,
      logger: makeSilentLogger()
    });
    approvalManager.resolve = async ({ id, approved }) => ({
      ok: true,
      id,
      status: approved ? 'approved' : 'denied',
      sent: approved
    });

    const processor = {
      config: { ownerJid, media: { enabled: true, piperModelPath: '/tmp/voice.onnx' } },
      db,
      waha: fakeWaha,
      approvalManager,
      responseHandler,
      mediaService: { synthesizeVoice: async () => '/tmp/a.ogg' },
      memoryService: { backfillEmbeddings: async () => {} },
      sessionMonitor: { rememberOwnerLid: () => {}, snapshot: () => ({ botJid: '628000000@c.us' }) },
      logger: makeSilentLogger()
    };

    // Approve & Deny linked pending approvals (with @lid sender resolution)
    const app1Id = 'app-p7-1';
    db.createApproval({
      id: app1Id,
      taskId: null,
      chatId: ownerJid,
      requesterId: ownerJid,
      toolName: 'send_whatsapp_message',
      arguments: { targetId: '628222@c.us', message: 'Hai' },
      expiresAt: new Date(Date.now() + 300_000).toISOString()
    });
    db.setApprovalPromptMessageId(app1Id, `true_${ownerJid}_PROMPT1_628@c.us`);

    const app2Id = 'app-p7-2';
    db.createApproval({
      id: app2Id,
      taskId: null,
      chatId: ownerJid,
      requesterId: ownerJid,
      toolName: 'send_whatsapp_message',
      arguments: { targetId: '628222@c.us', message: 'Hai 2' },
      expiresAt: new Date(Date.now() + 300_000).toISOString()
    });
    db.setApprovalPromptMessageId(app2Id, `true_${ownerJid}_PROMPT2_628@c.us`);

    const nonOwner = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_non_owner',
        from: '628999999@c.us',
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '✅', messageId: `true_${ownerJid}_PROMPT1_628@c.us` }
      }
    });
    assert.deepEqual(nonOwner, { handled: false, reason: 'not_owner' });

    const approvedRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_app',
        from: '99887766@lid',
        chatId: '99887766@lid',
        fromMe: false,
        reaction: { text: '✅', messageId: 'PROMPT1' }
      }
    });
    assert.equal(approvedRes.handled, true);
    assert.equal(approvedRes.action, 'approve');
    assert.equal(approvedRes.approvalId, app1Id);

    const deniedRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_den',
        from: ownerJid,
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '❌', messageId: `true_${ownerJid}_PROMPT2_628@c.us` }
      }
    });
    assert.equal(deniedRes.handled, true);
    assert.equal(deniedRes.action, 'deny');
    assert.equal(deniedRes.approvalId, app2Id);

    const nonApprovalRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_other',
        from: ownerJid,
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '✅', messageId: 'RANDOM_MSG' }
      }
    });
    assert.deepEqual(nonApprovalRes, { handled: false, reason: 'not_approval_prompt' });

    // Bookmark -> saves memory
    const bookmarkRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_bm',
        from: ownerJid,
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '📌', messageId: 'REMOTE_NOTE_1' }
      }
    });
    assert.equal(bookmarkRes.handled, true);
    assert.equal(bookmarkRes.action, 'bookmark');
    assert.ok(bookmarkRes.memoryId > 0);
    assert.equal(sentTexts.some((s) => s.text.includes('Tersimpan ke memori')), true);

    // Speak -> triggers TTS voice reply
    const speakRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_spk',
        from: ownerJid,
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '🔊', messageId: `true_${ownerJid}_TTS_1` }
      }
    });
    assert.equal(speakRes.handled, true);
    assert.equal(speakRes.action, 'speak');
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].mode, 'voice');
    assert.equal(spoken[0].text, 'Catatan penting dari arsitektur Phase 7');

    // Delete -> only deletes bot outbound message
    const userMsgId = `false_${ownerJid}_USER1`;
    const botMsgId = `true_${ownerJid}_BOT1`;
    db.addMessage({ chatId: ownerJid, scope: 'personal', role: 'user', senderId: ownerJid, content: 'User hi', waMessageId: userMsgId });
    db.addMessage({ chatId: ownerJid, scope: 'personal', role: 'assistant', content: 'Bot reply', waMessageId: botMsgId });

    const delUserRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_del_u',
        from: ownerJid,
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '🗑️', messageId: userMsgId }
      }
    });
    assert.deepEqual(delUserRes, { handled: false, reason: 'not_bot_message' });

    const delBotRes = await handleReactionEvent(processor, {
      event: 'message.reaction',
      payload: {
        id: 'ev_del_b',
        from: ownerJid,
        chatId: ownerJid,
        fromMe: false,
        reaction: { text: '🗑️', messageId: botMsgId }
      }
    });
    assert.equal(delBotRes.handled, true);
    assert.equal(delBotRes.action, 'delete');
    assert.equal(deleted.length, 1);
    assert.equal(db.findMessageByWaId(ownerJid, botMsgId).content, '[Pesan dihapus pengirim]');
  } finally {
    cleanup();
  }
});

// =========================================================================
// 5. Stage 7A/7B/7C MessageProcessor & /events Slash Command
// =========================================================================

test('MessageProcessor handles call.received auto-reject + cooldown, inbound location/vcard/poll/event, quoted fallback, and recentBotMessages/prompt linking', async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const ownerJid = '628111000000@c.us';
    const rejectedCalls = [];
    const sentTexts = [];
    const agentRuns = [];

    const makeWaha = () => ({
      rejectCall: async (from, callId) => {
        rejectedCalls.push({ from, callId });
        return { ok: true };
      },
      sendText: async (text, chatId, options) => {
        sentTexts.push({ chatId, text, options });
        return { id: `true_${chatId}_OUT_${sentTexts.length}_${ownerJid}` };
      },
      getChatMessageById: async (_chatId, msgId) => {
        if (msgId.includes('EXPIRED')) {
          const err = new Error('Gone');
          err.status = 410;
          throw err;
        }
        return {
          id: msgId,
          hasMedia: true,
          media: { url: 'http://127.0.0.1:3000/api/files/recovered.jpg', mimetype: 'image/jpeg' }
        };
      },
      resolveLid: async (lid) => (lid === '123456@lid' ? ownerJid : lid),
      sendSeen: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {}
    });

    const waha = makeWaha();
    const responseHandler = new ResponseHandler({ waha, logger: makeSilentLogger() });
    const approvalManager = new ApprovalManager({ db, responseHandler, ownerJid, logger: makeSilentLogger() });
    const sessionMonitor = {
      snapshot: () => ({
        botJid: '628000000000@c.us',
        status: 'WORKING',
        degradedSince: Date.now() - 125_000,
        restartAttempts: 1
      }),
      isKnownOwnerLid: () => false,
      rememberOwnerLid: () => {},
      markOutboundDelivery: () => {}
    };

    let taskSeq = 0;
    const makeProcessor = (autoRejectCalls) => new MessageProcessor({
      config: {
        ownerJid,
        botJid: '628000000000@c.us',
        botName: 'Bubu',
        groupPolicy: 'all',
        groupRequireMention: true,
        groupMediaRequireMention: true,
        groupPassiveHistory: true,
        groupPassiveBufferSize: 40,
        maxContextMessages: 12,
        timezone: 'Asia/Jakarta',
        waha: {
          baseUrl: 'http://127.0.0.1:3000',
          autoRejectCalls,
          callRejectMessage: 'Maaf ya, Bubu tidak bisa menerima panggilan.',
          callReplyCooldownMs: 300_000
        },
        agent: {
          enabled: true,
          messageRateLimit: 50,
          messageRateWindowMs: 60_000
        },
        media: { enabled: false, voiceReplyDefault: false },
        documents: { enabled: false, maxExtractChars: 30000 }
      },
      db,
      waha,
      responseHandler,
      approvalManager,
      sessionMonitor,
      agent: {
        run: async (input) => {
          agentRuns.push(input);
          taskSeq += 1;
          const taskId = `p7-task-${taskSeq}`;
          const replyText = 'Siap diproses bagian 1\n\nSiap diproses bagian 2';
          db.createTask({
            id: taskId,
            chatId: input.chatId,
            requesterId: input.requesterId,
            scope: input.scope,
            requestText: input.text
          });
          db.queueTaskResponse(taskId, replyText);
          return {
            taskId,
            text: replyText,
            awaitingApproval: false,
            modelUsed: 'test-model',
            toolCallsCount: 0,
            toolGroupsUsed: [],
            totalLatencyMs: 5,
            stepsUsed: 1
          };
        }
      },
      logger: makeSilentLogger()
    });

    // Disabled by default
    const procOff = makeProcessor(false);
    await procOff.handleCallEvent({ event: 'call.received', payload: { from: '628222111@c.us', id: 'CALL_OFF', isGroup: false } });
    assert.equal(rejectedCalls.length, 0);
    assert.equal(sentTexts.length, 0);

    // Enabled: rejects calls, applies cooldown to auto-reply, skips reply on group call
    const procOn = makeProcessor(true);
    await procOn.handleCallEvent({ event: 'call.received', payload: { from: '628222111@c.us', id: 'CALL_1', isGroup: false } });
    assert.equal(rejectedCalls.length, 1);
    assert.equal(sentTexts.length, 1);

    await procOn.handleCallEvent({ event: 'call.received', payload: { from: '628222111@c.us', id: 'CALL_2', isGroup: false } });
    assert.equal(rejectedCalls.length, 2);
    assert.equal(sentTexts.length, 1);

    await procOn.handleCallEvent({ event: 'call.received', payload: { from: '628333111@c.us', id: 'CALL_GRP', isGroup: true, chatId: '120363555@g.us' } });
    assert.equal(rejectedCalls.length, 3);
    assert.equal(sentTexts.length, 1);

    // Group passive pollCreation & eventCreation saved passively without LLM
    await procOn.process({
      event: 'message',
      payload: {
        id: 'false_120363555@g.us_POLL1_628222111@c.us',
        from: '120363555@g.us',
        participant: '628222111@c.us',
        fromMe: false,
        _data: {
          Info: { PushName: 'Budi' },
          Message: {
            pollCreationMessage: {
              name: 'Makan siang di mana?',
              options: [{ optionName: 'Padang' }, { optionName: 'Sate' }]
            }
          }
        }
      }
    }, { eventId: 'evt_poll_grp' });
    assert.equal(agentRuns.length, 0);
    assert.equal(
      db.db.prepare('SELECT question FROM polls WHERE chat_id=?').get('120363555@g.us')?.question,
      'Makan siang di mana?'
    );

    await procOn.process({
      event: 'message',
      payload: {
        id: 'false_120363555@g.us_EVT1_628222111@c.us',
        from: '120363555@g.us',
        participant: '628222111@c.us',
        fromMe: false,
        _data: {
          Message: {
            eventMessage: {
              name: 'Release v7',
              startTime: 1893456000,
              location: { name: 'Zoom' }
            }
          }
        }
      }
    }, { eventId: 'evt_event_grp' });
    assert.equal(agentRuns.length, 0);
    assert.ok(db.getWhatsappEventRsvps({ eventMessageId: 'EVT1', chatId: '120363555@g.us', scope: 'group' }).found);

    // Seed bot history then send DM location + quoted media fallback
    db.addMessage({
      chatId: ownerJid,
      scope: 'personal',
      role: 'assistant',
      content: 'Jawaban sebelumnya',
      waMessageId: `true_${ownerJid}_PREV1_${ownerJid}`
    });

    await procOn.process({
      event: 'message',
      payload: {
        id: `false_${ownerJid}_LOC1_${ownerJid}`,
        from: ownerJid,
        fromMe: false,
        location: { latitude: -6.2, longitude: 106.8, name: 'Monas', address: 'Jakarta' },
        replyTo: { id: `false_${ownerJid}_Q1_${ownerJid}`, body: 'Foto ini', hasMedia: true }
      }
    }, { eventId: 'evt_dm_loc' });

    assert.equal(agentRuns.length, 1);
    assert.equal(agentRuns[0].locationContext.latitude, -6.2);
    assert.equal(agentRuns[0].quoteContext.media.url, 'http://127.0.0.1:3000/api/files/recovered.jpg');
    assert.ok(Array.isArray(agentRuns[0].recentBotMessages));
    assert.ok(agentRuns[0].recentBotMessages.some((m) => m.messageId === `true_${ownerJid}_PREV1_${ownerJid}`));

    // DM vCard + expired quoted media (410) + multi-chunk wa_message_ids_json + approval prompt link
    responseHandler.sendAssistantResponse = async (_text, chatId) => ({
      sent: true,
      mode: 'text',
      messageId: `true_${chatId}_CHUNK1_${ownerJid}`,
      messageIds: [`true_${chatId}_CHUNK1_${ownerJid}`, `true_${chatId}_CHUNK2_${ownerJid}`]
    });
    const pendingAppId = 'app-p7-link-1';
    db.createApproval({
      id: pendingAppId,
      taskId: null,
      chatId: ownerJid,
      requesterId: ownerJid,
      toolName: 'send_whatsapp_event',
      arguments: { targetId: '628999@c.us', name: 'Demo', startTime: 1893456000 },
      expiresAt: new Date(Date.now() + 300_000).toISOString()
    });
    const procApproval = new MessageProcessor({
      config: {
        ownerJid,
        botJid: '628000000000@c.us',
        botName: 'Bubu',
        groupPolicy: 'none',
        maxContextMessages: 12,
        waha: { baseUrl: 'http://127.0.0.1:3000' },
        agent: { enabled: true, messageRateLimit: 50, messageRateWindowMs: 60_000 },
        media: { enabled: false, voiceReplyDefault: false },
        documents: { enabled: false, maxExtractChars: 30000 }
      },
      db,
      waha,
      responseHandler,
      approvalManager,
      sessionMonitor,
      agent: {
        run: async (input) => {
          agentRuns.push(input);
          taskSeq += 1;
          const taskId = `p7-task-${taskSeq}`;
          const replyText = `Konfirmasi diperlukan ${pendingAppId}`;
          db.createTask({
            id: taskId,
            chatId: input.chatId,
            requesterId: input.requesterId,
            scope: input.scope,
            requestText: input.text
          });
          db.queueTaskResponse(taskId, replyText);
          return {
            taskId,
            text: replyText,
            awaitingApproval: true,
            approvalId: pendingAppId,
            modelUsed: 'test-model',
            toolCallsCount: 1,
            toolGroupsUsed: ['waha'],
            totalLatencyMs: 5,
            stepsUsed: 1
          };
        }
      },
      logger: makeSilentLogger()
    });

    await procApproval.process({
      event: 'message',
      payload: {
        id: `false_${ownerJid}_VC1_${ownerJid}`,
        from: ownerJid,
        fromMe: false,
        vCards: ['BEGIN:VCARD\nVERSION:3.0\nFN:Sari Dewi\nTEL;TYPE=CELL:+6281999888\nEND:VCARD'],
        replyTo: { id: `false_${ownerJid}_EXPIRED_${ownerJid}`, body: 'Expired photo', hasMedia: true }
      }
    }, { eventId: 'evt_dm_vcard' });

    const lastRun = agentRuns[agentRuns.length - 1];
    assert.equal(lastRun.contactCardsContext[0].displayName, 'Sari Dewi');
    assert.equal(lastRun.quoteContext.mediaExpired, true);
    const linkedApproval = db.getPendingApprovalByPromptMessageId(ownerJid, `true_${ownerJid}_CHUNK1_${ownerJid}`, 'CHUNK1');
    assert.equal(linkedApproval?.id, pendingAppId);
    assert.ok(db.findMessageByWaId(ownerJid, `true_${ownerJid}_CHUNK2_${ownerJid}`));

    // /events slash command
    const cmdTexts = [];
    const cmdProcessor = {
      config: { ownerJid, botName: 'Bubu', appTimezone: 'Asia/Jakarta', model: 'gpt-test', provider: { baseUrl: 'https://example.invalid', model: 'gpt-test' } },
      db,
      waha,
      responseHandler: {
        sendText: async (text, chatId) => {
          cmdTexts.push({ chatId, text });
          return { sent: true };
        }
      },
      approvalManager,
      sessionMonitor,
      logger: makeSilentLogger()
    };
    const evHandled = await handleSlashCommand(cmdProcessor, {
      text: '/events',
      msg: { chatId: '120363555@g.us' },
      senderId: ownerJid,
      owner: true,
      isGroup: true,
      scope: 'group',
      eventId: 'cmd_ev'
    });
    assert.equal(evHandled, true);
    assert.match(cmdTexts[0].text, /Release v7/);
  } finally {
    cleanup();
  }
});
