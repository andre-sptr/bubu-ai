const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const { normalizeJid } = require('../config/env');
const { ResponseHandler } = require('../channels/response-handler');

const VALID_JID = /^[^@\s]+@(?:c\.us|g\.us|lid)$/i;
const APPROVED_TOOLS = new Set([
  'send_whatsapp_message',
  'send_whatsapp_file',
  'send_whatsapp_poll',
  'send_whatsapp_location',
  'send_whatsapp_contact',
  'send_whatsapp_event'
]);

function formatApprovalPrompt({ id, toolName, args = {}, ttlMs = null }) {
  const expiryNote = ttlMs ? `\nBerlaku ${Math.ceil(ttlMs / 60000)} menit.` : '';
  const confirmHint = `Balas /approve ${id} untuk mengirim atau /deny ${id} untuk membatalkan (atau reaksi ✅ / ❌ pada pesan ini).${expiryNote}`;
  if (toolName === 'send_whatsapp_file') {
    return `*Konfirmasi pengiriman file Bubu*\n\nTujuan: ${args.targetId}\nFile: ${args.filename}\nKeterangan: ${args.caption || '-'}\n\n${confirmHint}`;
  }
  if (toolName === 'send_whatsapp_poll') {
    const question = args.question ?? args.name ?? '';
    const optionsList = Array.isArray(args.options) ? args.options.join(', ') : '';
    return `*Konfirmasi pengiriman polling Bubu*\n\nTujuan: ${args.targetId}\nPertanyaan: ${question}\nOpsi: ${optionsList}\n\n${confirmHint}`;
  }
  if (toolName === 'send_whatsapp_location') {
    return `*Konfirmasi pengiriman lokasi Bubu*\n\nTujuan: ${args.targetId}\nKoordinat: ${args.latitude}, ${args.longitude}\nLabel: ${args.title || '-'}\n\n${confirmHint}`;
  }
  if (toolName === 'send_whatsapp_contact') {
    return `*Konfirmasi pengiriman kontak Bubu*\n\nTujuan: ${args.targetId}\nNama: ${args.fullName}\nTelepon: ${args.phoneNumber}${args.organization ? `\nOrganisasi: ${args.organization}` : ''}\n\n${confirmHint}`;
  }
  if (toolName === 'send_whatsapp_event') {
    const startLabel = args.startTimeIso || (Number.isFinite(Number(args.startTime))
      ? new Date(Number(args.startTime) * 1000).toISOString()
      : '-');
    return `*Konfirmasi pengiriman acara Bubu*\n\nTujuan: ${args.targetId}\nAcara: ${args.name}\nWaktu: ${startLabel}${args.locationName ? `\nLokasi: ${args.locationName}` : ''}${args.description ? `\nDeskripsi: ${args.description}` : ''}\n\n${confirmHint}`;
  }
  return `*Konfirmasi tindakan Bubu*\n\nTujuan: ${args.targetId}\nPesan:\n${args.message}\n\n${confirmHint}`;
}

class ApprovalManager {
  constructor({ db, waha, responseHandler = null, ownerJid, ttlMinutes = 5 }) {
    this.db = db;
    this.waha = waha;
    this.responseHandler = responseHandler || new ResponseHandler({ waha });
    this.ownerJid = ownerJid;
    this.ttlMs = ttlMinutes * 60 * 1000;
  }

  async create({ taskId = null, chatId, requesterId, toolName, args }) {
    const id = crypto.randomBytes(4).toString('hex');
    const expiresAt = new Date(Date.now() + this.ttlMs).toISOString();
    this.db.createApproval({ id, taskId, chatId, requesterId, toolName, arguments: args, expiresAt });
    const prompt = formatApprovalPrompt({ id, toolName, args, ttlMs: this.ttlMs });
    return { pendingApproval: true, approvalId: id, prompt };
  }

  async resolve({ id, actorId, approved }) {
    if (actorId !== this.ownerJid) return { ok: false, reason: 'not_owner' };
    if (!approved) {
      const ok = this.db.denyApproval(id);
      return { ok, sent: false, reason: ok ? null : 'not_pending_or_expired' };
    }
    const item = this.db.claimApproval(id, actorId, this.ownerJid);
    if (!item) return { ok: false, reason: 'not_pending_or_expired' };
    if (!APPROVED_TOOLS.has(item.tool_name)) {
      this.db.finishApproval(id, 'failed', 'Unsupported approved tool');
      return { ok: false, reason: 'unsupported_tool' };
    }
    const targetId = normalizeJid(item.arguments?.targetId);
    if (!VALID_JID.test(targetId)) {
      this.db.finishApproval(id, 'failed', 'Invalid or empty targetId');
      return { ok: false, reason: 'invalid_target' };
    }

    let pollPayload = null;
    let locationPayload = null;
    let contactPayload = null;
    let eventPayload = null;

    if (item.tool_name === 'send_whatsapp_file') {
      const filePath = String(item.arguments?.filePath || '').trim();
      if (!filePath) {
        this.db.finishApproval(id, 'failed', 'Missing filePath for approved file send');
        return { ok: false, reason: 'missing_file' };
      }
      try {
        const stat = await fsp.stat(filePath);
        if (!stat.isFile() || stat.size <= 0) {
          this.db.finishApproval(id, 'failed', 'Approved file does not exist or is empty');
          return { ok: false, reason: 'missing_file' };
        }
      } catch (err) {
        this.db.finishApproval(id, 'failed', `Approved file is unavailable: ${err.message}`);
        return { ok: false, reason: 'missing_file' };
      }
    } else if (item.tool_name === 'send_whatsapp_poll') {
      const pollQuestion = String(item.arguments?.question ?? item.arguments?.name ?? '').trim();
      const rawOptions = Array.isArray(item.arguments?.options) ? item.arguments.options : [];
      const cleanedOptions = rawOptions.map((o) => String(o ?? '').trim()).filter(Boolean);
      const uniqueCount = new Set(cleanedOptions.map((o) => o.toLowerCase())).size;
      if (
        !pollQuestion ||
        rawOptions.length < 2 ||
        rawOptions.length > 12 ||
        cleanedOptions.length !== rawOptions.length ||
        uniqueCount !== cleanedOptions.length
      ) {
        this.db.finishApproval(id, 'failed', 'Approved poll requires a question and 2-12 unique options');
        return { ok: false, reason: 'invalid_arguments' };
      }
      pollPayload = {
        name: pollQuestion,
        options: cleanedOptions,
        multipleAnswers: Boolean(item.arguments?.multipleAnswers),
        ...(item.arguments?.replyTo ? { replyTo: item.arguments.replyTo } : {})
      };
    } else if (item.tool_name === 'send_whatsapp_location') {
      const lat = item.arguments?.latitude;
      const lon = item.arguments?.longitude;
      if (
        typeof lat !== 'number' ||
        typeof lon !== 'number' ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        !Number.isFinite(lon) ||
        lon < -180 ||
        lon > 180
      ) {
        this.db.finishApproval(id, 'failed', 'Approved location requires finite latitude (-90..90) and longitude (-180..180)');
        return { ok: false, reason: 'invalid_arguments' };
      }
      locationPayload = {
        latitude: lat,
        longitude: lon,
        title: item.arguments?.title ? String(item.arguments.title).trim() : '',
        ...(item.arguments?.replyTo ? { replyTo: item.arguments.replyTo } : {})
      };
    } else if (item.tool_name === 'send_whatsapp_contact') {
      const fullName = String(item.arguments?.fullName || '').trim();
      const phoneNumber = String(item.arguments?.phoneNumber || '').trim();
      const digits = phoneNumber.replace(/\D/g, '');
      if (!fullName || digits.length < 6 || digits.length > 20) {
        this.db.finishApproval(id, 'failed', 'Approved contact requires fullName and a valid phoneNumber (6-20 digits)');
        return { ok: false, reason: 'invalid_arguments' };
      }
      const organization = String(item.arguments?.organization || '').trim();
      contactPayload = {
        contact: {
          fullName,
          phoneNumber,
          ...(organization ? { organization } : {})
        },
        options: item.arguments?.replyTo ? { replyTo: item.arguments.replyTo } : {}
      };
    } else if (item.tool_name === 'send_whatsapp_event') {
      const eventName = String(item.arguments?.name || '').trim();
      const rawStart = item.arguments?.startTime;
      const startSec = typeof rawStart === 'number'
        ? Math.trunc(rawStart)
        : (typeof rawStart === 'string' && rawStart.trim() ? Math.trunc(Date.parse(rawStart) / 1000) : NaN);
      const rawEnd = item.arguments?.endTime;
      const endSec = rawEnd === null || rawEnd === undefined || rawEnd === ''
        ? null
        : (typeof rawEnd === 'number' ? Math.trunc(rawEnd) : Math.trunc(Date.parse(rawEnd) / 1000));
      if (!eventName || !Number.isFinite(startSec) || startSec <= 0 ||
          (endSec !== null && (!Number.isFinite(endSec) || endSec <= startSec))) {
        this.db.finishApproval(id, 'failed', 'Approved event requires name and valid startTime');
        return { ok: false, reason: 'invalid_arguments' };
      }
      eventPayload = {
        name: eventName,
        description: item.arguments?.description ? String(item.arguments.description).trim() : '',
        startTime: startSec,
        endTime: endSec,
        locationName: item.arguments?.locationName ? String(item.arguments.locationName).trim() : '',
        extraGuestsAllowed: Boolean(item.arguments?.extraGuestsAllowed),
        ...(item.arguments?.replyTo ? { replyTo: item.arguments.replyTo } : {})
      };
    } else if (!String(item.arguments?.message || '').trim()) {
      this.db.finishApproval(id, 'failed', 'Approved message is empty');
      return { ok: false, reason: 'invalid_arguments' };
    }
    try {
      if (item.tool_name === 'send_whatsapp_file') {
        await this.responseHandler.sendFile(item.arguments.filePath, targetId, {
          filename: item.arguments.filename,
          mimetype: item.arguments.mimetype,
          caption: item.arguments.caption || ''
        });
      } else if (item.tool_name === 'send_whatsapp_poll') {
        const pollReceipt = await this.responseHandler.sendPoll(targetId, pollPayload);
        if (pollReceipt?.messageId && typeof this.db?.savePoll === 'function') {
          try {
            this.db.savePoll({
              pollMessageId: pollReceipt.messageId,
              chatId: targetId,
              scope: targetId.endsWith('@g.us') ? 'group' : 'personal',
              question: pollPayload.name,
              options: pollPayload.options,
              multipleAnswers: Boolean(pollPayload.multipleAnswers)
            });
          } catch {
            // Non-fatal metadata persistence after approved send succeeds.
          }
        }
      } else if (item.tool_name === 'send_whatsapp_location') {
        await this.responseHandler.sendLocation(targetId, locationPayload);
      } else if (item.tool_name === 'send_whatsapp_contact') {
        await this.responseHandler.sendContactVcard(targetId, [contactPayload.contact], contactPayload.options);
      } else if (item.tool_name === 'send_whatsapp_event') {
        const eventReceipt = await this.responseHandler.sendEvent(targetId, eventPayload);
        if (eventReceipt?.messageId && typeof this.db?.saveWhatsappEvent === 'function') {
          try {
            this.db.saveWhatsappEvent({
              eventMessageId: eventReceipt.messageId,
              chatId: targetId,
              scope: targetId.endsWith('@g.us') ? 'group' : 'personal',
              name: eventPayload.name,
              description: eventPayload.description,
              startTime: eventPayload.startTime,
              endTime: eventPayload.endTime,
              locationName: eventPayload.locationName,
              extraGuestsAllowed: Boolean(eventPayload.extraGuestsAllowed)
            });
          } catch {
            // Non-fatal metadata persistence after approved send succeeds.
          }
        }
      } else {
        const sendOpts = {};
        if (item.arguments?.replyTo) sendOpts.replyTo = item.arguments.replyTo;
        if (Array.isArray(item.arguments?.mentions) && item.arguments.mentions.length > 0) {
          sendOpts.mentions = item.arguments.mentions;
        }
        const hasSendOpts = Object.keys(sendOpts).length > 0;
        await (hasSendOpts
          ? this.responseHandler.sendText(item.arguments.message, targetId, sendOpts)
          : this.responseHandler.sendText(item.arguments.message, targetId));
      }
      this.db.finishApproval(id, 'approved');
      return { ok: true, sent: true };
    } catch (error) {
      if (error?.deliveryStatus === 'failed') {
        this.db.finishApproval(id, 'failed', error.message);
        return { ok: false, reason: 'send_failed' };
      }
      // Network timeout can leave remote delivery ambiguous. Never auto-retry a send.
      this.db.finishApproval(id, 'uncertain', error.message);
      return { ok: false, reason: 'send_result_uncertain' };
    }
  }
}

module.exports = { ApprovalManager, formatApprovalPrompt, APPROVED_TOOLS };
