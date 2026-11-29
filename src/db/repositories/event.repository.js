const { extractBareMessageId } = require('../../channels/waha/normalizer');

function normalizeRsvpStatus(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (['GOING', 'YES', 'ATTENDING'].includes(raw)) return 'GOING';
  if (['NOT_GOING', 'NO', 'DECLINED'].includes(raw)) return 'NOT_GOING';
  if (['MAYBE', 'TENTATIVE'].includes(raw)) return 'MAYBE';
  return raw || 'UNKNOWN';
}

const eventRepository = {
  saveWhatsappEvent({
    eventMessageId,
    chatId,
    scope = 'group',
    name,
    description = '',
    startTime,
    endTime = null,
    locationName = '',
    extraGuestsAllowed = false
  }) {
    const cleanId = String(eventMessageId || '').trim();
    const cleanChatId = String(chatId || '').trim();
    const cleanName = String(name || '').trim();
    const numericStart = Number(startTime);
    if (!cleanId || !cleanChatId || !cleanName || !Number.isFinite(numericStart) || numericStart <= 0) {
      return false;
    }
    const cleanScope = scope === 'personal' ? 'personal' : 'group';
    const numericEnd = Number(endTime);
    const cleanEnd = Number.isFinite(numericEnd) && numericEnd > 0 ? Math.trunc(numericEnd) : null;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT OR REPLACE INTO whatsapp_events(
        event_message_id,chat_id,scope,name,description,start_time,end_time,location_name,extra_guests_allowed,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(
      cleanId,
      cleanChatId,
      cleanScope,
      cleanName.slice(0, 200),
      String(description || '').slice(0, 2000),
      Math.trunc(numericStart),
      cleanEnd,
      String(locationName || '').slice(0, 200),
      extraGuestsAllowed ? 1 : 0,
      now
    );
    return true;
  },

  recordWhatsappEventRsvp({
    eventMessageId,
    bareEventMessageId = null,
    chatId = null,
    responderId,
    response,
    extraGuestCount = 0
  }) {
    const cleanId = String(eventMessageId || '').trim();
    const cleanResponder = String(responderId || '').trim();
    if (!cleanId || !cleanResponder) return false;

    const bare = String(bareEventMessageId || extractBareMessageId(cleanId) || '').trim();
    let canonicalId = cleanId;
    const exact = this.db.prepare('SELECT event_message_id FROM whatsapp_events WHERE event_message_id=?').get(cleanId);
    if (!exact && bare) {
      const candidates = chatId
        ? this.db.prepare('SELECT event_message_id FROM whatsapp_events WHERE chat_id=? ORDER BY created_at DESC LIMIT 50').all(chatId)
        : this.db.prepare('SELECT event_message_id FROM whatsapp_events ORDER BY created_at DESC LIMIT 50').all();
      const matched = candidates.find((row) => extractBareMessageId(row.event_message_id) === bare);
      if (matched) canonicalId = matched.event_message_id;
    }

    const normalizedResponse = normalizeRsvpStatus(response);
    const cleanGuests = Math.max(0, Math.trunc(Number(extraGuestCount) || 0));
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO whatsapp_event_rsvps(event_message_id,responder_id,response,extra_guest_count,updated_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(event_message_id,responder_id)
      DO UPDATE SET response=excluded.response,
                    extra_guest_count=excluded.extra_guest_count,
                    updated_at=excluded.updated_at
    `).run(canonicalId, cleanResponder, normalizedResponse, cleanGuests, now);
    return true;
  },

  getWhatsappEventRsvps({ eventMessageId = null, chatId = null, scope = 'group' } = {}) {
    const requestedId = String(eventMessageId || '').trim();
    let ev = null;
    if (requestedId) {
      ev = this.db.prepare('SELECT * FROM whatsapp_events WHERE event_message_id=?').get(requestedId) || null;
      if (!ev) {
        const bare = extractBareMessageId(requestedId);
        if (bare) {
          const rows = chatId && scope === 'group'
            ? this.db.prepare('SELECT * FROM whatsapp_events WHERE chat_id=? ORDER BY created_at DESC LIMIT 50').all(chatId)
            : this.db.prepare('SELECT * FROM whatsapp_events ORDER BY created_at DESC LIMIT 50').all();
          ev = rows.find((row) => extractBareMessageId(row.event_message_id) === bare) || null;
        }
      }
      if (ev && scope === 'group' && chatId && ev.chat_id !== chatId) {
        return { found: false, reason: 'cross_chat_forbidden' };
      }
    } else if (scope === 'group') {
      if (!chatId) return { found: false };
      ev = this.db.prepare('SELECT * FROM whatsapp_events WHERE chat_id=? ORDER BY created_at DESC LIMIT 1').get(chatId) || null;
    } else {
      ev = (chatId
        ? this.db.prepare('SELECT * FROM whatsapp_events WHERE chat_id=? ORDER BY created_at DESC LIMIT 1').get(chatId)
        : null) ||
        this.db.prepare('SELECT * FROM whatsapp_events ORDER BY created_at DESC LIMIT 1').get() ||
        null;
    }

    const targetId = ev?.event_message_id || requestedId;
    if (!targetId) return { found: false };

    const rsvps = this.db.prepare(
      'SELECT responder_id, response, extra_guest_count, updated_at FROM whatsapp_event_rsvps WHERE event_message_id=? ORDER BY updated_at DESC'
    ).all(targetId);
    if (!ev && rsvps.length === 0) return { found: false };

    let going = 0;
    let notGoing = 0;
    let maybe = 0;
    let totalExtraGuests = 0;
    for (const row of rsvps) {
      const status = normalizeRsvpStatus(row.response);
      if (status === 'GOING') {
        going += 1;
        totalExtraGuests += Math.max(0, Number(row.extra_guest_count || 0));
      } else if (status === 'NOT_GOING') {
        notGoing += 1;
      } else if (status === 'MAYBE') {
        maybe += 1;
      }
    }

    return {
      found: true,
      eventMessageId: targetId,
      chatId: ev?.chat_id || chatId || null,
      name: ev?.name || '(Acara tanpa metadata)',
      description: ev?.description || '',
      startTime: ev?.start_time ?? null,
      endTime: ev?.end_time ?? null,
      locationName: ev?.location_name || '',
      extraGuestsAllowed: Boolean(ev?.extra_guests_allowed),
      summary: {
        going,
        notGoing,
        maybe,
        totalResponses: rsvps.length,
        totalExtraGuests
      },
      rsvps: rsvps.map((row) => ({
        responderId: row.responder_id,
        response: normalizeRsvpStatus(row.response),
        extraGuestCount: Number(row.extra_guest_count || 0),
        updatedAt: row.updated_at
      })),
      createdAt: ev?.created_at || null
    };
  },

  listWhatsappEvents({ chatId = null, scope = 'group', limit = 10 } = {}) {
    const safeLimit = Math.min(20, Math.max(1, Number(limit) || 10));
    if (scope === 'group' && !chatId) return [];
    const rows = scope === 'group'
      ? this.db.prepare('SELECT event_message_id FROM whatsapp_events WHERE chat_id=? ORDER BY created_at DESC LIMIT ?').all(chatId, safeLimit)
      : this.db.prepare('SELECT event_message_id FROM whatsapp_events ORDER BY created_at DESC LIMIT ?').all(safeLimit);
    return rows
      .map((row) => this.getWhatsappEventRsvps({ eventMessageId: row.event_message_id, chatId, scope }))
      .filter((entry) => entry?.found);
  }
};

module.exports = { eventRepository, normalizeRsvpStatus };
