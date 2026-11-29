const { extractBareMessageId } = require('../../channels/waha/normalizer');

function parseWaMessageIdsJson(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((id) => String(id || '').trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function rowMatchesWaMessageId(row, cleanId, bareId) {
  if (!row) return false;
  const primary = String(row.wa_message_id || row.message_id || '').trim();
  if (primary) {
    if (primary === cleanId || (bareId && (primary === bareId || extractBareMessageId(primary) === bareId))) {
      return true;
    }
  }
  const list = parseWaMessageIdsJson(row.wa_message_ids_json);
  return list.some((entry) => entry === cleanId || (bareId && (entry === bareId || extractBareMessageId(entry) === bareId)));
}

const chatRepository = {
  addMessage({ chatId, scope, role, senderId = null, content, eventId = null, waMessageId = null, waMessageIds = null }) {
    const cleanIds = Array.isArray(waMessageIds)
      ? [...new Set(waMessageIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : [];
    const primaryWaId = String(waMessageId || cleanIds[0] || '').trim() || null;
    const idsJson = cleanIds.length > 0 ? JSON.stringify(cleanIds) : null;
    const result = this.db.prepare(`INSERT OR IGNORE INTO messages(chat_id,scope,role,sender_id,content,event_id,wa_message_id,wa_message_ids_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(chatId, scope, role, senderId, content, eventId, primaryWaId, idsJson, new Date().toISOString());
    return result.changes === 1;
  },

  isBotOutboundMessage(chatId, waMessageId) {
    const id = String(waMessageId || '').trim();
    if (!chatId || !id) return false;
    const exact = this.db.prepare(
      "SELECT 1 FROM messages WHERE chat_id=? AND role='assistant' AND wa_message_id=? LIMIT 1"
    ).get(chatId, id);
    if (exact) return true;
    const bare = extractBareMessageId(id);
    const recentRows = this.db.prepare(
      "SELECT wa_message_id, wa_message_ids_json FROM messages WHERE chat_id=? AND role='assistant' AND (wa_message_id IS NOT NULL OR wa_message_ids_json IS NOT NULL) ORDER BY id DESC LIMIT 100"
    ).all(chatId);
    return recentRows.some((row) => rowMatchesWaMessageId(row, id, bare));
  },

  getRecentBotMessages(chatId, scope, limit = 5) {
    const cleanChatId = String(chatId || '').trim();
    if (!cleanChatId) return [];
    const safeLimit = Math.min(15, Math.max(1, Number(limit) || 5));
    return this.db.prepare(`
      SELECT wa_message_id, content, created_at
      FROM messages
      WHERE chat_id=? AND scope=? AND role='assistant' AND wa_message_id IS NOT NULL
      ORDER BY id DESC
      LIMIT ?
    `).all(cleanChatId, scope, safeLimit)
      .reverse()
      .map((row) => ({
        messageId: row.wa_message_id,
        contentPreview: String(row.content || '').replace(/\s+/g, ' ').trim().slice(0, 140),
        createdAt: row.created_at
      }));
  },

  findMessageByWaId(chatId, waMessageId) {
    const id = String(waMessageId || '').trim();
    if (!chatId || !id) return null;
    const exact = this.db.prepare(
      'SELECT id, chat_id, scope, role, sender_id, content, wa_message_id, wa_message_ids_json, created_at FROM messages WHERE chat_id=? AND wa_message_id=? ORDER BY id DESC LIMIT 1'
    ).get(chatId, id);
    if (exact) return exact;
    const bare = extractBareMessageId(id);
    const recentRows = this.db.prepare(
      'SELECT id, chat_id, scope, role, sender_id, content, wa_message_id, wa_message_ids_json, created_at FROM messages WHERE chat_id=? AND (wa_message_id IS NOT NULL OR wa_message_ids_json IS NOT NULL) ORDER BY id DESC LIMIT 100'
    ).all(chatId);
    return recentRows.find((row) => rowMatchesWaMessageId(row, id, bare)) || null;
  },

  applyMessageEdit({ chatId = null, messageId, bareMessageId = null, newContent }) {
    const cleanId = String(messageId || '').trim();
    const cleanContent = String(newContent || '').trim().slice(0, 4000);
    if (!cleanId || !cleanContent) {
      return { updatedMessages: 0, updatedPassive: 0 };
    }
    const bare = String(bareMessageId || extractBareMessageId(cleanId) || '').trim();
    const cleanChatId = chatId ? String(chatId).trim() : null;

    return this.db.transaction(() => {
      const msgCandidates = cleanChatId
        ? this.db.prepare('SELECT id, wa_message_id, wa_message_ids_json FROM messages WHERE chat_id=? AND (wa_message_id IS NOT NULL OR wa_message_ids_json IS NOT NULL) ORDER BY id DESC LIMIT 200').all(cleanChatId)
        : this.db.prepare('SELECT id, wa_message_id, wa_message_ids_json FROM messages WHERE wa_message_id IS NOT NULL OR wa_message_ids_json IS NOT NULL ORDER BY id DESC LIMIT 200').all();
      const updateMsg = this.db.prepare('UPDATE messages SET content=? WHERE id=?');
      let updatedMessages = 0;
      for (const row of msgCandidates) {
        if (rowMatchesWaMessageId(row, cleanId, bare)) {
          updatedMessages += updateMsg.run(cleanContent, row.id).changes;
        }
      }

      let updatedPassive = 0;
      const hasPassive = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_passive_messages'").get()
      );
      if (hasPassive) {
        const passiveCandidates = cleanChatId
          ? this.db.prepare('SELECT id, message_id FROM group_passive_messages WHERE chat_id=? AND message_id IS NOT NULL ORDER BY id DESC LIMIT 200').all(cleanChatId)
          : this.db.prepare('SELECT id, message_id FROM group_passive_messages WHERE message_id IS NOT NULL ORDER BY id DESC LIMIT 200').all();
        const updatePassive = this.db.prepare('UPDATE group_passive_messages SET content=? WHERE id=?');
        for (const row of passiveCandidates) {
          if (rowMatchesWaMessageId(row, cleanId, bare)) {
            updatedPassive += updatePassive.run(cleanContent, row.id).changes;
          }
        }
      }

      return { updatedMessages, updatedPassive };
    })();
  },

  applyMessageRevoke({ chatId = null, messageId, bareMessageId = null }) {
    const cleanId = String(messageId || '').trim();
    if (!cleanId) {
      return { redactedMessages: 0, redactedPassive: 0 };
    }
    const bare = String(bareMessageId || extractBareMessageId(cleanId) || '').trim();
    const cleanChatId = chatId ? String(chatId).trim() : null;
    const tombstone = '[Pesan dihapus pengirim]';

    return this.db.transaction(() => {
      const msgCandidates = cleanChatId
        ? this.db.prepare('SELECT id, wa_message_id, wa_message_ids_json FROM messages WHERE chat_id=? AND (wa_message_id IS NOT NULL OR wa_message_ids_json IS NOT NULL) ORDER BY id DESC LIMIT 200').all(cleanChatId)
        : this.db.prepare('SELECT id, wa_message_id, wa_message_ids_json FROM messages WHERE wa_message_id IS NOT NULL OR wa_message_ids_json IS NOT NULL ORDER BY id DESC LIMIT 200').all();
      const updateMsg = this.db.prepare('UPDATE messages SET content=? WHERE id=?');
      let redactedMessages = 0;
      for (const row of msgCandidates) {
        if (rowMatchesWaMessageId(row, cleanId, bare)) {
          redactedMessages += updateMsg.run(tombstone, row.id).changes;
        }
      }

      let redactedPassive = 0;
      const hasPassive = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_passive_messages'").get()
      );
      if (hasPassive) {
        const passiveCandidates = cleanChatId
          ? this.db.prepare('SELECT id, message_id FROM group_passive_messages WHERE chat_id=? AND message_id IS NOT NULL ORDER BY id DESC LIMIT 200').all(cleanChatId)
          : this.db.prepare('SELECT id, message_id FROM group_passive_messages WHERE message_id IS NOT NULL ORDER BY id DESC LIMIT 200').all();
        const updatePassive = this.db.prepare('UPDATE group_passive_messages SET content=? WHERE id=?');
        for (const row of passiveCandidates) {
          if (rowMatchesWaMessageId(row, cleanId, bare)) {
            redactedPassive += updatePassive.run(tombstone, row.id).changes;
          }
        }
      }

      return { redactedMessages, redactedPassive };
    })();
  },

  findRecentSenderName(chatId, participantId) {
    const cleanChatId = String(chatId || '').trim();
    const rawParticipant = String(participantId || '').trim();
    if (!cleanChatId || !rawParticipant) return null;
    const hasPassive = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_passive_messages'").get()
    );
    if (!hasPassive) return null;
    const barePart = rawParticipant.split('@')[0].split(':')[0];
    const rows = this.db.prepare(
      'SELECT sender_id FROM group_passive_messages WHERE chat_id=? AND sender_id IS NOT NULL ORDER BY id DESC LIMIT 100'
    ).all(cleanChatId);
    for (const row of rows) {
      const label = String(row.sender_id || '').trim();
      const match = label.match(/^(.+?)\s*\(([^)]+)\)$/);
      if (match) {
        const jid = match[2].trim();
        if (jid === rawParticipant || (barePart && jid.split('@')[0].split(':')[0] === barePart)) {
          return match[1].trim();
        }
      }
    }
    return null;
  },

  clearMessages(chatId) {
    this.db.prepare('DELETE FROM messages WHERE chat_id=?').run(chatId);
  },

  getHistory(chatId, scope, limit = 16, excludeEventId = null) {
    return this.db.prepare(`SELECT role,content,sender_id FROM messages
      WHERE chat_id=? AND scope=? AND (? IS NULL OR event_id IS NULL OR event_id<>?)
      ORDER BY id DESC LIMIT ?`).all(chatId, scope, excludeEventId, excludeEventId, limit)
      .reverse().map((m) => ({ role: m.role, content: m.content, sender: m.sender_id }));
  },

  getChatOutputPreference({ chatId, requesterId, defaultMode = 'text' }) {
    const row = this.db.prepare(`
      SELECT voice_reply_mode, voice_reply_mode_is_set
      FROM chat_preferences
      WHERE chat_id=? AND requester_id=?
    `).get(chatId, requesterId);
    if (!row || !row.voice_reply_mode_is_set) {
      return { mode: defaultMode, isCustom: false };
    }
    return { mode: row.voice_reply_mode, isCustom: true };
  },

  getChatOutputMode({ chatId, requesterId, defaultMode = 'text' }) {
    return this.getChatOutputPreference({ chatId, requesterId, defaultMode }).mode;
  },

  setChatOutputMode({ chatId, requesterId, mode }) {
    if (!['text', 'voice', 'both'].includes(mode)) {
      throw new Error(`Unsupported chat output mode: ${mode}`);
    }
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO chat_preferences(
        chat_id,requester_id,voice_reply_enabled,voice_reply_mode,
        voice_reply_mode_is_set,created_at,updated_at
      ) VALUES(?,?,?,?,1,?,?)
      ON CONFLICT(chat_id,requester_id)
      DO UPDATE SET voice_reply_enabled=excluded.voice_reply_enabled,
                    voice_reply_mode=excluded.voice_reply_mode,
                    voice_reply_mode_is_set=1,
                    updated_at=excluded.updated_at
    `).run(chatId, requesterId, mode === 'text' ? 0 : 1, mode, now, now);
    return this.getChatOutputMode({ chatId, requesterId });
  },

  resetChatOutputMode({ chatId, requesterId }) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE chat_preferences
      SET voice_reply_mode_is_set=0, updated_at=?
      WHERE chat_id=? AND requester_id=?
    `).run(now, chatId, requesterId);
    return result.changes > 0;
  },

  // Backward-compatible boolean API for older integrations and tests.
  getChatPreference({ chatId, requesterId, defaultEnabled = false }) {
    const defaultMode = defaultEnabled ? 'both' : 'text';
    return this.getChatOutputMode({ chatId, requesterId, defaultMode }) !== 'text';
  },

  setVoiceReplyPreference({ chatId, requesterId, enabled }) {
    this.setChatOutputMode({
      chatId, requesterId, mode: enabled ? 'both' : 'text'
    });
    return this.getChatPreference({ chatId, requesterId });
  },

  addGroupPassiveMessage({ chatId, senderId = null, messageId = null, content, maxBuffer = 40 }) {
    const cleanChatId = String(chatId || '').trim();
    const cleanContent = String(content || '').trim().slice(0, 1500);
    if (!cleanChatId || !cleanContent) return false;
    const cleanMessageId = messageId ? String(messageId).trim() : null;
    const cap = Math.min(100, Math.max(5, Number(maxBuffer) || 40));
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      if (cleanMessageId) {
        const exists = this.db.prepare(
          'SELECT 1 FROM group_passive_messages WHERE chat_id=? AND message_id=? LIMIT 1'
        ).get(cleanChatId, cleanMessageId);
        if (exists) return false;
      }
      this.db.prepare(`
        INSERT INTO group_passive_messages(chat_id,sender_id,message_id,content,created_at)
        VALUES(?,?,?,?,?)
      `).run(cleanChatId, senderId || null, cleanMessageId, cleanContent, now);
      this.db.prepare(`
        DELETE FROM group_passive_messages
        WHERE chat_id=? AND id NOT IN (
          SELECT id FROM group_passive_messages
          WHERE chat_id=?
          ORDER BY id DESC
          LIMIT ?
        )
      `).run(cleanChatId, cleanChatId, cap);
      return true;
    })();
  },

  getGroupPassiveMessages(chatId, limit = 40) {
    const cleanChatId = String(chatId || '').trim();
    if (!cleanChatId) return [];
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 40));
    return this.db.prepare(`
      SELECT id, sender_id, message_id, content, created_at
      FROM group_passive_messages
      WHERE chat_id=?
      ORDER BY id DESC
      LIMIT ?
    `).all(cleanChatId, safeLimit).reverse().map((row) => ({
      id: row.id,
      sender: row.sender_id,
      messageId: row.message_id,
      content: row.content,
      createdAt: row.created_at
    }));
  },

  clearGroupPassiveMessages(chatId) {
    this.db.prepare('DELETE FROM group_passive_messages WHERE chat_id=?').run(chatId);
  },

  getAppSetting(key) {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(String(key || ''));
    if (!row) return null;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return row.value_json;
    }
  },

  setAppSetting(key, value) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return false;
    const now = new Date().toISOString();
    const encoded = JSON.stringify(value ?? null);
    this.db.prepare(`
      INSERT INTO app_settings(key,value_json,updated_at)
      VALUES(?,?,?)
      ON CONFLICT(key)
      DO UPDATE SET value_json=excluded.value_json,
                    updated_at=excluded.updated_at
    `).run(cleanKey, encoded, now);
    return true;
  }
};

module.exports = { chatRepository };
