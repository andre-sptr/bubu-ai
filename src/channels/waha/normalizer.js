const { normalizeJid } = require('../../config/env');

function extractIdString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if (typeof value._serialized === 'string' && value._serialized.trim()) return value._serialized.trim();
    if (typeof value.id === 'string' && value.id.trim()) return value.id.trim();
    if (value.id && typeof value.id === 'object') {
      const nested = extractIdString(value.id);
      if (nested) return nested;
    }
    if (typeof value.jid === 'string' && value.jid.trim()) return value.jid.trim();
    if (typeof value.remoteJid === 'string' && value.remoteJid.trim()) return value.remoteJid.trim();
    if (typeof value.user === 'string' && value.user.trim()) {
      const server = typeof value.server === 'string' && value.server.trim() ? value.server.trim() : '';
      return server ? `${value.user.trim()}@${server}` : value.user.trim();
    }
  }
  return '';
}

function firstNonEmpty(values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() || '';
}

function unwrapQuotedMessage(value) {
  let current = value && typeof value === 'object' ? value : null;
  for (let i = 0; i < 5 && current; i++) {
    const wrapped = current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message;
    if (!wrapped || typeof wrapped !== 'object') break;
    current = wrapped;
  }
  return current || {};
}

function collectMentionIds(payload = {}, info = {}, messageSources = []) {
  const candidates = [
    payload.mentionedIds,
    payload.mentionIds,
    payload.mentions,
    payload.contextInfo?.mentionedJid,
    payload.message?.extendedTextMessage?.contextInfo?.mentionedJid,
    payload.message?.imageMessage?.contextInfo?.mentionedJid,
    payload.message?.videoMessage?.contextInfo?.mentionedJid,
    payload.message?.documentMessage?.contextInfo?.mentionedJid,
    payload._data?.message?.extendedTextMessage?.contextInfo?.mentionedJid,
    payload._data?.message?.imageMessage?.contextInfo?.mentionedJid,
    payload._data?.message?.videoMessage?.contextInfo?.mentionedJid,
    payload._data?.message?.documentMessage?.contextInfo?.mentionedJid,
    info.MentionedJID,
    info.MentionedJIDs,
    info.MentionedJid,
    info.MentionedJids,
    info.ContextInfo?.MentionedJID,
    info.ContextInfo?.MentionedJIDs
  ];
  for (const source of messageSources) {
    if (!source || typeof source !== 'object') continue;
    const unwrapped = unwrapQuotedMessage(source);
    candidates.push(
      unwrapped.extendedTextMessage?.contextInfo?.mentionedJid,
      unwrapped.imageMessage?.contextInfo?.mentionedJid,
      unwrapped.videoMessage?.contextInfo?.mentionedJid,
      unwrapped.documentMessage?.contextInfo?.mentionedJid,
      unwrapped.audioMessage?.contextInfo?.mentionedJid
    );
  }
  const ids = new Set();
  const add = (value) => {
    if (!value) return;
    if (typeof value === 'string') {
      ids.add(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    if (typeof value === 'object') {
      add(value.id);
      add(value.jid);
      add(value._serialized);
      add(value.user);
      add(value.phone);
      add(value.phoneNumber);
    }
  };
  for (const candidate of candidates) add(candidate);
  return [...ids].filter(Boolean);
}

function extractQuoteContext({ payload, messageSources, currentChatId }) {
  const contexts = [];
  if (payload?.contextInfo && typeof payload.contextInfo === 'object') {
    contexts.push(payload.contextInfo);
  }
  for (const rawSource of messageSources) {
    if (!rawSource || typeof rawSource !== 'object') continue;
    for (const source of [rawSource, unwrapQuotedMessage(rawSource)]) {
      contexts.push(
        source.extendedTextMessage?.contextInfo,
        source.imageMessage?.contextInfo,
        source.videoMessage?.contextInfo,
        source.audioMessage?.contextInfo,
        source.stickerMessage?.contextInfo,
        source.documentMessage?.contextInfo,
        source.documentWithCaptionMessage?.message?.documentMessage?.contextInfo,
        source.messageContextInfo,
        source.contextInfo
      );
    }
  }

  const contextInfo = contexts.find((item) =>
    item && typeof item === 'object' && item.quotedMessage
  ) || contexts.find((item) =>
    item && typeof item === 'object' && (item.stanzaID || item.stanzaId)
  ) || null;
  const replyTo = payload.replyTo && typeof payload.replyTo === 'object'
    ? payload.replyTo : null;
  const quotedRaw = contextInfo?.quotedMessage ||
    replyTo?._data?.Message ||
    replyTo?._data?.RawMessage ||
    replyTo?.quotedMessage ||
    null;

  const replyToBody = firstNonEmpty([
    replyTo?.body,
    replyTo?.text,
    replyTo?.caption
  ]);
  const hasReplyToPayload = Boolean(
    replyTo && (
      replyToBody ||
      replyTo.hasMedia === true ||
      (replyTo.media && typeof replyTo.media === 'object')
    )
  );

  if ((!quotedRaw || typeof quotedRaw !== 'object') && !hasReplyToPayload) {
    return { present: false, rejected: false };
  }

  const explicitChatIds = [
    contextInfo?.remoteJid,
    contextInfo?.remoteJID,
    replyTo?.chatId,
    replyTo?.from,
    replyTo?.remoteJid,
    replyTo?._data?.Info?.Chat,
    replyTo?._data?.key?.remoteJid
  ].map(extractIdString).filter(Boolean);

  const sameChat = explicitChatIds.every((id) =>
    normalizeJid(id) === normalizeJid(currentChatId)
  );
  if (!sameChat) {
    return { present: false, rejected: true, reason: 'cross_chat_reference' };
  }

  let type = 'unknown';
  let quotedText = '';
  let mimeType = '';
  let hasMedia = false;
  let isSticker = false;
  let quotedIsPtt = false;
  let quotedDurationSeconds = null;
  let quotedFilename = '';

  const replyMedia = replyTo?.media && typeof replyTo.media === 'object' ? replyTo.media : null;
  const replyMediaTypeHint = String(replyMedia?.mediaType || replyTo?.type || '').toLowerCase();

  if (quotedRaw && typeof quotedRaw === 'object') {
    const quoted = unwrapQuotedMessage(quotedRaw);
    const types = [
      ['image', quoted.imageMessage],
      ['video', quoted.videoMessage],
      ['audio', quoted.audioMessage],
      ['document', quoted.documentMessage],
      ['sticker', quoted.stickerMessage],
      ['text', quoted.extendedTextMessage],
      ['text', typeof quoted.conversation === 'string' ? { text: quoted.conversation } : null]
    ];
    const entry = types.find(([, value]) => value && typeof value === 'object');
    type = entry?.[0] || 'unknown';
    const content = entry?.[1] || {};
    quotedText = firstNonEmpty([
      content.text,
      content.caption,
      content.title,
      content.fileName,
      content.filename,
      replyToBody
    ]);
    mimeType = String(
      content.mimetype || content.mimeType || replyMedia?.mimetype || replyMedia?.mimeType || replyTo?.mimetype || ''
    ).slice(0, 120);
    isSticker = type === 'sticker' ||
      replyMediaTypeHint === 'sticker' ||
      replyMediaTypeHint === 'user_created_sticker' ||
      replyMedia?.isSticker === true;
    hasMedia = ['image', 'video', 'audio', 'document', 'sticker'].includes(type) ||
      Boolean(replyTo?.hasMedia === true || replyMedia);
    quotedIsPtt = content.PTT === true || content.ptt === true ||
      replyMedia?.isPtt === true || replyMedia?.ptt === true ||
      replyMediaTypeHint === 'ptt';
    quotedDurationSeconds = replyMedia?.durationSeconds ?? content.seconds ?? null;
    quotedFilename = String(content.fileName || content.filename || replyMedia?.filename || replyMedia?.fileName || '').trim();
  } else {
    mimeType = String(replyMedia?.mimetype || replyMedia?.mimeType || replyTo?.mimetype || '').slice(0, 120);
    hasMedia = Boolean(replyTo?.hasMedia === true || replyMedia);
    isSticker = replyMediaTypeHint === 'sticker' ||
      replyMediaTypeHint === 'user_created_sticker' ||
      replyMedia?.isSticker === true;
    if (isSticker) {
      type = 'sticker';
      hasMedia = true;
    } else if (hasMedia) {
      if (['image', 'video', 'audio', 'document'].includes(replyMediaTypeHint)) {
        type = replyMediaTypeHint;
      } else if (mimeType.startsWith('image/')) {
        type = 'image';
      } else if (mimeType.startsWith('video/')) {
        type = 'video';
      } else if (mimeType.startsWith('audio/')) {
        type = 'audio';
      } else {
        type = 'document';
      }
      quotedText = replyToBody || String(replyMedia?.filename || replyMedia?.fileName || '').trim();
    } else {
      type = 'text';
      quotedText = replyToBody;
    }
    quotedIsPtt = replyMedia?.isPtt === true || replyMedia?.ptt === true || replyMediaTypeHint === 'ptt';
    quotedDurationSeconds = replyMedia?.durationSeconds ?? replyMedia?.seconds ?? null;
    quotedFilename = String(replyMedia?.filename || replyMedia?.fileName || '').trim();
  }

  let quoteMedia = null;
  if (replyMedia) {
    const rawReplyMediaUrl = typeof replyMedia.url === 'string' ? replyMedia.url.trim() : '';
    let safeReplyMediaUrl = '';
    if (rawReplyMediaUrl) {
      try {
        const parsed = new URL(rawReplyMediaUrl);
        if (!/(?:^|\.)mmg\.whatsapp\.net$/i.test(parsed.hostname)) {
          safeReplyMediaUrl = rawReplyMediaUrl;
        }
      } catch {
        if (!/mmg\.whatsapp\.net/i.test(rawReplyMediaUrl)) {
          safeReplyMediaUrl = rawReplyMediaUrl;
        }
      }
    }
    if (safeReplyMediaUrl || mimeType || quotedFilename || quotedIsPtt || isSticker) {
      quoteMedia = {
        ...(safeReplyMediaUrl ? { url: safeReplyMediaUrl } : {}),
        ...(mimeType ? { mimetype: mimeType } : {}),
        ...(quotedFilename ? { filename: quotedFilename } : {}),
        ...(quotedIsPtt ? { isPtt: true } : {}),
        ...(quotedDurationSeconds !== null && quotedDurationSeconds !== undefined ? { durationSeconds: quotedDurationSeconds } : {}),
        ...(isSticker ? { isSticker: true } : {})
      };
    }
  }

  const quotedMessageId = extractIdString(
    contextInfo?.stanzaID || contextInfo?.stanzaId || replyTo?.id || ''
  );
  const quotedParticipant = extractIdString(
    contextInfo?.participant || contextInfo?.Participant || replyTo?.participant || replyTo?.author || ''
  );

  return {
    present: true,
    rejected: false,
    source: 'embedded_webhook',
    sameChat: true,
    referenceIdPresent: Boolean(quotedMessageId),
    quotedMessageId,
    quotedParticipant,
    type,
    text: quotedText.trim().slice(0, 4000),
    mimeType,
    hasMedia,
    ...(isSticker ? { isSticker: true } : {}),
    ...(quoteMedia ? { media: quoteMedia } : {})
  };
}

function normalizeBotLid(value) {
  const raw = extractIdString(value).toLowerCase();
  if (!raw) return '';
  if (raw.includes('@')) {
    const normalized = normalizeJid(raw);
    return normalized.endsWith('@lid') ? normalized : '';
  }
  const bare = raw.split(':')[0].trim();
  return bare && !/\s/.test(bare) ? `${bare}@lid` : '';
}

function parseSerializedMessageId(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const match = raw.match(/^(true|false)_([^_]+@(?:c\.us|s\.whatsapp\.net|g\.us|lid))_(.+)$/i);
  if (!match) return null;
  const fromMe = match[1].toLowerCase() === 'true';
  const chatId = normalizeJid(match[2]);
  const rest = match[3];
  let bareId = rest;
  let participant = '';
  const lastUnderscore = rest.lastIndexOf('_');
  if (lastUnderscore > 0) {
    const trailing = rest.slice(lastUnderscore + 1);
    if (/^[^_]+@(?:c\.us|s\.whatsapp\.net|g\.us|lid)$/i.test(trailing)) {
      bareId = rest.slice(0, lastUnderscore);
      participant = normalizeJid(trailing);
    }
  }
  if (!bareId) return null;
  return { serialized: raw, fromMe, chatId, bareId, participant };
}

function extractBareMessageId(value) {
  const parsed = parseSerializedMessageId(value);
  return parsed ? parsed.bareId : String(value || '').trim();
}

function unescapeVcardValue(value) {
  return String(value || '')
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseVcard(vcardText) {
  const raw = String(vcardText || '');
  if (!raw.trim()) return null;
  const unfolded = raw.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  let fn = '';
  let nName = '';
  let organization = '';
  const phones = [];
  const seenPhones = new Set();

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const keyPart = line.slice(0, colonIdx).trim();
    const valPart = line.slice(colonIdx + 1).trim();
    if (!valPart) continue;
    const propName = keyPart.split(';', 1)[0].replace(/^item\d+\./i, '').toUpperCase();

    if (propName === 'FN' && !fn) {
      fn = unescapeVcardValue(valPart);
    } else if (propName === 'N' && !nName) {
      const parts = valPart.split(';').map(unescapeVcardValue).filter(Boolean);
      if (parts.length > 0) {
        nName = parts.length >= 2 ? `${parts[1]} ${parts[0]}`.trim() : parts[0];
      }
    } else if (propName === 'ORG' && !organization) {
      organization = valPart.split(';').map(unescapeVcardValue).filter(Boolean).join(', ');
    } else if (propName === 'TEL' && phones.length < 5) {
      const cleanedPhone = unescapeVcardValue(valPart).slice(0, 40);
      const normKey = cleanedPhone.replace(/[^\d+]/g, '');
      if (cleanedPhone && normKey.length >= 3 && !seenPhones.has(normKey)) {
        seenPhones.add(normKey);
        phones.push(cleanedPhone);
      }
    }
  }

  const displayName = (fn || nName).slice(0, 120);
  if (!displayName && phones.length === 0) return null;
  return {
    displayName: displayName || phones[0] || 'Kontak',
    phoneNumbers: phones,
    ...(organization ? { organization: organization.slice(0, 120) } : {})
  };
}

function extractLocationFromMessage(payload = {}, messageSources = []) {
  const candidates = [];
  if (payload?.location && typeof payload.location === 'object') {
    candidates.push({ data: payload.location, isLive: Boolean(payload.location.isLive) });
  }
  for (const rawSource of messageSources) {
    if (!rawSource || typeof rawSource !== 'object') continue;
    for (const source of [rawSource, unwrapQuotedMessage(rawSource)]) {
      if (source.locationMessage && typeof source.locationMessage === 'object') {
        candidates.push({ data: source.locationMessage, isLive: false });
      }
      if (source.liveLocationMessage && typeof source.liveLocationMessage === 'object') {
        candidates.push({ data: source.liveLocationMessage, isLive: true });
      }
    }
  }

  for (const entry of candidates) {
    const loc = entry.data;
    const rawLat = loc.latitude ?? loc.degreesLatitude ?? loc.lat;
    const rawLon = loc.longitude ?? loc.degreesLongitude ?? loc.lng ?? loc.lon;
    if (rawLat === null || rawLat === undefined || rawLat === '' ||
        rawLon === null || rawLon === undefined || rawLon === '') {
      continue;
    }
    const latitude = Number(rawLat);
    const longitude = Number(rawLon);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      continue;
    }
    const name = firstNonEmpty([loc.name, loc.title, loc.description]).slice(0, 200);
    const address = firstNonEmpty([loc.address]).slice(0, 300);
    const url = firstNonEmpty([loc.url, loc.URL]).slice(0, 500);
    const comment = firstNonEmpty([loc.caption, loc.comment]).slice(0, 500);
    return {
      latitude,
      longitude,
      ...(name ? { name } : {}),
      ...(address ? { address } : {}),
      ...(url ? { url } : {}),
      ...(comment ? { comment } : {}),
      isLive: Boolean(entry.isLive || loc.isLive || loc.sequenceNumber !== undefined)
    };
  }
  return null;
}

function extractContactsFromMessage(payload = {}, messageSources = []) {
  const rawItems = [];
  const pushItem = (item) => {
    if (!item) return;
    if (typeof item === 'string') {
      rawItems.push({ vcard: item, displayName: '' });
    } else if (typeof item === 'object') {
      rawItems.push({
        vcard: String(item.vcard || item.vCard || ''),
        displayName: String(item.displayName || item.fullName || item.name || '').trim()
      });
    }
  };

  if (Array.isArray(payload?.vCards)) payload.vCards.forEach(pushItem);
  if (payload?.contact) pushItem(payload.contact);
  if (Array.isArray(payload?.contacts)) payload.contacts.forEach(pushItem);

  for (const rawSource of messageSources) {
    if (!rawSource || typeof rawSource !== 'object') continue;
    for (const source of [rawSource, unwrapQuotedMessage(rawSource)]) {
      if (source.contactMessage && typeof source.contactMessage === 'object') {
        pushItem(source.contactMessage);
      }
      if (Array.isArray(source.contactsArrayMessage?.contacts)) {
        source.contactsArrayMessage.contacts.forEach(pushItem);
      }
    }
  }

  const parsed = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (parsed.length >= 10) break;
    const fromVcard = parseVcard(item.vcard);
    const displayName = (fromVcard?.displayName || item.displayName || '').slice(0, 120);
    const phoneNumbers = fromVcard?.phoneNumbers || [];
    const organization = fromVcard?.organization || '';
    if (!displayName && phoneNumbers.length === 0) continue;
    const dedupKey = `${displayName.toLowerCase()}|${phoneNumbers.join(',')}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    parsed.push({
      displayName: displayName || phoneNumbers[0] || 'Kontak',
      phoneNumbers,
      ...(organization ? { organization } : {})
    });
  }
  return parsed;
}

function extractPollCreation(messageSources = []) {
  for (const rawSource of messageSources) {
    if (!rawSource || typeof rawSource !== 'object') continue;
    for (const source of [rawSource, unwrapQuotedMessage(rawSource)]) {
      const poll = source.pollCreationMessage ||
        source.pollCreationMessageV2 ||
        source.pollCreationMessageV3;
      if (!poll || typeof poll !== 'object') continue;
      const name = String(poll.name || '').trim().slice(0, 255);
      const rawOptions = Array.isArray(poll.options) ? poll.options : [];
      const options = rawOptions
        .map((opt) => typeof opt === 'string'
          ? opt.trim()
          : String(opt?.optionName ?? opt?.name ?? opt?.text ?? '').trim())
        .filter(Boolean)
        .slice(0, 12);
      if (!name || options.length < 2) continue;
      const selectable = Number(poll.selectableOptionsCount ?? poll.selectableCount ?? 1);
      const selectableOptionsCount = Number.isFinite(selectable) && selectable >= 0 ? Math.trunc(selectable) : 1;
      const multipleAnswers = selectableOptionsCount === 0 || selectableOptionsCount > 1;
      return { name, options, selectableOptionsCount, multipleAnswers };
    }
  }
  return null;
}

function extractEventCreation(messageSources = []) {
  for (const rawSource of messageSources) {
    if (!rawSource || typeof rawSource !== 'object') continue;
    for (const source of [rawSource, unwrapQuotedMessage(rawSource)]) {
      const ev = source.eventMessage;
      if (!ev || typeof ev !== 'object') continue;
      const name = String(ev.name || '').trim().slice(0, 200);
      const startTime = Number(ev.startTime || 0);
      if (!name || !Number.isFinite(startTime) || startTime <= 0) continue;
      const rawEnd = Number(ev.endTime || 0);
      const endTime = Number.isFinite(rawEnd) && rawEnd > 0 ? Math.trunc(rawEnd) : null;
      const description = String(ev.description || '').trim().slice(0, 2000);
      const locationName = String(ev.location?.name || '').trim().slice(0, 200);
      return {
        name,
        ...(description ? { description } : {}),
        startTime: Math.trunc(startTime),
        ...(endTime ? { endTime } : {}),
        ...(locationName ? { locationName } : {}),
        extraGuestsAllowed: Boolean(ev.extraGuestsAllowed)
      };
    }
  }
  return null;
}

function normalizeIncoming(body = {}) {
  const payload = body.payload || body.data || body;
  const data = payload._data || {};
  const info = data.Info || payload.Info || {};
  const rawMessageSources = [data.Message, data.RawMessage, payload.message, payload._data?.message]
    .filter((item, index, all) => item && typeof item === 'object' && all.indexOf(item) === index);
  const message = unwrapQuotedMessage(data.Message || data.RawMessage || payload.message || payload._data?.message || {});
  const rawMessage = unwrapQuotedMessage(data.RawMessage || data.Message || payload.message || {});
  const messageSources = [...rawMessageSources];
  for (const source of [message, rawMessage]) {
    if (source && typeof source === 'object' && !messageSources.includes(source)) {
      messageSources.push(source);
    }
  }

  const chatId = extractIdString(payload.from) ||
    extractIdString(payload.chatId) ||
    extractIdString(payload.chat?.id) ||
    extractIdString(payload.chat) ||
    extractIdString(info.Chat) || '';
  const senderId = extractIdString(payload.author) ||
    extractIdString(payload.participant) ||
    extractIdString(payload.sender?.id) ||
    extractIdString(payload.sender) ||
    extractIdString(info.Sender) ||
    chatId;

  const stickerMessage = message.stickerMessage || rawMessage.stickerMessage || null;
  const nativeMediaCandidates = [
    ['image', message.imageMessage || rawMessage.imageMessage],
    ['video', message.videoMessage || rawMessage.videoMessage],
    ['audio', message.audioMessage || rawMessage.audioMessage],
    ['document', message.documentMessage || rawMessage.documentMessage],
    ['document', message.documentWithCaptionMessage?.message?.documentMessage ||
      rawMessage.documentWithCaptionMessage?.message?.documentMessage],
    ['image', stickerMessage]
  ];
  const nativeMediaEntry = nativeMediaCandidates.find(([, value]) =>
    value && typeof value === 'object'
  );
  const [nativeKind, nativeMedia] = nativeMediaEntry || [null, null];

  const existingMedia = payload.media || data.media || null;
  const rawMediaType = String(info.MediaType || existingMedia?.mediaType || '').toLowerCase();
  const isSticker = Boolean(
    stickerMessage ||
    rawMediaType === 'sticker' ||
    rawMediaType === 'user_created_sticker' ||
    existingMedia?.isSticker === true
  );
  const isAnimatedSticker = Boolean(
    isSticker && (
      stickerMessage?.isAnimated === true ||
      existingMedia?.isAnimated === true
    )
  );
  let media = null;
  if (existingMedia || nativeMedia) {
    const source = existingMedia || {};
    media = {
      ...source,
      url: source.url || source.URL || nativeMedia?.URL || nativeMedia?.url || '',
      filename: source.filename || source.fileName || nativeMedia?.fileName ||
        nativeMedia?.filename || nativeMedia?.title || '',
      mimetype: source.mimetype || source.mimeType || nativeMedia?.mimetype ||
        nativeMedia?.mimeType || '',
      mediaType: info.MediaType || nativeKind || source.mediaType || '',
      isPtt: nativeMedia?.PTT === true || nativeMedia?.ptt === true ||
        source.isPtt === true || source.ptt === true ||
        String(info.MediaType || '').toLowerCase() === 'ptt',
      ...(isSticker ? { isSticker: true } : {}),
      ...(isAnimatedSticker ? { isAnimated: true } : {}),
      fileLength: source.fileLength ?? nativeMedia?.fileLength ?? null,
      durationSeconds: source.durationSeconds ?? nativeMedia?.seconds ?? null
    };
  }

  const pushName = firstNonEmpty([
    payload.notifyName,
    payload.pushName,
    info.PushName,
    payload.sender?.pushName,
    payload.sender?.name
  ]).slice(0, 80);

  const location = extractLocationFromMessage(payload, messageSources);
  const contacts = extractContactsFromMessage(payload, messageSources);
  const pollCreation = extractPollCreation(messageSources);
  const eventCreation = extractEventCreation(messageSources);

  const bodyCandidates = [
    payload.body,
    payload.text,
    message.conversation,
    message.extendedTextMessage?.text,
    rawMessage.conversation,
    rawMessage.extendedTextMessage?.text
  ];
  const captionCandidates = [
    payload.caption,
    message.imageMessage?.caption,
    message.videoMessage?.caption,
    message.documentMessage?.caption,
    message.documentWithCaptionMessage?.message?.documentMessage?.caption,
    rawMessage.imageMessage?.caption,
    rawMessage.videoMessage?.caption,
    rawMessage.documentMessage?.caption,
    rawMessage.documentWithCaptionMessage?.message?.documentMessage?.caption
  ];
  const bodyText = firstNonEmpty(bodyCandidates);
  const captionText = firstNonEmpty(captionCandidates);
  const text = [...new Set([bodyText, captionText].filter(Boolean))].join('\n\n');
  const quote = extractQuoteContext({ payload, messageSources, currentChatId: chatId });

  const hasNativeMedia = Boolean(nativeMedia);
  const hasMedia = payload.hasMedia === true || Boolean(
    media && (media.url || media.mimetype || hasNativeMedia)
  ) || hasNativeMedia || ['image', 'video', 'audio', 'ptt', 'document', 'sticker', 'user_created_sticker'].includes(
    String(info.MediaType || '').toLowerCase()
  );

  const eventId = extractIdString(payload.id) ||
    extractIdString(payload.messageId) ||
    extractIdString(info.ID) ||
    extractIdString(data.ID) || '';
  const fromMe = payload.fromMe === true || info.IsFromMe === true || body.me === true;
  const eventType = body.event || body.type || 'message';
  const rawBotId = extractIdString(
    body?.me?.id ?? body?.me?._serialized ?? payload?.me?.id ?? payload?.me?._serialized
  );
  const botId = rawBotId ? normalizeJid(rawBotId) : '';
  const botLid = normalizeBotLid(body?.me?.lid ?? payload?.me?.lid ?? '');
  return {
    chatId,
    senderId,
    ...(pushName ? { pushName } : {}),
    text: typeof text === 'string' ? text : '',
    bodyText,
    captionText,
    media,
    hasMedia,
    isSticker,
    isAnimatedSticker,
    location,
    hasLocation: Boolean(location),
    contacts,
    hasContacts: contacts.length > 0,
    pollCreation,
    isPollCreation: Boolean(pollCreation),
    eventCreation,
    isEventCreation: Boolean(eventCreation),
    quote,
    mentions: collectMentionIds(payload, info, messageSources),
    eventId,
    fromMe,
    eventType,
    botId,
    botLid,
    raw: payload
  };
}

function normalizeSessionStatus(body = {}) {
  const payload = (body && typeof body.payload === 'object' && body.payload)
    || (body && typeof body.data === 'object' && body.data)
    || body
    || {};
  const rawStatus = payload.status || body?.status || '';
  const status = String(rawStatus).trim().toUpperCase() || 'UNKNOWN';
  const session = extractIdString(payload.name || payload.session || body?.session || 'default') || 'default';
  const meId = extractIdString(body?.me?.id || body?.me || payload?.me?.id || payload?.me || '');
  const timestamp = body?.timestamp ?? payload?.timestamp ?? null;
  return {
    eventType: String(body?.event || body?.type || 'session.status'),
    session,
    status,
    meId: meId ? normalizeJid(meId) : '',
    timestamp
  };
}

function normalizePollVote(body) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event || body.type || '').trim().toLowerCase();
  if (event && event !== 'poll.vote') return null;

  const payload = (body.payload && typeof body.payload === 'object' ? body.payload : null) ||
    (body.data && typeof body.data === 'object' ? body.data : null) ||
    body;
  if (!payload || typeof payload !== 'object') return null;

  const pollMessageId = extractIdString(payload.pollMessageId) ||
    extractIdString(payload.poll?.id) ||
    extractIdString(payload.poll?.messageId) ||
    (typeof payload.poll === 'string' ? payload.poll.trim() : '') ||
    extractIdString(payload.pollKey?.id) ||
    extractIdString(payload.vote?.pollId) ||
    extractIdString(payload.vote?.parentMessageId) ||
    extractIdString(payload._data?.pollCreationMessageKey?.id);

  if (!pollMessageId) return null;

  const session = extractIdString(body.session) ||
    extractIdString(payload.session) ||
    extractIdString(body.name) ||
    extractIdString(payload.name) ||
    'default';

  const rawVoterId = extractIdString(payload.voterId) ||
    extractIdString(payload.voter) ||
    extractIdString(payload.vote?.from) ||
    extractIdString(payload.vote?.voter) ||
    extractIdString(payload.vote?.participant) ||
    extractIdString(payload.vote?.author) ||
    extractIdString(payload.vote?.sender) ||
    extractIdString(payload.author) ||
    extractIdString(payload.participant) ||
    extractIdString(payload.from) ||
    extractIdString(payload._data?.Info?.Sender);
  const voterId = rawVoterId ? normalizeJid(rawVoterId) : '';

  const rawOptions = payload.vote?.selectedOptions ??
    payload.selectedOptions ??
    payload.vote?.options ??
    payload.options ??
    [];
  const selectedOptions = Array.isArray(rawOptions)
    ? rawOptions
      .map((opt) => {
        if (typeof opt === 'string') return opt.trim();
        if (opt && typeof opt === 'object') {
          return String(opt.name ?? opt.optionName ?? opt.text ?? opt.title ?? opt.value ?? '').trim();
        }
        return '';
      })
      .filter(Boolean)
    : [];

  return {
    session,
    pollMessageId,
    voterId,
    selectedOptions
  };
}

function normalizeReactionEvent(body) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event || body.type || '').trim().toLowerCase();
  if (event !== 'message.reaction') return null;

  const payload = (body.payload && typeof body.payload === 'object' ? body.payload : null) ||
    (body.data && typeof body.data === 'object' ? body.data : null) ||
    body;
  if (!payload || typeof payload !== 'object') return null;

  const reactionObj = payload.reaction && typeof payload.reaction === 'object' ? payload.reaction : null;
  if (!reactionObj) return null;

  const targetMessageId = extractIdString(
    reactionObj.messageId || reactionObj.key?.id || payload.messageId || ''
  );
  if (!targetMessageId) return null;

  const info = payload._data?.Info || payload.Info || {};
  const parsedTarget = parseSerializedMessageId(targetMessageId);
  const rawFrom = extractIdString(payload.from);
  const rawChat = extractIdString(payload.chatId) ||
    extractIdString(info.Chat) ||
    parsedTarget?.chatId ||
    rawFrom ||
    extractIdString(payload.to);
  const chatId = rawChat ? normalizeJid(rawChat) : '';
  if (!chatId) return null;

  const rawSender = extractIdString(payload.author) ||
    extractIdString(payload.participant) ||
    extractIdString(info.Sender) ||
    rawFrom ||
    chatId;
  const senderId = rawSender ? normalizeJid(rawSender) : '';
  const fromMe = payload.fromMe === true || info.IsFromMe === true || body.me === true;
  const emoji = typeof reactionObj.text === 'string'
    ? reactionObj.text.trim()
    : String(reactionObj.emoji || '').trim();
  const session = extractIdString(body.session || payload.session || body.name || payload.name || 'default') || 'default';
  const eventId = extractIdString(payload.id || body.id || '');
  const timestamp = payload.timestamp ?? body.timestamp ?? null;

  return {
    session,
    eventId,
    chatId,
    senderId,
    fromMe,
    targetMessageId,
    bareTargetMessageId: extractBareMessageId(targetMessageId),
    emoji,
    timestamp
  };
}

function normalizeEditedEvent(body) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event || body.type || '').trim().toLowerCase();
  if (event !== 'message.edited') return null;

  const payload = (body.payload && typeof body.payload === 'object' ? body.payload : null) ||
    (body.data && typeof body.data === 'object' ? body.data : null) ||
    body;
  if (!payload || typeof payload !== 'object') return null;

  const data = payload._data || {};
  const info = data.Info || payload.Info || {};
  const editedMessageId = extractIdString(
    payload.editedMessageId ||
    payload.message?.protocolMessage?.key?.id ||
    data.Message?.protocolMessage?.key?.id ||
    data.RawMessage?.protocolMessage?.key?.id ||
    ''
  );
  if (!editedMessageId) return null;

  const rawNewBody = firstNonEmpty([
    payload.body,
    payload.text,
    payload.editedText,
    payload.message?.conversation,
    payload.message?.extendedTextMessage?.text,
    data.Message?.protocolMessage?.editedMessage?.conversation,
    data.Message?.protocolMessage?.editedMessage?.extendedTextMessage?.text,
    data.RawMessage?.protocolMessage?.editedMessage?.conversation,
    data.RawMessage?.protocolMessage?.editedMessage?.extendedTextMessage?.text
  ]);
  if (!rawNewBody) return null;

  const actionId = extractIdString(payload.id || payload.message?.id || '');
  const rawChat = extractIdString(payload.chatId) ||
    extractIdString(info.Chat) ||
    parseSerializedMessageId(actionId)?.chatId ||
    parseSerializedMessageId(editedMessageId)?.chatId ||
    extractIdString(payload.from);
  const chatId = rawChat ? normalizeJid(rawChat) : '';
  if (!chatId) return null;

  const rawSender = extractIdString(payload.author) ||
    extractIdString(payload.participant) ||
    extractIdString(info.Sender) ||
    extractIdString(payload.from) ||
    chatId;

  return {
    session: extractIdString(body.session || payload.session || 'default') || 'default',
    chatId,
    senderId: rawSender ? normalizeJid(rawSender) : '',
    fromMe: payload.fromMe === true || info.IsFromMe === true || body.me === true,
    editedMessageId,
    bareEditedMessageId: extractBareMessageId(editedMessageId),
    newBody: rawNewBody.slice(0, 4000),
    timestamp: payload.timestamp ?? body.timestamp ?? null
  };
}

function normalizeRevokedEvent(body) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event || body.type || '').trim().toLowerCase();
  if (event !== 'message.revoked') return null;

  const payload = (body.payload && typeof body.payload === 'object' ? body.payload : null) ||
    (body.data && typeof body.data === 'object' ? body.data : null) ||
    body;
  if (!payload || typeof payload !== 'object') return null;

  const data = payload._data || {};
  const info = data.Info || payload.Info || {};
  const revokedMessageId = extractIdString(
    payload.revokedMessageId ||
    payload.after?.protocolMessage?.key?.id ||
    payload.before?.id ||
    data.Message?.protocolMessage?.key?.id ||
    data.RawMessage?.protocolMessage?.key?.id ||
    ''
  );
  if (!revokedMessageId) return null;

  const afterId = extractIdString(payload.after?.id || payload.id || '');
  const rawChat = extractIdString(payload.chatId) ||
    extractIdString(info.Chat) ||
    parseSerializedMessageId(afterId)?.chatId ||
    parseSerializedMessageId(revokedMessageId)?.chatId ||
    extractIdString(payload.after?.from) ||
    extractIdString(payload.from);
  const chatId = rawChat ? normalizeJid(rawChat) : '';
  if (!chatId) return null;

  const rawSender = extractIdString(payload.author) ||
    extractIdString(payload.participant) ||
    extractIdString(info.Sender) ||
    extractIdString(payload.after?.author) ||
    extractIdString(payload.from) ||
    chatId;

  return {
    session: extractIdString(body.session || payload.session || 'default') || 'default',
    chatId,
    senderId: rawSender ? normalizeJid(rawSender) : '',
    revokedMessageId,
    bareRevokedMessageId: extractBareMessageId(revokedMessageId),
    timestamp: payload.timestamp ?? payload.after?.timestamp ?? body.timestamp ?? null
  };
}

function normalizeEventResponse(body) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event || body.type || '').trim().toLowerCase();
  if (event !== 'event.response') return null;

  const payload = (body.payload && typeof body.payload === 'object' ? body.payload : null) ||
    (body.data && typeof body.data === 'object' ? body.data : null) ||
    body;
  if (!payload || typeof payload !== 'object') return null;

  const eventMessageId = extractIdString(
    payload.eventMessageId ||
    payload.eventCreationKey?.id ||
    payload.event?.id ||
    ''
  );
  if (!eventMessageId) return null;

  const rawResponse = String(
    payload.eventResponse?.response ?? payload.response ?? ''
  ).trim().toUpperCase();
  if (!rawResponse) return null;

  const info = payload._data?.Info || payload.Info || {};
  const rawResponder = extractIdString(payload.participant) ||
    extractIdString(payload.author) ||
    extractIdString(info.Sender) ||
    extractIdString(payload.from);
  const responderId = rawResponder ? normalizeJid(rawResponder) : '';
  if (!responderId) return null;

  const rawFrom = extractIdString(payload.from);
  const rawChat = extractIdString(payload.chatId) ||
    extractIdString(info.Chat) ||
    parseSerializedMessageId(payload.eventCreationKey?.id)?.chatId ||
    parseSerializedMessageId(payload.id)?.chatId ||
    (rawFrom.endsWith('@g.us') ? rawFrom : '') ||
    extractIdString(payload.eventCreationKey?.from) ||
    responderId;
  const chatId = rawChat ? normalizeJid(rawChat) : responderId;
  const extraGuestCount = Math.max(0, Math.trunc(Number(payload.eventResponse?.extraGuestCount ?? payload.extraGuestCount ?? 0) || 0));

  return {
    session: extractIdString(body.session || payload.session || 'default') || 'default',
    chatId,
    responderId,
    eventMessageId,
    bareEventMessageId: extractBareMessageId(eventMessageId),
    response: rawResponse,
    extraGuestCount,
    timestamp: payload.timestamp ?? payload.eventResponse?.timestampMs ?? body.timestamp ?? null
  };
}

function normalizeCallEvent(body) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event || body.type || '').trim().toLowerCase();
  if (event !== 'call.received') return null;

  const payload = (body.payload && typeof body.payload === 'object' ? body.payload : null) ||
    (body.data && typeof body.data === 'object' ? body.data : null) ||
    body;
  if (!payload || typeof payload !== 'object') return null;

  const callId = extractIdString(payload.id || payload.callId || '');
  const rawFrom = extractIdString(payload.from || payload.caller || '');
  const from = rawFrom ? normalizeJid(rawFrom) : '';
  if (!callId || !from) return null;

  return {
    session: extractIdString(body.session || payload.session || 'default') || 'default',
    callId,
    from,
    isVideo: Boolean(payload.isVideo),
    isGroup: Boolean(payload.isGroup),
    timestamp: payload.timestamp ?? body.timestamp ?? null
  };
}

module.exports = {
  collectMentionIds,
  unwrapQuotedMessage,
  extractQuoteContext,
  parseSerializedMessageId,
  extractBareMessageId,
  parseVcard,
  normalizeIncoming,
  normalizeSessionStatus,
  normalizePollVote,
  normalizeReactionEvent,
  normalizeEditedEvent,
  normalizeRevokedEvent,
  normalizeEventResponse,
  normalizeCallEvent
};
