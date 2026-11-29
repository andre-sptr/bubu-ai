const axios = require('axios');
const { normalizeJid } = require('../../config/env');

const WAHA_SESSION_STATUSES = Object.freeze([
  'UNKNOWN',
  'WORKING',
  'STARTING',
  'SCAN_QR_CODE',
  'STOPPED',
  'FAILED'
]);

const DEGRADED_STATUSES = new Set(['FAILED', 'STOPPED', 'SCAN_QR_CODE']);
const AUTO_RESTART_ELIGIBLE_STATUSES = new Set(['FAILED', 'STOPPED']);

function isSafeAlertWebhookUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  try {
    const parsed = new URL(clean);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function normalizeSessionState(status) {
  const normalized = String(status || '').trim().toUpperCase();
  return normalized || 'UNKNOWN';
}

function extractIdentityString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if (typeof value._serialized === 'string' && value._serialized.trim()) return value._serialized.trim();
    if (typeof value.id === 'string' && value.id.trim()) return value.id.trim();
    if (value.id && typeof value.id === 'object') return extractIdentityString(value.id);
    if (typeof value.jid === 'string' && value.jid.trim()) return value.jid.trim();
    if (typeof value.user === 'string' && value.user.trim()) {
      const server = typeof value.server === 'string' && value.server.trim() ? value.server.trim() : '';
      return server ? `${value.user.trim()}@${server}` : value.user.trim();
    }
  }
  return '';
}

function normalizeBotLid(value) {
  const raw = extractIdentityString(value).toLowerCase();
  if (!raw) return '';
  if (raw.includes('@')) {
    const normalized = normalizeJid(raw);
    return normalized.endsWith('@lid') ? normalized : '';
  }
  const bare = raw.split(':')[0].trim();
  return bare && !/\s/.test(bare) ? `${bare}@lid` : '';
}

class WahaSessionMonitor {
  constructor({ session = 'default', status = 'UNKNOWN', botJid = '', botLid = '' } = {}) {
    this.session = String(session || 'default');
    this.status = normalizeSessionState(status);
    this.botJid = botJid ? normalizeJid(extractIdentityString(botJid)) : '';
    this.botLid = normalizeBotLid(botLid);
    this.ownerLid = '';
    this.updatedAt = null;
    this.degradedSince = DEGRADED_STATUSES.has(this.status) ? new Date().toISOString() : null;
    this.alertSentForIncident = false;
    this.restartAttempts = 0;
    this.lastRestartAt = null;
  }

  rememberOwnerLid(lid) {
    const normalized = normalizeBotLid(lid);
    if (normalized) {
      this.ownerLid = normalized;
    }
    return this.ownerLid;
  }

  getOwnerLid() {
    return this.ownerLid;
  }

  update({ session, status, me } = {}) {
    const previousStatus = this.status;
    if (session) this.session = String(session);
    this.status = normalizeSessionState(status);
    if (me && typeof me === 'object') {
      this.updateBotIdentity(me);
    }
    const nowIso = new Date().toISOString();
    this.updatedAt = nowIso;
    if (DEGRADED_STATUSES.has(this.status)) {
      if (!this.degradedSince) this.degradedSince = nowIso;
    } else if (this.status === 'WORKING') {
      this.degradedSince = null;
    }
    return {
      session: this.session,
      status: this.status,
      previousStatus,
      changed: previousStatus !== this.status,
      degraded: this.isDegraded(),
      botJid: this.botJid,
      botLid: this.botLid,
      updatedAt: this.updatedAt
    };
  }

  updateBotIdentity(identity = {}) {
    if (!identity || typeof identity !== 'object') {
      return { botJid: this.botJid, botLid: this.botLid, changed: false };
    }
    const rawId = extractIdentityString(identity.id ?? identity._serialized ?? identity.jid ?? identity.botJid);
    const nextJid = rawId ? normalizeJid(rawId) : '';
    const nextLid = normalizeBotLid(identity.lid ?? identity.botLid ?? '');
    let changed = false;
    if (nextJid && nextJid !== this.botJid) {
      this.botJid = nextJid;
      changed = true;
    }
    if (nextLid && nextLid !== this.botLid) {
      this.botLid = nextLid;
      changed = true;
    }
    if (changed) {
      this.updatedAt = new Date().toISOString();
    }
    return {
      botJid: this.botJid,
      botLid: this.botLid,
      changed
    };
  }

  getBotIdentities() {
    return {
      botJid: this.botJid,
      botLid: this.botLid
    };
  }

  async syncFromWaha(waha, { logger } = {}) {
    if (!waha || (typeof waha.sessionStatus !== 'function' && typeof waha.getMe !== 'function')) {
      logger?.warn?.('WAHA client unavailable for session sync');
      return { ok: false, snapshot: this.snapshot() };
    }
    try {
      let sessionInfo = null;
      if (typeof waha.sessionStatus === 'function') {
        sessionInfo = await waha.sessionStatus();
        this.update({
          session: sessionInfo?.name || sessionInfo?.session || this.session,
          status: sessionInfo?.status ?? this.status
        });
      }

      let me = sessionInfo?.me && typeof sessionInfo.me === 'object' ? sessionInfo.me : null;
      const hasMeIdentity = Boolean(
        me && (extractIdentityString(me.id ?? me._serialized ?? me.jid) || extractIdentityString(me.lid))
      );
      if (!hasMeIdentity && typeof waha.getMe === 'function') {
        try {
          const meResult = await waha.getMe();
          const candidate = meResult?.me && typeof meResult.me === 'object' ? meResult.me : meResult;
          if (candidate && typeof candidate === 'object') {
            me = candidate;
          }
        } catch (err) {
          logger?.warn?.({ error: err?.message }, 'WAHA getMe fallback failed during session sync');
          if (typeof waha.sessionStatus !== 'function') {
            return { ok: false, snapshot: this.snapshot() };
          }
        }
      }

      if (me && typeof me === 'object') {
        this.updateBotIdentity(me);
      }
      return { ok: true, snapshot: this.snapshot() };
    } catch (err) {
      logger?.warn?.({ error: err?.message }, 'WAHA startup session sync failed');
      return { ok: false, snapshot: this.snapshot() };
    }
  }

  isDegraded() {
    return DEGRADED_STATUSES.has(this.status);
  }

  isHealthy() {
    return !this.isDegraded();
  }

  snapshot() {
    return {
      session: this.session,
      status: this.status,
      healthy: this.isHealthy(),
      degraded: this.isDegraded(),
      botJid: this.botJid,
      botLid: this.botLid,
      degradedSince: this.degradedSince,
      restartAttempts: this.restartAttempts,
      lastRestartAt: this.lastRestartAt,
      updatedAt: this.updatedAt
    };
  }

  async _sendOutOfBandAlert(alertConfig, payload, { httpClient = null, logger = null } = {}) {
    const url = String(alertConfig?.alertWebhookUrl || '').trim();
    if (!isSafeAlertWebhookUrl(url)) return false;
    const client = httpClient || axios;
    const secret = String(alertConfig?.alertWebhookSecret || '').trim();
    try {
      await client.post(url, payload, {
        timeout: 5000,
        maxRedirects: 0,
        headers: {
          'Content-Type': 'application/json',
          ...(secret ? { 'X-Alert-Secret': secret } : {})
        }
      });
      return true;
    } catch (err) {
      logger?.warn?.({ event: payload?.event, error: err?.message }, 'WAHA out-of-band alert delivery failed');
      return false;
    }
  }

  async evaluateHealthAndRecover({
    waha = null,
    alertConfig = null,
    httpClient = null,
    logger = null,
    nowMs = Date.now()
  } = {}) {
    const nowIso = new Date(nowMs).toISOString();

    if (this.status === 'WORKING') {
      let recoveryAlertSent = false;
      if (this.alertSentForIncident) {
        recoveryAlertSent = await this._sendOutOfBandAlert(alertConfig, {
          service: 'bubu-v2',
          event: 'waha_session_recovered',
          session: this.session,
          status: this.status,
          timestamp: nowIso
        }, { httpClient, logger });
        this.alertSentForIncident = false;
      }
      this.degradedSince = null;
      this.restartAttempts = 0;
      this.lastRestartAt = null;
      return { action: recoveryAlertSent ? 'recovered_alert' : 'healthy', recoveryAlertSent };
    }

    if (!this.isDegraded()) {
      return { action: 'healthy', recoveryAlertSent: false };
    }

    if (!this.degradedSince) {
      this.degradedSince = nowIso;
    }
    const sinceMs = Date.parse(this.degradedSince);
    const degradedMs = Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0;
    const graceMs = Math.max(0, Number(alertConfig?.degradedGraceMs ?? 120000));
    if (degradedMs < graceMs) {
      return { action: 'grace_period', degradedMs };
    }

    let restarted = false;
    const autoRestartEnabled = Boolean(alertConfig?.autoRestartEnabled);
    const maxAttempts = Math.min(5, Math.max(1, Number(alertConfig?.autoRestartMaxAttempts ?? 2)));
    const cooldownMs = Math.max(1000, Number(alertConfig?.autoRestartCooldownMs ?? 600000));
    const lastRestartMs = this.lastRestartAt ? Date.parse(this.lastRestartAt) : null;
    const cooldownElapsed = !lastRestartMs || !Number.isFinite(lastRestartMs) || (nowMs - lastRestartMs >= cooldownMs);

    if (autoRestartEnabled &&
        AUTO_RESTART_ELIGIBLE_STATUSES.has(this.status) &&
        typeof waha?.restartSession === 'function' &&
        this.restartAttempts < maxAttempts &&
        cooldownElapsed) {
      this.restartAttempts += 1;
      this.lastRestartAt = nowIso;
      try {
        await waha.restartSession();
        restarted = true;
        logger?.warn?.({
          session: this.session,
          status: this.status,
          attempt: this.restartAttempts
        }, 'Triggered bounded WAHA session auto-restart');
      } catch (err) {
        logger?.warn?.({
          session: this.session,
          status: this.status,
          attempt: this.restartAttempts,
          error: err?.message
        }, 'WAHA session auto-restart failed');
      }
    }

    let alertSent = false;
    if (!this.alertSentForIncident) {
      alertSent = await this._sendOutOfBandAlert(alertConfig, {
        service: 'bubu-v2',
        event: 'waha_session_degraded',
        session: this.session,
        status: this.status,
        degradedSince: this.degradedSince,
        restartAttempts: this.restartAttempts,
        timestamp: nowIso
      }, { httpClient, logger });
      if (alertSent) {
        this.alertSentForIncident = true;
      }
    }

    return {
      action: restarted ? 'restarted' : (alertSent ? 'alerted' : 'degraded_noop'),
      degradedMs,
      restarted,
      alertSent
    };
  }
}

module.exports = {
  WahaSessionMonitor,
  WAHA_SESSION_STATUSES,
  DEGRADED_STATUSES,
  isSafeAlertWebhookUrl
};
