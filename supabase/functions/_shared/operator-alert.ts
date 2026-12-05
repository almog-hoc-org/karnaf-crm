// One place from which the CRM talks to its *operator* (as opposed to its
// leads). Fans out to WhatsApp, email and Telegram, records every attempt in
// `operator_alerts`, and throttles by subject so a standing problem is
// reported once rather than once per worker tick.
//
// Why this exists: before it, the only operator channel was Telegram, and
// Telegram was never configured in production — so all ten alert call sites
// were silent no-ops. Nothing in the system noticed. The owner's report was
// "אפס התראות", and the code agreed with him.
//
// Which channels may fire, and from which severity, is decided by the
// database row crm_config.notifications (alert-policy.ts, migration 145),
// not by which secrets exist. The owner switched WhatsApp and email off on
// 28.11 and kept Telegram for error/critical only; a secret only makes a
// channel *possible*. Every alert, sent or silenced, is still recorded in
// operator_alerts, and a silenced one counts for the throttle and the
// digest watermark exactly like a sent one (suppressed_reason).
//
// Env (all optional; each channel is independently skipped when unset):
//   ALERT_WHATSAPP_TO  — international digits, no plus, e.g. 972559966175
//   RESEND_API_KEY     — from resend.com/api-keys, "Sending access"
//   ALERT_EMAIL_TO     — inbox that receives alerts; falls back to the
//                        email channel's forwardTo (the owner's inbox)
//   ALERT_EMAIL_FROM   — alerts@<verified domain>; falls back to the email
//                        channel's sender (info@karnafnadlan.com), which is
//                        on the verified domain anyway. Production ran for
//                        weeks with RESEND_API_KEY set and no FROM, so every
//                        email alert was skipped as `no_alert_email_from`.
//   TELEGRAM_BOT_TOKEN + TELEGRAM_ALERT_CHAT_ID — the pre-existing channel

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.117.2';
import { optional } from './env.ts';
import { log } from './logger.ts';
import { notifyTelegram, type AlertSeverity } from './notify-telegram.ts';
import { sendWhatsAppTemplate, sendWhatsAppText } from './whatsapp-provider.ts';
import { isFreeformAllowed } from './conversation-window.ts';
import { normalizeIsraeliPhone, toWhatsAppPhone } from './phone.ts';
import { type EmailChannelConfig, formatFromAddress, loadEmailChannel } from './email-channel.ts';
import {
  ALERT_CHANNELS, type AlertChannel, DEFAULT_NOTIFICATIONS, decideAlertPolicy, finalSuppression,
  type NotificationsConfig, notificationsWhenUnreadable, resolveNotifications, skippedByPolicy,
  type SuppressedReason,
} from './alert-policy.ts';

export type { AlertSeverity };
export type { AlertChannel, NotificationsConfig, SuppressedReason };

export interface OperatorAlert {
  /** Coarse family, used for the digest watermark and the ops view. */
  kind: string;
  /**
   * Identity of the *subject*, not of the message. Two alerts about the
   * same stuck lead share a dedupe key and the second is dropped inside
   * the throttle window, however differently it is worded.
   */
  dedupeKey: string;
  severity: AlertSeverity;
  title: string;
  lines?: string[];
  link?: string;
  correlationId?: string;
  /**
   * Minutes to stay quiet about this dedupeKey after a successful send.
   * 0 disables throttling (self-tests, digests that already gate
   * themselves on having new content).
   */
  throttleMinutes?: number;
}

export interface ChannelResult {
  ok: boolean;
  skipped?: string;
  detail?: string;
  /** Provider message id (WhatsApp): lets a later delivery receipt mark
   *  an alert Meta accepted but then refused (131049, 131047). */
  messageId?: string;
  /** Filled in by the receipt reconciliation, e.g. "failed:131049". */
  receipt?: string;
}

export interface OperatorAlertResult {
  delivered: boolean;
  throttled: boolean;
  /** Set when the owner's policy, not a provider, kept the alert from going out. */
  suppressed: SuppressedReason | null;
  channels: Record<string, ChannelResult>;
}

const DEFAULT_THROTTLE_MINUTES = 60;

// WhatsApp template body params must be a single line (Meta #132018) and the
// fallback template's {{1}} is not unbounded. Keep the one-liner well inside.
const TEMPLATE_PARAM_LIMIT = 600;

/** Where email alerts go and who sends them: env first, email channel config as fallback. */
function emailAlertAddresses(cfg: EmailChannelConfig | null): { to: string; from: string } {
  const to = optional('ALERT_EMAIL_TO') || cfg?.forwardTo || '';
  const from = optional('ALERT_EMAIL_FROM') || (cfg?.fromEmail ? formatFromAddress({ ...cfg, fromName: `${cfg.fromName || 'קרנף CRM'} · התראות` }) : '');
  return { to, from };
}

export interface ChannelStatus {
  /** The secrets this channel needs exist. */
  configured: boolean;
  /** crm_config.notifications lets it fire. */
  enabled: boolean;
}

/** Per channel: can it send (secrets) and may it send (policy)? Used by ops-status and the self-test. */
export function alertChannelStatus(
  cfg: EmailChannelConfig | null = null,
  notifications: NotificationsConfig = DEFAULT_NOTIFICATIONS,
): Record<AlertChannel, ChannelStatus> {
  const email = emailAlertAddresses(cfg);
  const configured: Record<AlertChannel, boolean> = {
    whatsapp: Boolean(optional('ALERT_WHATSAPP_TO')),
    email: Boolean(optional('RESEND_API_KEY') && email.to && email.from),
    telegram: Boolean(optional('TELEGRAM_BOT_TOKEN') && optional('TELEGRAM_ALERT_CHAT_ID')),
  };
  const status = {} as Record<AlertChannel, ChannelStatus>;
  for (const channel of ALERT_CHANNELS) {
    status[channel] = { configured: configured[channel], enabled: notifications.channels[channel] };
  }
  return status;
}

/** Channels that both can and may send. */
export function activeChannelNames(status: Record<AlertChannel, ChannelStatus>): AlertChannel[] {
  return ALERT_CHANNELS.filter((channel) => status[channel].configured && status[channel].enabled);
}

/**
 * The owner's policy row. A missing row means the pre-145 defaults. A row
 * that cannot be READ (a database error) does not: the moment a worker
 * reports "my queries are failing" is the moment this read fails too, and
 * falling back to "every channel" then would send to exactly the WhatsApp
 * and email the owner switched off. It falls back to Telegram, failures
 * only (notificationsWhenUnreadable).
 */
export async function loadNotifications(supabase: SupabaseClient): Promise<NotificationsConfig> {
  try {
    const { data, error } = await supabase
      .from('crm_config').select('config_value').eq('config_key', 'notifications').maybeSingle();
    if (error) throw error;
    return resolveNotifications(data?.config_value);
  } catch (err) {
    log.warn('operator_alert_policy_read_failed', { fn: 'operator-alert', err: String(err) });
    return notificationsWhenUnreadable();
  }
}

/**
 * Compose, throttle, send and record. Never throws: an alert failing must
 * not take down the worker that raised it.
 */
export async function notifyOperator(
  supabase: SupabaseClient,
  alert: OperatorAlert,
): Promise<OperatorAlertResult> {
  const throttleMinutes = alert.throttleMinutes ?? DEFAULT_THROTTLE_MINUTES;
  try {
    if (throttleMinutes > 0 && await isThrottled(supabase, alert.dedupeKey, throttleMinutes)) {
      return { delivered: false, throttled: true, suppressed: null, channels: {} };
    }
  } catch (err) {
    // A throttle-table failure must not silence the alert — err towards
    // sending. A duplicate message is a far cheaper mistake than a missed one.
    log.warn('operator_alert_throttle_check_failed', {
      fn: 'operator-alert', dedupeKey: alert.dedupeKey, err: String(err),
    });
  }

  const body = composeBody(alert);
  const oneLine = composeOneLine(alert);

  // The email channel config supplies the fallback sender/recipient and the
  // notifications row says which channels may fire at all. A failure to
  // read either must not stop the alert (see loadNotifications for what an
  // unreadable policy falls back to).
  const [emailCfg, notifications] = await Promise.all([
    loadEmailChannel(supabase).catch(() => null),
    loadNotifications(supabase),
  ]);
  const policy = decideAlertPolicy({ kind: alert.kind, severity: alert.severity, config: notifications });
  const heldBack = (): ChannelResult => ({ ok: false, skipped: skippedByPolicy(policy) });

  const [whatsapp, email, telegram] = await Promise.all([
    policy.channels.whatsapp ? sendWhatsAppAlert(supabase, alert, oneLine) : heldBack(),
    policy.channels.email ? sendEmailAlert(alert, body, emailCfg) : heldBack(),
    policy.channels.telegram ? sendTelegramAlert(alert) : heldBack(),
  ]);

  const channels: Record<string, ChannelResult> = { whatsapp, email, telegram };
  const delivered = Object.values(channels).some((c) => c.ok);
  // The policy's verdict, or `no_configured_channel` when every enabled
  // channel is missing its secrets and nothing was even attempted.
  const suppressed = finalSuppression(policy, channels);

  if (suppressed === 'no_configured_channel') {
    // An alert that mattered enough to pass the floor and had nowhere to go.
    log.warn('operator_alert_no_configured_channel', {
      fn: 'operator-alert', kind: alert.kind, dedupeKey: alert.dedupeKey, severity: alert.severity,
      correlationId: alert.correlationId, channels,
    });
  } else if (suppressed) {
    log.info('operator_alert_suppressed', {
      fn: 'operator-alert', kind: alert.kind, dedupeKey: alert.dedupeKey, severity: alert.severity,
      reason: suppressed, minSeverity: notifications.minSeverity, correlationId: alert.correlationId,
    });
  } else if (!delivered) {
    log.warn('operator_alert_undelivered', {
      fn: 'operator-alert', kind: alert.kind, dedupeKey: alert.dedupeKey,
      correlationId: alert.correlationId, channels,
    });
  }

  try {
    await supabase.from('operator_alerts').insert({
      kind: alert.kind,
      dedupe_key: alert.dedupeKey,
      severity: alert.severity,
      title: alert.title,
      body,
      channel_results: channels,
      delivered,
      suppressed_reason: suppressed,
      correlation_id: alert.correlationId ?? null,
    });
  } catch (err) {
    log.warn('operator_alert_log_failed', {
      fn: 'operator-alert', dedupeKey: alert.dedupeKey, err: String(err),
    });
  }

  return { delivered, throttled: false, suppressed, channels };
}

async function isThrottled(
  supabase: SupabaseClient,
  dedupeKey: string,
  minutes: number,
): Promise<boolean> {
  const since = new Date(Date.now() - minutes * 60_000).toISOString();
  const { data, error } = await supabase
    .from('operator_alerts')
    .select('id')
    .eq('dedupe_key', dedupeKey)
    // A row the policy silenced counts as handled, or a silenced alert
    // would be re-composed on every worker tick (migration 145).
    .or('delivered.eq.true,suppressed_reason.not.is.null')
    .gte('created_at', since)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/**
 * Timestamp of the last alert of a kind that went out — or that the policy
 * deliberately silenced, which the reader could have seen in /admin/status.
 * The hourly digest uses it as its watermark so it can report "what changed
 * since you last heard from me" instead of restating the whole backlog.
 */
export async function lastAlertAt(
  supabase: SupabaseClient,
  kind: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('operator_alerts')
    .select('created_at')
    .eq('kind', kind)
    .or('delivered.eq.true,suppressed_reason.not.is.null')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    log.warn('operator_alert_watermark_failed', { fn: 'operator-alert', kind, err: error.message });
    return null;
  }
  return (data?.created_at as string | undefined) ?? null;
}

const SEVERITY_EMOJI: Record<AlertSeverity, string> = {
  info: 'ℹ️', warn: '⚠️', error: '🚨', critical: '🔥',
};

function composeBody(alert: OperatorAlert): string {
  const parts = [`${SEVERITY_EMOJI[alert.severity] ?? '🛎'} ${alert.title}`];
  if (alert.lines?.length) parts.push('', ...alert.lines);
  if (alert.link) parts.push('', alert.link);
  return parts.join('\n');
}

// WhatsApp may have to go out as a template, whose single parameter cannot
// contain a newline. Flatten to one line and clip.
function composeOneLine(alert: OperatorAlert): string {
  const parts = [alert.title, ...(alert.lines ?? []), alert.link ?? '']
    .filter(Boolean)
    .join(' · ')
    .replace(/\s+/g, ' ')
    .trim();
  return parts.length > TEMPLATE_PARAM_LIMIT
    ? `${parts.slice(0, TEMPLATE_PARAM_LIMIT - 1)}…`
    : parts;
}

/**
 * When did the operator's number last write to the business number? Their
 * messages go through whatsapp-webhook like anyone's, so the number is a
 * lead with last_inbound_at. null = never, or unknown.
 */
async function operatorLastInboundAt(supabase: SupabaseClient, to: string): Promise<string | null> {
  const local = normalizeIsraeliPhone(to);
  const intl = toWhatsAppPhone(to);
  const candidates = [...new Set([to, local, intl, intl ? `+${intl}` : null].filter(Boolean) as string[])];
  const { data } = await supabase
    .from('leads').select('last_inbound_at').in('phone', candidates)
    .not('last_inbound_at', 'is', null)
    .order('last_inbound_at', { ascending: false }).limit(1).maybeSingle();
  return (data?.last_inbound_at as string | null) ?? null;
}

async function sendWhatsAppAlert(
  supabase: SupabaseClient,
  alert: OperatorAlert,
  oneLine: string,
): Promise<ChannelResult> {
  const to = optional('ALERT_WHATSAPP_TO');
  if (!to) return { ok: false, skipped: 'no_alert_whatsapp_to' };
  const templateName = optional('ALERT_WHATSAPP_TEMPLATE', optional('WHATSAPP_FALLBACK_TEMPLATE', 'karnaf_followup_v1'));
  const sendTemplate = () => sendWhatsAppTemplate(to, templateName, [{ name: '1', value: oneLine }])
    .catch((err) => ({ ok: false as const, error: String(err) }));

  // Freeform only inside the 24h customer-service window. Meta ACCEPTS a
  // freeform send outside it (200 + message id) and rejects it minutes
  // later with #131047 "Re-engagement message" in a delivery receipt — so
  // "freeform first, template if it fails" never reached the template: 266
  // alerts between 29.8 and 28.9 were recorded as delivered and never
  // arrived. 23h leaves a margin for clock skew and slow receipts.
  const lastInbound = await operatorLastInboundAt(supabase, to).catch(() => null);
  if (!isFreeformAllowed(lastInbound, 23)) {
    const template = await sendTemplate();
    if (template.ok) return { ok: true, detail: `template:${templateName}`, messageId: template.providerMessageId };
    return { ok: false, detail: `template (outside 24h window): ${template.error ?? 'failed'}`.slice(0, 400) };
  }

  const freeform = await sendWhatsAppText(to, composeBody(alert)).catch((err) => ({
    ok: false as const, error: String(err),
  }));
  if (freeform.ok) return { ok: true, detail: 'freeform', messageId: freeform.providerMessageId };

  const template = await sendTemplate();
  if (template.ok) return { ok: true, detail: `template:${templateName}`, messageId: template.providerMessageId };
  return {
    ok: false,
    detail: `freeform: ${freeform.error ?? 'failed'} | template: ${template.error ?? 'failed'}`.slice(0, 400),
  };
}

async function sendEmailAlert(alert: OperatorAlert, body: string, cfg: EmailChannelConfig | null): Promise<ChannelResult> {
  const apiKey = optional('RESEND_API_KEY');
  const { to, from } = emailAlertAddresses(cfg);
  if (!apiKey) return { ok: false, skipped: 'no_resend_key' };
  if (!to) return { ok: false, skipped: 'no_alert_email_to' };
  if (!from) return { ok: false, skipped: 'no_alert_email_from' };

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: to.split(',').map((addr) => addr.trim()).filter(Boolean),
        subject: `${SEVERITY_EMOJI[alert.severity] ?? '🛎'} ${alert.title}`,
        text: body,
        html: renderHtml(alert, body),
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      log.warn('operator_alert_email_failed', {
        fn: 'operator-alert', status: res.status, body: detail,
        correlationId: alert.correlationId,
      });
      return { ok: false, detail: `${res.status}: ${detail}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: String(err).slice(0, 300) };
  }
}

function renderHtml(alert: OperatorAlert, body: string): string {
  const esc = (s: string) => s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = (alert.lines ?? []).map((l) => `<li>${esc(l)}</li>`).join('');
  const link = alert.link
    ? `<p><a href="${esc(alert.link)}" style="color:#2563eb">${esc(alert.link)}</a></p>`
    : '';
  return [
    '<div dir="rtl" style="font-family:system-ui,Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.6;color:#0f172a">',
    `<h2 style="margin:0 0 8px">${SEVERITY_EMOJI[alert.severity] ?? '🛎'} ${esc(alert.title)}</h2>`,
    lines ? `<ul style="margin:0 0 12px;padding-inline-start:20px">${lines}</ul>` : '',
    link,
    `<p style="color:#64748b;font-size:12px;margin-top:16px">Karnaf CRM · ${esc(alert.kind)}${alert.correlationId ? ` · ${esc(alert.correlationId)}` : ''}</p>`,
    '</div>',
  ].filter(Boolean).join('') || esc(body);
}

async function sendTelegramAlert(alert: OperatorAlert): Promise<ChannelResult> {
  const result = await notifyTelegram({
    source: alert.kind,
    severity: alert.severity,
    title: alert.title,
    lines: alert.lines,
    link: alert.link,
    correlationId: alert.correlationId,
  });
  if (result.sent) return { ok: true };
  return { ok: false, skipped: result.skipped, detail: result.errorBody?.slice(0, 300) };
}
