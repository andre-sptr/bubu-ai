const dns = require('node:dns/promises');
const net = require('node:net');
const { formatWhatsAppText, splitWhatsAppMessage } = require('./whatsapp-formatter');
const { isPrivateHost } = require('../web/web-service');

function validateExternalPreviewUrl(url) {
  const rawUrl = String(url ?? '').trim();
  if (!rawUrl) {
    throw new Error('A valid http:// or https:// URL is required for link preview delivery.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid link preview URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Link preview URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Link preview URL must not embed credentials.');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('Link preview URL host is not allowed.');
  }
  return rawUrl;
}

async function assertExternalPreviewUrlSafe(url, { dnsLookup = null, logger = null } = {}) {
  const validUrl = validateExternalPreviewUrl(url);
  const parsed = new URL(validUrl);
  if (net.isIP(parsed.hostname)) {
    return validUrl;
  }
  const lookupFn = dnsLookup || dns.lookup;
  let resolved;
  try {
    resolved = await lookupFn(parsed.hostname, { all: true, verbatim: true });
  } catch (err) {
    const code = String(err?.code || '').toUpperCase();
    if (!dnsLookup && process.env.NODE_ENV !== 'production' && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) {
      logger?.warn?.({ host: parsed.hostname, code }, 'Skipping strict link preview DNS resolution offline');
      return validUrl;
    }
    throw new Error('Link preview URL host could not be resolved safely.');
  }
  if (!Array.isArray(resolved) || resolved.length === 0 || resolved.some((entry) => isPrivateHost(entry.address))) {
    throw new Error('Link preview URL host resolves to a private network and is not allowed.');
  }
  return validUrl;
}

const DETERMINISTIC_FAILURE_CODES = new Set(['ENOENT', 'EACCES', 'EISDIR']);
const DETERMINISTIC_FAILURE_STATUSES = new Set([400, 401, 403, 404, 413, 415, 422]);

function classifyDeliveryStatus(cause, sentTypes = []) {
  if (Array.isArray(sentTypes) && sentTypes.length > 0) {
    return 'uncertain';
  }
  const code = String(cause?.code || '').toUpperCase();
  const status = Number(cause?.status || cause?.statusCode || cause?.response?.status || 0);
  if (DETERMINISTIC_FAILURE_CODES.has(code) || DETERMINISTIC_FAILURE_STATUSES.has(status)) {
    return 'failed';
  }
  return 'uncertain';
}

class ResponseDeliveryError extends Error {
  constructor(message, { type, chatId, cause, sentTypes = [], deliveryStatus } = {}) {
    super(message, { cause });
    this.name = 'ResponseDeliveryError';
    this.type = type || 'unknown';
    this.chatId = chatId;
    this.sentTypes = sentTypes;
    this.deliveryStatus = deliveryStatus || classifyDeliveryStatus(cause, sentTypes);
    const status = Number(cause?.status || cause?.statusCode || cause?.response?.status || 0);
    if (status) this.status = status;
    if (cause?.code) this.code = cause.code;
  }
}

function messageIdOf(response) {
  return response?.key?.id ||
    response?.id ||
    response?.message?.id ||
    response?.messageId ||
    null;
}

const ALLOWED_PIN_DURATIONS = new Set([86400, 604800, 2592000]);

class ResponseHandler {
  constructor({ waha, mediaService = null, config = null, logger = null, dnsLookup = null } = {}) {
    if (!waha) throw new Error('ResponseHandler requires a WAHA client.');
    this.waha = waha;
    this.mediaService = mediaService;
    this.config = config;
    this.logger = logger || { warn: () => {}, error: () => {} };
    this.dnsLookup = dnsLookup;
  }

  async _deliver({ type, chatId, meta = {}, sendFn, errorMessage }) {
    try {
      const response = await sendFn();
      const receipt = {
        ok: true,
        type,
        chatId,
        ...meta,
        messageId: messageIdOf(response),
        response
      };
      this.logger.info?.({ type, chatId, ...meta, messageId: receipt.messageId }, 'WhatsApp response delivered');
      return receipt;
    } catch (cause) {
      const deliveryError = new ResponseDeliveryError(errorMessage, { type, chatId, cause });
      const logMsg = deliveryError.deliveryStatus === 'failed'
        ? 'WhatsApp response delivery failed'
        : 'WhatsApp response delivery uncertain';
      this.logger.warn?.({ type, chatId, deliveryStatus: deliveryError.deliveryStatus, error: cause.message }, logMsg);
      throw deliveryError;
    }
  }

  async sendText(text, chatId, options = {}) {
    if (!chatId) throw new Error('A target chatId is required for text delivery.');
    const outgoingText = options.format === false
      ? String(text ?? '')
      : formatWhatsAppText(text);
    const {
      format: _format,
      chunk: shouldChunk,
      maxChunkChars: explicitMaxChunkChars,
      ...wahaOptions
    } = options;

    const configuredMax = Number(explicitMaxChunkChars || this.config?.waha?.maxMessageChars || 3800);
    const maxChunkChars = Number.isFinite(configuredMax) && configuredMax >= 1
      ? Math.floor(configuredMax)
      : 3800;

    const chunks = shouldChunk !== false && outgoingText.length > maxChunkChars
      ? splitWhatsAppMessage(outgoingText, { maxChars: maxChunkChars })
      : [outgoingText];

    if (chunks.length <= 1) {
      const singleText = chunks[0] ?? outgoingText;
      return this._deliver({
        type: 'text',
        chatId,
        sendFn: () => this.waha.sendText(singleText, chatId, wahaOptions),
        errorMessage: 'WhatsApp text delivery could not be confirmed.'
      });
    }

    const { replyTo: _replyTo, mentions: _mentions, ...followUpOptions } = wahaOptions;
    const receipts = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkOptions = i === 0 ? wahaOptions : followUpOptions;
      try {
        const receipt = await this._deliver({
          type: 'text',
          chatId,
          meta: { chunkIndex: i + 1, chunks: chunks.length },
          sendFn: () => this.waha.sendText(chunks[i], chatId, chunkOptions),
          errorMessage: 'WhatsApp text delivery could not be confirmed.'
        });
        receipts.push(receipt);
      } catch (cause) {
        if (i === 0) throw cause;
        throw new ResponseDeliveryError(
          `WhatsApp text delivery failed on chunk ${i + 1} of ${chunks.length}; earlier chunks were sent.`,
          {
            type: 'text',
            chatId,
            cause: cause.cause || cause,
            sentTypes: ['text'],
            deliveryStatus: 'uncertain'
          }
        );
      }
    }

    return {
      ok: true,
      type: 'text',
      chatId,
      messageId: receipts[0].messageId,
      messageIds: receipts.map((receipt) => receipt.messageId),
      chunks: receipts.length,
      response: receipts[0].response
    };
  }

  async sendVoice(buffer, chatId, options = {}) {
    if (!chatId) throw new Error('A target chatId is required for voice delivery.');
    if (!buffer || !Buffer.from(buffer).length) throw new Error('Voice payload is empty.');
    return this._deliver({
      type: 'voice',
      chatId,
      sendFn: () => this.waha.sendVoice(buffer, chatId, options),
      errorMessage: 'WhatsApp voice delivery could not be confirmed.'
    });
  }

  async sendFile(filePath, chatId, options = {}) {
    if (!chatId || !filePath) throw new Error('A target chatId and filePath are required.');
    return this._deliver({
      type: 'file',
      chatId,
      meta: { filename: options.filename || null },
      sendFn: () => this.waha.sendFile(filePath, chatId, {
        ...options,
        caption: options.caption ? formatWhatsAppText(options.caption) : ''
      }),
      errorMessage: 'WhatsApp file delivery could not be confirmed.'
    });
  }

  async sendImage(filePath, chatId, options = {}) {
    if (!chatId || !filePath) throw new Error('A target chatId and filePath are required.');
    return this._deliver({
      type: 'image',
      chatId,
      meta: { filename: options.filename || null },
      sendFn: () => this.waha.sendImage(filePath, chatId, {
        ...options,
        caption: options.caption ? formatWhatsAppText(options.caption) : ''
      }),
      errorMessage: 'WhatsApp image delivery could not be confirmed.'
    });
  }

  async sendVideo(filePath, chatId, options = {}) {
    if (!chatId || !filePath) throw new Error('A target chatId and filePath are required.');
    if (typeof this.waha.sendVideo !== 'function') {
      throw new Error('The configured WAHA client does not support video delivery.');
    }
    return this._deliver({
      type: 'video',
      chatId,
      meta: { filename: options.filename || null },
      sendFn: () => this.waha.sendVideo(filePath, chatId, {
        ...options,
        caption: options.caption ? formatWhatsAppText(options.caption) : ''
      }),
      errorMessage: 'WhatsApp video delivery could not be confirmed.'
    });
  }

  async sendReaction(chatId, messageId, reaction = '') {
    if (!chatId || !messageId) {
      throw new Error('A target chatId and messageId are required for reaction delivery.');
    }
    if (typeof this.waha.sendReaction !== 'function') {
      throw new Error('The configured WAHA client does not support reaction delivery.');
    }
    const normalizedReaction = String(reaction ?? '').trim();
    return this._deliver({
      type: 'reaction',
      chatId,
      meta: { targetMessageId: messageId, reaction: normalizedReaction },
      sendFn: () => this.waha.sendReaction(chatId, messageId, normalizedReaction),
      errorMessage: 'WhatsApp reaction delivery could not be confirmed.'
    });
  }

  async sendPoll(chatId, { name, options, multipleAnswers = false, replyTo } = {}) {
    if (!chatId) throw new Error('A target chatId is required for poll delivery.');
    if (typeof this.waha.sendPoll !== 'function') {
      throw new Error('The configured WAHA client does not support poll delivery.');
    }
    const formattedName = formatWhatsAppText(name) || String(name ?? '').trim();
    if (!formattedName) throw new Error('A poll name is required.');
    const formattedOptions = Array.isArray(options)
      ? options.map((opt) => formatWhatsAppText(opt) || String(opt ?? '').trim()).filter(Boolean)
      : [];
    if (formattedOptions.length < 2) {
      throw new Error('A poll requires at least 2 non-empty options.');
    }
    const payload = {
      name: formattedName,
      options: formattedOptions,
      multipleAnswers: Boolean(multipleAnswers),
      ...(replyTo ? { replyTo } : {})
    };
    return this._deliver({
      type: 'poll',
      chatId,
      meta: { name: formattedName, options: formattedOptions },
      sendFn: () => this.waha.sendPoll(chatId, payload),
      errorMessage: 'WhatsApp poll delivery could not be confirmed.'
    });
  }

  async sendLocation(chatId, { latitude, longitude, title = '', replyTo } = {}) {
    if (!chatId) throw new Error('A target chatId is required for location delivery.');
    if (typeof this.waha.sendLocation !== 'function') {
      throw new Error('The configured WAHA client does not support location delivery.');
    }
    const lat = Number(latitude);
    const lon = Number(longitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error('Valid latitude and longitude are required for location delivery.');
    }
    const formattedTitle = title ? formatWhatsAppText(title) : '';
    const payload = {
      latitude: lat,
      longitude: lon,
      title: formattedTitle,
      ...(replyTo ? { replyTo } : {})
    };
    return this._deliver({
      type: 'location',
      chatId,
      meta: { latitude: lat, longitude: lon, title: formattedTitle },
      sendFn: () => this.waha.sendLocation(chatId, payload),
      errorMessage: 'WhatsApp location delivery could not be confirmed.'
    });
  }

  async sendContactVcard(chatId, contacts, options = {}) {
    if (!chatId) throw new Error('A target chatId is required for contact delivery.');
    if (typeof this.waha.sendContactVcard !== 'function') {
      throw new Error('The configured WAHA client does not support contact vCard delivery.');
    }
    const contactList = Array.isArray(contacts) ? contacts.filter(Boolean) : (contacts ? [contacts] : []);
    if (contactList.length === 0) {
      throw new Error('At least one contact is required for contact vCard delivery.');
    }
    const sendOptions = options?.replyTo ? { replyTo: options.replyTo } : {};
    return this._deliver({
      type: 'contact',
      chatId,
      meta: { count: contactList.length },
      sendFn: () => this.waha.sendContactVcard(chatId, contactList, sendOptions),
      errorMessage: 'WhatsApp contact delivery could not be confirmed.'
    });
  }

  async sendLinkPreview(chatId, { text, url, title = '', description = '', replyTo, mentions } = {}) {
    if (!chatId) throw new Error('A target chatId is required for link preview delivery.');
    if (typeof this.waha.sendLinkCustomPreview !== 'function') {
      throw new Error('The configured WAHA client does not support link preview delivery.');
    }
    const validUrl = await assertExternalPreviewUrlSafe(url, { dnsLookup: this.dnsLookup, logger: this.logger });
    const formattedText = text !== undefined
      ? (text ? formatWhatsAppText(text) : '')
      : validUrl;
    const formattedTitle = title ? formatWhatsAppText(title) : '';
    const formattedDescription = description ? formatWhatsAppText(description) : '';
    const payload = {
      text: formattedText,
      url: validUrl,
      title: formattedTitle,
      description: formattedDescription,
      ...(replyTo ? { replyTo } : {}),
      ...(Array.isArray(mentions) && mentions.length ? { mentions } : {})
    };
    return this._deliver({
      type: 'link_preview',
      chatId,
      meta: { url: validUrl, title: formattedTitle },
      sendFn: () => this.waha.sendLinkCustomPreview(chatId, payload),
      errorMessage: 'WhatsApp link preview delivery could not be confirmed.'
    });
  }

  async editMessage(chatId, messageId, text, options = {}) {
    if (!chatId || !messageId) {
      throw new Error('A target chatId and messageId are required to edit a message.');
    }
    if (typeof this.waha.editMessage !== 'function') {
      throw new Error('The configured WAHA client does not support editing messages.');
    }
    const outgoingText = options?.format === false
      ? String(text ?? '')
      : formatWhatsAppText(text);
    if (!outgoingText.trim()) {
      throw new Error('Non-empty text is required to edit a message.');
    }
    const editOptions = Array.isArray(options?.mentions) && options.mentions.length > 0
      ? { mentions: options.mentions }
      : {};
    return this._deliver({
      type: 'edit',
      chatId,
      meta: { targetMessageId: messageId },
      sendFn: () => this.waha.editMessage(chatId, messageId, outgoingText, editOptions),
      errorMessage: 'WhatsApp message edit could not be confirmed.'
    });
  }

  async deleteMessage(chatId, messageId) {
    if (!chatId || !messageId) {
      throw new Error('A target chatId and messageId are required to delete a message.');
    }
    if (typeof this.waha.deleteMessage !== 'function') {
      throw new Error('The configured WAHA client does not support deleting messages.');
    }
    return this._deliver({
      type: 'delete',
      chatId,
      meta: { targetMessageId: messageId },
      sendFn: () => this.waha.deleteMessage(chatId, messageId),
      errorMessage: 'WhatsApp message deletion could not be confirmed.'
    });
  }

  async forwardMessage(chatId, messageId) {
    if (!chatId || !messageId) {
      throw new Error('A target chatId and messageId are required to forward a message.');
    }
    if (typeof this.waha.forwardMessage !== 'function') {
      throw new Error('The configured WAHA client does not support forwarding messages.');
    }
    return this._deliver({
      type: 'forward',
      chatId,
      meta: { targetMessageId: messageId },
      sendFn: () => this.waha.forwardMessage(chatId, messageId),
      errorMessage: 'WhatsApp message forward could not be confirmed.'
    });
  }

  async sendEvent(chatId, {
    name,
    description = '',
    startTime,
    endTime = null,
    locationName = '',
    extraGuestsAllowed = false,
    replyTo
  } = {}) {
    if (!chatId) throw new Error('A target chatId is required for event delivery.');
    if (typeof this.waha.sendEvent !== 'function') {
      throw new Error('The configured WAHA client does not support event delivery.');
    }
    const formattedName = formatWhatsAppText(name) || String(name ?? '').trim();
    if (!formattedName) throw new Error('An event name is required.');
    const startSec = Number(startTime);
    if (!Number.isFinite(startSec) || startSec <= 0) {
      throw new Error('A valid positive startTime (Unix seconds) is required for event delivery.');
    }
    const cleanEnd = endTime !== null && endTime !== undefined ? Number(endTime) : null;
    if (cleanEnd !== null && (!Number.isFinite(cleanEnd) || cleanEnd <= startSec)) {
      throw new Error('Event endTime must be greater than startTime.');
    }
    const formattedDescription = description ? formatWhatsAppText(description) : '';
    const formattedLocation = locationName ? (formatWhatsAppText(locationName) || String(locationName).trim()) : '';
    const payload = {
      name: formattedName,
      description: formattedDescription,
      startTime: Math.trunc(startSec),
      endTime: cleanEnd !== null ? Math.trunc(cleanEnd) : null,
      locationName: formattedLocation,
      extraGuestsAllowed: Boolean(extraGuestsAllowed),
      ...(replyTo ? { replyTo } : {})
    };
    return this._deliver({
      type: 'event',
      chatId,
      meta: { name: formattedName, startTime: payload.startTime },
      sendFn: () => this.waha.sendEvent(chatId, payload),
      errorMessage: 'WhatsApp event delivery could not be confirmed.'
    });
  }

  async pinMessage(chatId, messageId, duration = 604800) {
    if (!chatId || !messageId) {
      throw new Error('A target chatId and messageId are required to pin a message.');
    }
    if (typeof this.waha.pinMessage !== 'function') {
      throw new Error('The configured WAHA client does not support pinning messages.');
    }
    const sec = Number(duration);
    if (!ALLOWED_PIN_DURATIONS.has(sec)) {
      throw new Error('Pin duration must be 86400 (24h), 604800 (7d), or 2592000 (30d) seconds.');
    }
    return this._deliver({
      type: 'pin',
      chatId,
      meta: { targetMessageId: messageId, duration: sec },
      sendFn: () => this.waha.pinMessage(chatId, messageId, sec),
      errorMessage: 'WhatsApp message pin could not be confirmed.'
    });
  }

  async unpinMessage(chatId, messageId) {
    if (!chatId || !messageId) {
      throw new Error('A target chatId and messageId are required to unpin a message.');
    }
    if (typeof this.waha.unpinMessage !== 'function') {
      throw new Error('The configured WAHA client does not support unpinning messages.');
    }
    return this._deliver({
      type: 'unpin',
      chatId,
      meta: { targetMessageId: messageId },
      sendFn: () => this.waha.unpinMessage(chatId, messageId),
      errorMessage: 'WhatsApp message unpin could not be confirmed.'
    });
  }

  async sendAssistantResponse(text, chatId, mode = 'text', options = {}) {
    const normalizedMode = ['text', 'voice', 'both'].includes(mode) ? mode : 'text';
    const textOptions = {};
    const voiceOptions = {};
    if (options?.replyTo) {
      textOptions.replyTo = options.replyTo;
      voiceOptions.replyTo = options.replyTo;
    }
    if (Array.isArray(options?.mentions) && options.mentions.length > 0) {
      textOptions.mentions = options.mentions;
      voiceOptions.mentions = options.mentions;
    }
    if (options?.format === false) {
      textOptions.format = false;
    }
    if (options?.chunk !== undefined) {
      textOptions.chunk = options.chunk;
    }
    if (options?.maxChunkChars !== undefined) {
      textOptions.maxChunkChars = options.maxChunkChars;
    }
    if (typeof options?.linkPreview === 'boolean') {
      textOptions.linkPreview = options.linkPreview;
    }
    if (typeof options?.linkPreviewHighQuality === 'boolean') {
      textOptions.linkPreviewHighQuality = options.linkPreviewHighQuality;
    }
    const hasTextOptions = Object.keys(textOptions).length > 0;
    const hasVoiceOptions = Object.keys(voiceOptions).length > 0;

    if (normalizedMode === 'text') {
      const receipt = hasTextOptions
        ? await this.sendText(text, chatId, textOptions)
        : await this.sendText(text, chatId);
      return { ok: true, mode: normalizedMode, deliveries: [receipt] };
    }

    if (!this.mediaService || typeof this.mediaService.createVoiceReply !== 'function' ||
        (this.config?.media && (!this.config.media.enabled || !this.config.media.piperModelPath))) {
      throw new Error('Voice response is enabled but the media/TTS service is unavailable or not configured.');
    }

    let recordingPresence = null;
    if (typeof this.waha?.createPresenceKeepalive === 'function') {
      recordingPresence = this.waha.createPresenceKeepalive(chatId, 'recording', {
        intervalMs: this.config?.waha?.typingKeepaliveMs,
        logger: this.logger
      });
    }

    let audio;
    try {
      if (recordingPresence) {
        await recordingPresence.start().catch(() => {});
      } else if (typeof this.waha?.setPresence === 'function') {
        await this.waha.setPresence(chatId, 'recording').catch(() => {});
      }
      audio = await this.mediaService.createVoiceReply(String(text ?? ''));
    } catch (cause) {
      throw new ResponseDeliveryError(
        `Voice generation failed; no text fallback was sent: ${cause.message}`,
        { type: 'voice_generation', chatId, cause, deliveryStatus: 'failed' }
      );
    } finally {
      if (recordingPresence) {
        await recordingPresence.stop().catch(() => {});
      } else if (typeof this.waha?.setPresence === 'function') {
        await this.waha.setPresence(chatId, 'paused').catch(() => {});
      }
    }

    if (normalizedMode === 'voice') {
      const receipt = hasVoiceOptions
        ? await this.sendVoice(audio, chatId, voiceOptions)
        : await this.sendVoice(audio, chatId);
      return { ok: true, mode: normalizedMode, deliveries: [receipt] };
    }

    const textReceipt = hasTextOptions
      ? await this.sendText(text, chatId, textOptions)
      : await this.sendText(text, chatId);
    try {
      const voiceReceipt = hasVoiceOptions
        ? await this.sendVoice(audio, chatId, voiceOptions)
        : await this.sendVoice(audio, chatId);
      return { ok: true, mode: normalizedMode, deliveries: [textReceipt, voiceReceipt] };
    } catch (cause) {
      throw new ResponseDeliveryError(
        'Text was delivered, but voice delivery could not be confirmed.',
        { type: 'text_and_voice', chatId, cause, sentTypes: ['text'] }
      );
    }
  }

  async send({
    type,
    chatId,
    text,
    buffer,
    filePath,
    messageId,
    reaction,
    name,
    poll,
    multipleAnswers,
    latitude,
    longitude,
    title,
    description,
    url,
    contacts,
    replyTo,
    mentions,
    options = {},
    mode = 'text'
  }) {
    switch (type) {
      case 'text':
        return this.sendAssistantResponse(text, chatId, mode, Array.isArray(options) ? {} : options);
      case 'voice':
        return this.sendVoice(buffer, chatId, options);
      case 'file':
        return this.sendFile(filePath, chatId, options);
      case 'image':
        return this.sendImage(filePath, chatId, options);
      case 'video':
        return this.sendVideo(filePath, chatId, options);
      case 'reaction':
        return this.sendReaction(
          chatId,
          messageId ?? options?.messageId,
          reaction ?? options?.reaction
        );
      case 'poll': {
        const pollSpec = poll && typeof poll === 'object'
          ? { ...poll, ...(replyTo ? { replyTo } : {}) }
          : Array.isArray(options)
            ? { name, options, multipleAnswers, replyTo }
            : { name, ...(options || {}), ...(replyTo ? { replyTo } : {}) };
        return this.sendPoll(chatId, pollSpec);
      }
      case 'location': {
        const locSpec = latitude !== undefined || longitude !== undefined
          ? { latitude, longitude, title, replyTo: replyTo ?? options?.replyTo }
          : (options || {});
        return this.sendLocation(chatId, locSpec);
      }
      case 'contact':
        return this.sendContactVcard(
          chatId,
          contacts ?? options?.contacts,
          replyTo ? { replyTo } : (Array.isArray(options) ? {} : options)
        );
      case 'link_preview': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.sendLinkPreview(chatId, {
          text: text ?? opts.text,
          url: url ?? opts.url,
          title: title ?? opts.title,
          description: description ?? opts.description,
          replyTo: replyTo ?? opts.replyTo,
          mentions: mentions ?? opts.mentions
        });
      }
      case 'edit': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.editMessage(
          chatId,
          messageId ?? opts.messageId,
          text ?? opts.text,
          opts
        );
      }
      case 'delete': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.deleteMessage(chatId, messageId ?? opts.messageId);
      }
      case 'forward': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.forwardMessage(chatId, messageId ?? opts.messageId);
      }
      case 'event': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.sendEvent(chatId, {
          name: name ?? opts.name,
          description: description ?? opts.description,
          startTime: opts.startTime,
          endTime: opts.endTime,
          locationName: opts.locationName,
          extraGuestsAllowed: opts.extraGuestsAllowed,
          replyTo: replyTo ?? opts.replyTo
        });
      }
      case 'pin': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.pinMessage(chatId, messageId ?? opts.messageId, opts.duration ?? 604800);
      }
      case 'unpin': {
        const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
        return this.unpinMessage(chatId, messageId ?? opts.messageId);
      }
      default:
        throw new Error(`Unsupported response type: ${type}`);
    }
  }
}

module.exports = {
  ResponseHandler,
  ResponseDeliveryError,
  messageIdOf,
  classifyDeliveryStatus,
  validateExternalPreviewUrl,
  assertExternalPreviewUrlSafe
};
