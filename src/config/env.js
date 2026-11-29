const path = require('node:path');

function parseBool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseHour(value, fallback = 7) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 23) return fallback;
  return parsed;
}

function loadConfig(env = process.env) {
  const required = ['SUMOPOD_API_KEY', 'WAHA_BASE_URL', 'WAHA_SESSION', 'OWNER_JID'];
  const missing = required.filter((k) => !String(env[k] || '').trim());
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  const webhookToken = String(env.WAHA_WEBHOOK_TOKEN || '').trim();
  if ((env.NODE_ENV || 'development') === 'production' && !webhookToken) {
    throw new Error('WAHA_WEBHOOK_TOKEN is required in production');
  }

  // Benchmark-informed defaults for the Sumopod catalog supplied by the owner.
  // Optional MODEL_* overrides are available, so routine model selection needs no
  // per-tier capability flags or manual smoke-test configuration.
  const modelDefaults = {
    fast: 'gemini/gemini-3.5-flash-lite',
    balanced: 'deepseek-v4-pro',
    reasoning: 'deepseek-v4-pro',
    coding: 'deepseek-v4-pro',
    summary: 'deepseek-v4-pro'
  };
  const models = {};
  for (const [tier, defaultId] of Object.entries(modelDefaults)) {
    const envKey = `MODEL_${tier.toUpperCase()}`;
    models[tier] = {
      id: String(env[envKey] || defaultId).trim(),
      supportsTools: true,
      supportsVision: false
    };
  }
  models.vision = {
    id: String(env.MODEL_VISION || 'deepseek-flash').trim(),
    supportsTools: true,
    supportsVision: true
  };

  return Object.freeze({
    nodeEnv: env.NODE_ENV || 'development',
    host: env.HOST || '127.0.0.1',
    port: parsePositiveInt(env.PORT, 3088),
    logLevel: env.LOG_LEVEL || 'info',
    appTimezone: String(env.APP_TIMEZONE || 'Asia/Jakarta').trim() || 'Asia/Jakarta',
    databasePath: path.resolve(env.DATABASE_PATH || './data/bubu.sqlite'),
    storageDir: path.resolve(env.STORAGE_DIR || './storage'),
    ownerJid: normalizeJid(env.OWNER_JID),
    botJid: normalizeJid(env.BOT_JID || ''),
    groupPolicy: env.GROUP_POLICY || 'all',
    groupRequireMention: parseBool(env.GROUP_REQUIRE_MENTION, true),
    groupMediaRequireMention: parseBool(env.GROUP_MEDIA_REQUIRE_MENTION, true),
    groupProactiveEnabled: parseBool(env.GROUP_PROACTIVE_ENABLED, false),
    groupPassiveHistory: parseBool(env.GROUP_PASSIVE_HISTORY, true),
    groupPassiveBufferSize: Math.min(100, Math.max(5, parsePositiveInt(env.GROUP_PASSIVE_BUFFER_SIZE, 40))),
    briefing: {
      enabled: parseBool(env.DAILY_BRIEFING_ENABLED, false),
      hour: parseHour(env.DAILY_BRIEFING_HOUR, 7)
    },
    waha: {
      baseUrl: String(env.WAHA_BASE_URL).trim().replace(/\/+$/, ''),
      session: String(env.WAHA_SESSION).trim(),
      apiKey: String(env.WAHA_API_KEY || '').trim(),
      webhookToken,
      webhookHeader: (String(env.WAHA_WEBHOOK_HEADER || 'x-webhook-token').trim() || 'x-webhook-token').toLowerCase(),
      webhookHmacSecret: String(env.WAHA_WEBHOOK_HMAC_SECRET || '').trim(),
      timeoutMs: parsePositiveInt(env.WAHA_TIMEOUT_MS, 15000),
      mediaTimeoutMs: parsePositiveInt(env.WAHA_MEDIA_TIMEOUT_MS, 60000),
      typingKeepaliveMs: parsePositiveInt(env.WAHA_TYPING_KEEPALIVE_MS, 12000),
      progressReactions: parseBool(env.PROGRESS_REACTIONS_ENABLED, true),
      autoRejectCalls: parseBool(env.WAHA_AUTO_REJECT_CALLS, false),
      callRejectMessage: String(
        env.WAHA_CALL_REJECT_MESSAGE ||
        'Maaf, Bubu tidak dapat menerima panggilan suara atau video. Silakan kirim pesan teks atau voice note ya.'
      ).trim(),
      callReplyCooldownMs: parsePositiveInt(env.WAHA_CALL_REPLY_COOLDOWN_MS, 300000),
      alertWebhookUrl: String(env.WAHA_ALERT_WEBHOOK_URL || '').trim(),
      alertWebhookSecret: String(env.WAHA_ALERT_WEBHOOK_SECRET || '').trim(),
      degradedGraceMs: parsePositiveInt(env.WAHA_DEGRADED_GRACE_MS, 120000),
      autoRestartEnabled: parseBool(env.WAHA_AUTO_RESTART_ENABLED, false),
      autoRestartMaxAttempts: Math.min(5, Math.max(1, parsePositiveInt(env.WAHA_AUTO_RESTART_MAX_ATTEMPTS, 2))),
      autoRestartCooldownMs: parsePositiveInt(env.WAHA_AUTO_RESTART_COOLDOWN_MS, 600000)
    },
    search: {
      tavilyApiKey: env.TAVILY_API_KEY || '',
      maxResults: Math.min(10, Math.max(1, parsePositiveInt(env.WEB_SEARCH_MAX_RESULTS, 5)))
    },
    documents: {
      maxFileBytes: Math.min(30 * 1024 * 1024, Math.max(1024 * 1024, parsePositiveInt(env.MAX_DOCUMENT_BYTES, 15 * 1024 * 1024))),
      maxExtractChars: Math.min(100000, Math.max(5000, parsePositiveInt(env.MAX_DOCUMENT_CHARS, 50000))),
      ocrEnabled: parseBool(env.DOCUMENT_OCR_ENABLED, true),
      maxPdfOcrPages: Math.min(25, Math.max(1, parsePositiveInt(env.MAX_PDF_OCR_PAGES, 10))),
      pdfRenderDpi: Math.min(300, Math.max(72, parsePositiveInt(env.PDF_RENDER_DPI, 150))),
      pdftoppmBin: env.PDFTOPPM_BIN || 'pdftoppm',
      ghostscriptBin: env.GHOSTSCRIPT_BIN || 'gs'
    },
    media: {
      enabled: parseBool(env.MEDIA_INTELLIGENCE_ENABLED, true),
      visionEnabled: parseBool(env.MEDIA_VISION_ENABLED, true),
      maxFileBytes: Math.min(50 * 1024 * 1024, Math.max(1024 * 1024, parsePositiveInt(env.MAX_MEDIA_BYTES, 25 * 1024 * 1024))),
      maxVisionBytes: Math.min(10 * 1024 * 1024, Math.max(256 * 1024, parsePositiveInt(env.MAX_VISION_IMAGE_BYTES, 4 * 1024 * 1024))),
      maxVisionDimension: Math.min(2048, Math.max(256, parsePositiveInt(env.MAX_VISION_IMAGE_DIMENSION, 1280))),
      maxAudioSeconds: Math.min(1800, Math.max(30, parsePositiveInt(env.MAX_AUDIO_SECONDS, 900))),
      maxVideoSeconds: Math.min(300, Math.max(10, parsePositiveInt(env.MAX_VIDEO_SECONDS, 180))),
      maxVideoFrames: Math.min(12, Math.max(1, parsePositiveInt(env.MAX_VIDEO_FRAMES, 8))),
      tesseractBin: env.TESSERACT_BIN || 'tesseract',
      ffmpegBin: env.FFMPEG_BIN || 'ffmpeg',
      ffprobeBin: env.FFPROBE_BIN || 'ffprobe',
      whisperBin: env.WHISPER_BIN !== undefined ? env.WHISPER_BIN : '/opt/whisper.cpp/build/bin/whisper-cli',
      whisperModelPath: env.WHISPER_MODEL_PATH !== undefined ? env.WHISPER_MODEL_PATH : '/opt/whisper.cpp/models/ggml-base.bin',
      whisperLanguage: env.WHISPER_LANGUAGE || 'auto',
      whisperVadModelPath: env.WHISPER_VAD_MODEL_PATH !== undefined ? env.WHISPER_VAD_MODEL_PATH : '/opt/whisper.cpp/models/ggml-silero-v6.2.0.bin',
      piperBin: env.PIPER_BIN !== undefined ? env.PIPER_BIN : '/opt/piper-venv/bin/piper',
      piperModelPath: env.PIPER_MODEL_PATH !== undefined ? env.PIPER_MODEL_PATH : '/opt/piper-voices/id_ID-news_tts-medium.onnx',
      voiceReplyDefault: parseBool(env.VOICE_REPLY_DEFAULT, false)
    },
    sumopod: {
      baseUrl: (env.SUMOPOD_BASE_URL || 'https://ai.sumopod.com/v1').replace(/\/+$/, ''),
      apiKey: env.SUMOPOD_API_KEY,
      timeoutMs: parsePositiveInt(env.SUMOPOD_TIMEOUT_MS, 60000),
      promptCaching: parseBool(env.SUMOPOD_PROMPT_CACHING, false),
      models
    },
    telemetry: {
      usdToIdr: parsePositiveInt(env.USD_TO_IDR_RATE, 16500)
    },
    inbox: {
      pollMs: Math.min(5000, Math.max(100, parsePositiveInt(env.INBOX_POLL_MS, 500))),
      maxAttempts: Math.min(10, Math.max(1, parsePositiveInt(env.INBOX_MAX_ATTEMPTS, 5))),
      staleMs: Math.min(600000, Math.max(30000, parsePositiveInt(env.INBOX_STALE_MS, 120000)))
    },
    agent: {
      enabled: parseBool(env.AGENT_ENABLED, true),
      maxRounds: parsePositiveInt(env.AGENT_MAX_ROUNDS, 5),
      maxToolCalls: parsePositiveInt(env.AGENT_MAX_TOOL_CALLS, 8),
      maxToolResultChars: parsePositiveInt(env.AGENT_MAX_TOOL_RESULT_CHARS, 12000),
      maxOutputTokens: Math.min(8192, Math.max(1024, parsePositiveInt(env.AGENT_MAX_OUTPUT_TOKENS, 4096))),
      taskTimeoutMs: parsePositiveInt(env.AGENT_TASK_TIMEOUT_MS, 90000),
      toolTimeoutMs: parsePositiveInt(env.AGENT_TOOL_TIMEOUT_MS, 15000),
      maxConcurrentJobs: parsePositiveInt(env.AGENT_MAX_CONCURRENT_JOBS, 1),
      messageRateLimit: parsePositiveInt(env.MESSAGE_RATE_LIMIT, 10),
      messageRateWindowMs: parsePositiveInt(env.MESSAGE_RATE_WINDOW_MS, 60000),
      approvalTtlMinutes: parsePositiveInt(env.APPROVAL_TTL_MINUTES, 5),
      asyncMemoryCapture: parseBool(env.AGENT_ASYNC_MEMORY_CAPTURE, true)
    },
    visualizer: {
      enabled: parseBool(env.VISUALIZER_ENABLED, true),
      accessToken: String(env.VISUALIZER_ACCESS_TOKEN || '').trim(),
      maxSseClients: Math.min(100, Math.max(1, parsePositiveInt(env.VISUALIZER_MAX_SSE_CLIENTS, 30)))
    }
  });
}

function normalizeJid(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (/^\d+(?::\d+)?@c\.us$/.test(raw)) return `${raw.split('@')[0].split(':')[0]}@c.us`;
  if (/^\d+(?::\d+)?@s\.whatsapp\.net$/.test(raw)) return `${raw.split('@')[0].split(':')[0]}@c.us`;
  if (/^[^:@\s]+(?::\d+)?@lid$/.test(raw)) return `${raw.split('@')[0].split(':')[0]}@lid`;
  if (/^\d{8,15}$/.test(raw)) return `${raw}@c.us`;
  return raw;
}

module.exports = { loadConfig, normalizeJid, parseBool, parsePositiveInt, parseHour };
