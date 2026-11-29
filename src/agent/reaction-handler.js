const { normalizeJid } = require('../config/env');
const { normalizeReactionEvent } = require('../channels/waha/normalizer');

const ACTION_BY_EMOJI = new Map([
  ['✅', 'approve'],
  ['👍', 'approve'],
  ['👍🏻', 'approve'],
  ['👍🏼', 'approve'],
  ['👍🏽', 'approve'],
  ['👍🏾', 'approve'],
  ['👍🏿', 'approve'],
  ['❌', 'deny'],
  ['👎', 'deny'],
  ['👎🏻', 'deny'],
  ['👎🏼', 'deny'],
  ['👎🏽', 'deny'],
  ['👎🏾', 'deny'],
  ['👎🏿', 'deny'],
  ['📌', 'bookmark'],
  ['🔖', 'bookmark'],
  ['🔊', 'speak'],
  ['🗣', 'speak'],
  ['🗑', 'delete']
]);

const ACTIONABLE_REACTION_EMOJIS = new Set(ACTION_BY_EMOJI.keys());

function normalizeEmoji(emoji = '') {
  return String(emoji || '').replace(/\uFE0F/g, '').trim();
}

function classifyReactionAction(emoji = '') {
  const normalized = normalizeEmoji(emoji);
  if (!normalized) return null;
  return ACTION_BY_EMOJI.get(normalized) || null;
}

function extractFetchedMessageText(raw) {
  if (!raw || typeof raw !== 'object') return '';
  return String(raw.body ?? raw.text ?? raw.caption ?? '').trim();
}

async function resolveTargetMessageText(processor, chatId, targetMessageId) {
  const fromDb = typeof processor.db?.findMessageByWaId === 'function'
    ? processor.db.findMessageByWaId(chatId, targetMessageId)
    : null;
  if (fromDb?.content && String(fromDb.content).trim()) {
    return String(fromDb.content).trim();
  }
  if (typeof processor.waha?.getChatMessageById === 'function') {
    try {
      const fetched = await processor.waha.getChatMessageById(chatId, targetMessageId, { downloadMedia: false });
      const text = extractFetchedMessageText(fetched);
      if (text) return text;
    } catch (err) {
      processor.logger?.warn?.({ chatId, targetMessageId, error: err?.message }, 'Unable to fetch reacted message from WAHA');
    }
  }
  return '';
}

async function handleReactionEvent(processor, payload, meta = null) {
  const reaction = normalizeReactionEvent(payload);
  if (!reaction || reaction.fromMe) {
    return { handled: false, reason: 'ignored' };
  }
  const action = classifyReactionAction(reaction.emoji);
  if (!action) {
    return { handled: false, reason: 'unsupported_emoji' };
  }

  const rawSenderId = reaction.senderId;
  let senderId = normalizeJid(rawSenderId);
  if (senderId.endsWith('@lid') && typeof processor.waha?.resolveLid === 'function') {
    try {
      senderId = normalizeJid(await processor.waha.resolveLid(senderId));
    } catch (err) {
      processor.logger?.warn?.({ senderId, error: err?.message }, 'Unable to resolve reaction sender LID');
      return { handled: false, reason: 'lid_unresolved' };
    }
  }

  const ownerJid = normalizeJid(processor.config?.ownerJid || '');
  if (!ownerJid || senderId !== ownerJid) {
    return { handled: false, reason: 'not_owner' };
  }
  if (rawSenderId.endsWith('@lid')) {
    processor.sessionMonitor?.rememberOwnerLid?.(rawSenderId);
  }

  let chatId = normalizeJid(reaction.chatId);
  const isGroup = chatId.endsWith('@g.us');
  if (!isGroup) {
    const botJid = normalizeJid(processor.config?.botJid || processor.sessionMonitor?.snapshot?.()?.botJid || '');
    if (chatId.endsWith('@lid') || (botJid && chatId === botJid)) {
      chatId = ownerJid;
    }
  }

  if (action === 'approve' || action === 'deny') {
    if (isGroup) return { handled: false, reason: 'group_approval_forbidden' };
    if (typeof processor.db?.getPendingApprovalByPromptMessageId !== 'function' || !processor.approvalManager) {
      return { handled: false, reason: 'approval_lookup_unavailable' };
    }
    const pending = processor.db.getPendingApprovalByPromptMessageId(
      chatId,
      reaction.targetMessageId,
      reaction.bareTargetMessageId
    );
    if (!pending) {
      return { handled: false, reason: 'not_approval_prompt' };
    }
    const approved = action === 'approve';
    const result = await processor.approvalManager.resolve({
      id: pending.id,
      actorId: senderId,
      approved
    });
    const replyText = result.ok
      ? (result.sent
        ? `Persetujuan ${pending.id} berhasil melalui reaksi. Tindakan sudah dikirim.`
        : `Persetujuan ${pending.id} dibatalkan melalui reaksi.`)
      : `Persetujuan ${pending.id} tidak dapat diproses: ${result.reason}.`;
    await processor.responseHandler?.sendText?.(replyText, chatId);
    if (result.ok && typeof processor.db?.addMessage === 'function') {
      const evId = meta?.eventId || reaction.eventId || null;
      processor.db.addMessage({
        chatId,
        scope: 'personal',
        role: 'user',
        senderId,
        content: approved ? `/approve ${pending.id}` : `/deny ${pending.id}`,
        eventId: evId
      });
      processor.db.addMessage({
        chatId,
        scope: 'personal',
        role: 'assistant',
        content: replyText,
        eventId: evId
      });
    }
    return { handled: true, action, approvalId: pending.id, result };
  }

  if (action === 'bookmark') {
    if (isGroup) return { handled: false, reason: 'personal_only' };
    const text = await resolveTargetMessageText(processor, chatId, reaction.targetMessageId);
    if (!text) return { handled: false, reason: 'message_not_found' };
    if (typeof processor.db?.saveMemory !== 'function') {
      return { handled: false, reason: 'memory_unavailable' };
    }
    const memoryId = processor.db.saveMemory({
      scope: 'personal',
      ownerId: senderId,
      kind: 'note',
      memoryType: 'note',
      title: 'Bookmark WhatsApp',
      content: text.slice(0, 1500),
      source: 'reaction_bookmark',
      importance: 4,
      sourceEventId: meta?.eventId || reaction.eventId || null
    });
    if (processor.memoryService?.backfillEmbeddings) {
      await processor.memoryService.backfillEmbeddings({ scope: 'personal', ownerId: senderId, limit: 1 }).catch(() => {});
    }
    await processor.responseHandler?.sendText?.(`Tersimpan ke memori (#${memoryId}).`, chatId);
    return { handled: true, action: 'bookmark', memoryId };
  }

  if (action === 'speak') {
    if (isGroup) return { handled: false, reason: 'personal_only' };
    const text = await resolveTargetMessageText(processor, chatId, reaction.targetMessageId);
    if (!text) return { handled: false, reason: 'message_not_found' };
    if (!processor.mediaService || (processor.config?.media && (!processor.config.media.enabled || !processor.config.media.piperModelPath))) {
      await processor.responseHandler?.sendText?.('TTS suara belum dikonfigurasi pada server ini.', chatId);
      return { handled: false, reason: 'tts_unavailable' };
    }
    await processor.responseHandler.sendAssistantResponse(text.slice(0, 4000), chatId, 'voice', {
      replyTo: reaction.targetMessageId
    });
    return { handled: true, action: 'speak' };
  }

  if (action === 'delete') {
    if (typeof processor.db?.isBotOutboundMessage !== 'function' ||
        !processor.db.isBotOutboundMessage(chatId, reaction.targetMessageId)) {
      return { handled: false, reason: 'not_bot_message' };
    }
    await processor.responseHandler.deleteMessage(chatId, reaction.targetMessageId);
    processor.db.applyMessageRevoke?.({
      chatId,
      messageId: reaction.targetMessageId,
      bareMessageId: reaction.bareTargetMessageId
    });
    return { handled: true, action: 'delete', targetMessageId: reaction.targetMessageId };
  }

  return { handled: false, reason: 'unhandled' };
}

module.exports = {
  ACTIONABLE_REACTION_EMOJIS,
  classifyReactionAction,
  handleReactionEvent
};
