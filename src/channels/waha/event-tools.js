const { z } = require('../../utils/zod-loader');
const { normalizeJid } = require('../../config/env');
const { ResponseHandler } = require('../response-handler');
const { assertSameChatMessageId } = require('./waha-tools');

function preSendError(message) {
  return Object.assign(new Error(message), { deliveryStatus: 'failed' });
}

function parseEventTimes(startTimeIso, endTimeIso = null) {
  const startMs = Date.parse(startTimeIso);
  if (!Number.isFinite(startMs) || startMs <= Date.now()) {
    throw preSendError('startTime harus berupa timestamp ISO-8601 yang valid dan berada di masa depan.');
  }
  let endSec = null;
  if (endTimeIso !== undefined && endTimeIso !== null && String(endTimeIso).trim() !== '') {
    const endMs = Date.parse(endTimeIso);
    if (!Number.isFinite(endMs) || endMs <= startMs) {
      throw preSendError('endTime harus lebih besar daripada startTime.');
    }
    endSec = Math.trunc(endMs / 1000);
  }
  return {
    startTime: Math.trunc(startMs / 1000),
    endTime: endSec
  };
}

/**
 * Create Stage 7C native WhatsApp Calendar Events and Pinning tools.
 * Kept separate from `createWahaTools()` so the 14-tool Phase 4 contract remains invariant.
 */
function createEventTools({
  waha = null,
  responseHandler = null,
  approvalManager = null,
  db = null,
  config = null
} = {}) {
  const delivery = responseHandler || (waha ? new ResponseHandler({ waha }) : null);
  const ownerJid = config?.ownerJid ? normalizeJid(config.ownerJid) : '';

  const assertGroupOwnerIfConfigured = (ctx, verb) => {
    if (ctx?.scope === 'group' && ownerJid && normalizeJid(ctx?.requesterId) !== ownerJid) {
      throw preSendError(`Hanya pemilik Bubu yang dapat ${verb} di grup.`);
    }
  };

  return [
    {
      name: 'send_event',
      description: 'Send a native WhatsApp Calendar Event invitation card (with RSVP support) to the current chat. Use ISO-8601 with timezone for startTime and optional endTime.',
      scopes: ['personal', 'group'],
      group: 'waha',
      risk: 'external',
      schema: z.object({
        name: z.string().min(1).max(200).refine((v) => v.trim().length > 0, 'Event name is required'),
        startTime: z.string().datetime({ offset: true }),
        endTime: z.string().datetime({ offset: true }).optional(),
        description: z.string().max(2000).optional(),
        locationName: z.string().max(200).optional(),
        extraGuestsAllowed: z.boolean().optional(),
        replyToCurrent: z.boolean().optional()
      }).strict(),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: 'Event title' },
          startTime: { type: 'string', description: 'ISO-8601 start time with timezone, e.g. 2026-11-28T19:00:00+07:00' },
          endTime: { type: 'string', description: 'Optional ISO-8601 end time with timezone' },
          description: { type: 'string', description: 'Optional event agenda or notes' },
          locationName: { type: 'string', description: 'Optional meeting place or link label' },
          extraGuestsAllowed: { type: 'boolean', description: 'Allow guests to bring +1 attendees (default false)' },
          replyToCurrent: { type: 'boolean', description: 'Quote the current incoming message when sending the event' }
        },
        required: ['name', 'startTime']
      },
      execute: async ({
        name,
        startTime,
        endTime,
        description = '',
        locationName = '',
        extraGuestsAllowed = false,
        replyToCurrent = false
      }, ctx) => {
        if (!ctx?.chatId) throw preSendError('Target chatId is required.');
        if (!delivery || typeof delivery.sendEvent !== 'function') {
          throw preSendError('WAHA event delivery is unavailable.');
        }
        const times = parseEventTimes(startTime, endTime);
        const cleanName = name.trim();
        const cleanDesc = description ? description.trim() : '';
        const cleanLoc = locationName ? locationName.trim() : '';
        const replyTo = replyToCurrent && ctx.incomingMessageId ? ctx.incomingMessageId : undefined;
        const receipt = await delivery.sendEvent(ctx.chatId, {
          name: cleanName,
          description: cleanDesc,
          startTime: times.startTime,
          endTime: times.endTime,
          locationName: cleanLoc,
          extraGuestsAllowed: Boolean(extraGuestsAllowed),
          ...(replyTo ? { replyTo } : {})
        });
        if (receipt?.messageId && typeof db?.saveWhatsappEvent === 'function') {
          try {
            db.saveWhatsappEvent({
              eventMessageId: receipt.messageId,
              chatId: ctx.chatId,
              scope: ctx.scope || (ctx.chatId.endsWith('@g.us') ? 'group' : 'personal'),
              name: cleanName,
              description: cleanDesc,
              startTime: times.startTime,
              endTime: times.endTime,
              locationName: cleanLoc,
              extraGuestsAllowed: Boolean(extraGuestsAllowed)
            });
          } catch {
            // Non-fatal after remote event send succeeds.
          }
        }
        return {
          ok: true,
          sent: true,
          deliveryStatus: 'sent',
          chatId: ctx.chatId,
          name: cleanName,
          startTime: times.startTime,
          endTime: times.endTime,
          locationName: cleanLoc,
          messageId: receipt?.messageId || null
        };
      }
    },
    {
      name: 'send_whatsapp_event',
      description: 'Request owner confirmation to send a native WhatsApp Calendar Event invitation card to a target contact or group.',
      scopes: ['personal'],
      group: 'waha',
      risk: 'external',
      requiresApproval: true,
      schema: z.object({
        targetId: z.string().min(5).max(100),
        name: z.string().min(1).max(200).refine((v) => v.trim().length > 0, 'Event name is required'),
        startTime: z.string().datetime({ offset: true }),
        endTime: z.string().datetime({ offset: true }).optional(),
        description: z.string().max(2000).optional(),
        locationName: z.string().max(200).optional(),
        extraGuestsAllowed: z.boolean().optional(),
        replyTo: z.string().min(1).max(200).optional()
      }).strict(),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          targetId: { type: 'string', description: 'Target WhatsApp JID (e.g. 628xxx@c.us or 120363xxx@g.us)' },
          name: { type: 'string', description: 'Event title' },
          startTime: { type: 'string', description: 'ISO-8601 start time with timezone' },
          endTime: { type: 'string', description: 'Optional ISO-8601 end time with timezone' },
          description: { type: 'string', description: 'Optional event details' },
          locationName: { type: 'string', description: 'Optional place or online meeting label' },
          extraGuestsAllowed: { type: 'boolean', description: 'Allow extra guests (default false)' },
          replyTo: { type: 'string', description: 'Optional message ID to reply to in the target chat' }
        },
        required: ['targetId', 'name', 'startTime']
      },
      execute: async (args, ctx) => {
        if (ctx?.scope !== 'personal') {
          throw preSendError('send_whatsapp_event hanya tersedia pada workspace personal.');
        }
        if (!approvalManager || typeof approvalManager.create !== 'function') {
          throw preSendError('ApprovalManager tidak tersedia untuk send_whatsapp_event.');
        }
        const times = parseEventTimes(args.startTime, args.endTime);
        return approvalManager.create({
          taskId: ctx.taskId,
          chatId: ctx.chatId,
          requesterId: ctx.requesterId,
          toolName: 'send_whatsapp_event',
          args: {
            targetId: args.targetId.trim(),
            name: args.name.trim(),
            startTime: times.startTime,
            startTimeIso: args.startTime.trim(),
            ...(times.endTime ? { endTime: times.endTime, endTimeIso: args.endTime.trim() } : {}),
            ...(args.description?.trim() ? { description: args.description.trim() } : {}),
            ...(args.locationName?.trim() ? { locationName: args.locationName.trim() } : {}),
            extraGuestsAllowed: Boolean(args.extraGuestsAllowed),
            ...(args.replyTo ? { replyTo: args.replyTo } : {})
          }
        });
      }
    },
    {
      name: 'get_event_rsvps',
      description: 'Inspect recorded RSVP responses (GOING, NOT_GOING, MAYBE) for a WhatsApp Calendar Event in the current workspace (defaults to the latest event).',
      scopes: ['personal', 'group'],
      group: 'waha',
      readOnly: true,
      risk: 'low',
      schema: z.object({
        eventMessageId: z.string().min(1).max(200).optional()
      }).strict(),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          eventMessageId: { type: 'string', description: 'Optional WhatsApp event message ID; omits to inspect the latest event' }
        }
      },
      execute: async ({ eventMessageId } = {}, ctx) => {
        if (!db || typeof db.getWhatsappEventRsvps !== 'function') {
          return { found: false, reason: 'event_store_unavailable' };
        }
        return db.getWhatsappEventRsvps({
          eventMessageId: eventMessageId || null,
          chatId: ctx?.chatId || null,
          scope: ctx?.scope || 'group'
        });
      }
    },
    {
      name: 'pin_message',
      description: 'Pin a WhatsApp message in the current chat for 24h, 7d (default), or 30d. In groups, only the owner can pin messages.',
      scopes: ['personal', 'group'],
      group: 'waha',
      risk: 'external',
      schema: z.object({
        messageId: z.string().min(1).max(200).refine((v) => v.trim().length > 0, 'messageId is required'),
        durationHours: z.union([z.literal(24), z.literal(168), z.literal(720)]).optional()
      }).strict(),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', description: 'Message ID in the current chat to pin' },
          durationHours: {
            type: 'integer',
            enum: [24, 168, 720],
            description: 'Pin duration in hours: 24 (1 day), 168 (7 days, default), or 720 (30 days)'
          }
        },
        required: ['messageId']
      },
      execute: async ({ messageId, durationHours = 168 }, ctx) => {
        if (!ctx?.chatId) throw preSendError('Target chatId is required.');
        assertGroupOwnerIfConfigured(ctx, 'menyematkan pesan');
        if (!delivery || typeof delivery.pinMessage !== 'function') {
          throw preSendError('WAHA pin message delivery is unavailable.');
        }
        const targetMessageId = assertSameChatMessageId(messageId, ctx.chatId);
        const durationSeconds = durationHours * 3600;
        await delivery.pinMessage(ctx.chatId, targetMessageId, durationSeconds);
        return {
          ok: true,
          pinned: true,
          deliveryStatus: 'sent',
          chatId: ctx.chatId,
          targetMessageId,
          durationHours,
          durationSeconds
        };
      }
    },
    {
      name: 'unpin_message',
      description: 'Unpin a previously pinned WhatsApp message in the current chat. In groups, only the owner can unpin messages.',
      scopes: ['personal', 'group'],
      group: 'waha',
      risk: 'external',
      schema: z.object({
        messageId: z.string().min(1).max(200).refine((v) => v.trim().length > 0, 'messageId is required')
      }).strict(),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', description: 'Message ID in the current chat to unpin' }
        },
        required: ['messageId']
      },
      execute: async ({ messageId }, ctx) => {
        if (!ctx?.chatId) throw preSendError('Target chatId is required.');
        assertGroupOwnerIfConfigured(ctx, 'melepas sematan pesan');
        if (!delivery || typeof delivery.unpinMessage !== 'function') {
          throw preSendError('WAHA unpin message delivery is unavailable.');
        }
        const targetMessageId = assertSameChatMessageId(messageId, ctx.chatId);
        await delivery.unpinMessage(ctx.chatId, targetMessageId);
        return {
          ok: true,
          unpinned: true,
          deliveryStatus: 'sent',
          chatId: ctx.chatId,
          targetMessageId
        };
      }
    }
  ];
}

module.exports = { createEventTools };
