// Environment -> settings. One place that knows every variable (mirrors .env.example).
import fs from 'node:fs';
import path from 'node:path';

export const LEVELS = { error: 0, warn: 1, info: 2, http: 3, verbose: 4, debug: 5, silly: 6 };
export const levelNum = (l) => LEVELS[String(l || '').toLowerCase()] ?? LEVELS.info;

/** Load `.env` from cwd (Node built-in parser) unless disabled. Existing env vars win. */
export function loadDotEnv(file = path.resolve('.env')) {
  if (process.env.LOGTRACK_SKIP_DOTENV === '1') return false;
  if (!fs.existsSync(file)) return false;
  try { process.loadEnvFile(file); return true; } catch { return false; }
}

const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const lvl = (v, d) => (v && LEVELS[String(v).toLowerCase()] !== undefined ? String(v).toLowerCase() : d);

/** Options for createLogger() from env. */
export function loggerOptionsFromEnv(env = process.env) {
  const service = env.SERVICE_NAME || env.npm_package_name || path.basename(process.cwd());
  const nodeEnv = env.NODE_ENV || 'development';
  const spoolDir = env.LOG_SPOOL_DIR || (env.LOG_DIR ? path.join(env.LOG_DIR, 'spool') : '');
  return {
    service,
    env: nodeEnv,
    release: env.RELEASE || env.GIT_SHA || env.RENDER_GIT_COMMIT || env.SOURCE_VERSION || undefined,
    level: lvl(env.LOG_LEVEL, nodeEnv === 'production' ? 'info' : 'debug'),
    format: ['pretty', 'json'].includes(env.LOG_FORMAT) ? env.LOG_FORMAT : nodeEnv === 'production' ? 'json' : 'pretty',
    console: !bool(env.LOG_CONSOLE_OFF),
    file: env.LOG_DIR ? { dir: env.LOG_DIR, maxSizeMB: num(env.LOG_MAX_SIZE_MB, 20), maxFiles: num(env.LOG_MAX_FILES, 10) } : false,
    redact: { keys: list(env.REDACT_KEYS), emails: bool(env.REDACT_EMAILS) },
    logtail: env.LOGTAIL_SOURCE_TOKEN
      ? { sourceToken: env.LOGTAIL_SOURCE_TOKEN, endpoint: env.LOGTAIL_ENDPOINT || undefined, level: lvl(env.LOGTAIL_LEVEL, 'info'), spoolFile: spoolDir ? path.join(spoolDir, 'logtail.jsonl') : null }
      : false,
    sentry: env.SENTRY_DSN
      ? {
          dsn: env.SENTRY_DSN,
          level: lvl(env.SENTRY_LEVEL, 'error'),
          sampleRate: num(env.SENTRY_SAMPLE_RATE, 1),
          maxPerMinute: num(env.SENTRY_MAX_PER_MIN, 60),
          dedupeMs: num(env.SENTRY_DEDUPE_SEC, 60) * 1000,
          spoolFile: spoolDir ? path.join(spoolDir, 'sentry.jsonl') : null,
        }
      : false,
    collector: env.COLLECTOR_URL
      ? { url: env.COLLECTOR_URL, token: env.COLLECTOR_TOKEN || '', level: lvl(env.COLLECTOR_LEVEL, 'http'), spoolFile: spoolDir ? path.join(spoolDir, 'collector.jsonl') : null }
      : false,
  };
}

/** Settings for the collector/dashboard server. */
export function collectorSettingsFromEnv(env = process.env) {
  return {
    port: num(env.PORT, 4600),
    host: env.HOST || '0.0.0.0',
    dbFile: env.DB_FILE || 'data/logtrack.db',
    ingestTokens: list(env.INGEST_TOKENS),
    dashboardUser: env.DASHBOARD_USER || 'admin',
    dashboardPassword: env.DASHBOARD_PASSWORD || '',
    publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
    retentionDays: num(env.RETENTION_DAYS, 14),
    maxBodyMb: num(env.INGEST_MAX_MB, 5),
    alerts: {
      slackWebhookUrl: env.SLACK_WEBHOOK_URL || '',
      discordWebhookUrl: env.DISCORD_WEBHOOK_URL || '',
      teamsWebhookUrl: env.TEAMS_WEBHOOK_URL || '',
      telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
      telegramChatId: env.TELEGRAM_CHAT_ID || '',
      telegramApiBase: env.TELEGRAM_API_BASE || 'https://api.telegram.org',
      webhookUrl: env.ALERT_WEBHOOK_URL || '',
      webhookSecret: env.ALERT_WEBHOOK_SECRET || '',
      onNew: bool(env.ALERT_ON_NEW, true),
      onRegression: bool(env.ALERT_ON_REGRESSION, true),
      spikeCount: num(env.ALERT_SPIKE_COUNT, 20),
      spikeWindowMin: num(env.ALERT_SPIKE_WINDOW_MIN, 5),
      cooldownMin: num(env.ALERT_COOLDOWN_MIN, 30),
      environments: list(env.ALERT_ENVIRONMENTS),
    },
    aiExplain: bool(env.AI_EXPLAIN_NEW_ISSUES, false),
  };
}
