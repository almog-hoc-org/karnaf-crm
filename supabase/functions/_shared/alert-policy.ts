// Which operator-alert channels may fire, and from which severity — the
// policy half of operator-alert.ts, kept free of I/O so that
// lib/runtime/alert-policy.ts can mirror and unit-test it.
//
// Why this exists: the secrets only say what a channel *can* do. Production
// had WhatsApp and email secrets, and when migration 143 brought the hourly
// digest, the SLA tick, the AI watchdog and the morning inbox back (25.11)
// every one of them went to the owner's phone and Gmail. He asked (28.11)
// to stop both and keep Telegram for failures only. Until this module the
// only switch was deleting a secret — and email could not be switched off
// at all, because it falls back to the email channel's forwardTo address.
//
// Source of truth: the crm_config row `notifications` (migration 117 seeded
// perInboundTelegram; migration 145 added channels + minSeverity):
//   { "perInboundTelegram": true,
//     "channels": { "whatsapp": false, "email": false, "telegram": true },
//     "minSeverity": "error" }
// A missing key means "as before this module": every channel on, every
// severity sent. Changing the row is a migration (jsonb_set), never the
// dashboard — see HANDOFF.md.

import type { AlertSeverity } from './notify-telegram.ts';

export type AlertChannel = 'whatsapp' | 'email' | 'telegram';
export const ALERT_CHANNELS: readonly AlertChannel[] = ['whatsapp', 'email', 'telegram'];

export const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warn: 1, error: 2, critical: 3 };

/** The alert kind raised by the "send a test message" button; it ignores the severity floor. */
export const SELFTEST_KIND = 'selftest';

export interface NotificationsConfig {
  /**
   * Alert the moment a human-owned lead writes. Despite the name (it predates
   * the other channels) it gates that one alert kind on every channel.
   */
  perInboundTelegram: boolean;
  /** A channel that is `false` here is skipped even when its secrets exist. */
  channels: Record<AlertChannel, boolean>;
  /** Alerts below this severity are recorded in the ledger but not sent (selftest excepted). */
  minSeverity: AlertSeverity;
}

export const DEFAULT_NOTIFICATIONS: Readonly<NotificationsConfig> = {
  perInboundTelegram: false,
  channels: { whatsapp: true, email: true, telegram: true },
  minSeverity: 'info',
};

/**
 * What applies when the policy row cannot be read at all (a database error,
 * not a missing row). The quietest reading of the owner's wishes: Telegram,
 * the one channel he never switched off, and failures only. The moment a
 * worker raises "my queries are failing" is the moment this read is most
 * likely to fail too, and that must not bring WhatsApp and email back.
 */
export function notificationsWhenUnreadable(): NotificationsConfig {
  return {
    perInboundTelegram: false,
    channels: { whatsapp: false, email: false, telegram: true },
    minSeverity: 'error',
  };
}

export type SuppressedReason = 'below_min_severity' | 'all_channels_disabled' | 'no_configured_channel';

export interface AlertPolicyDecision {
  /** Channels that may be tried for this alert. */
  channels: Record<AlertChannel, boolean>;
  /** Why nothing is sent at all, or null when at least one channel may fire. */
  suppressed: SuppressedReason | null;
}

function isSeverity(value: unknown): value is AlertSeverity {
  return typeof value === 'string' && value in SEVERITY_RANK;
}

/**
 * Tolerant reader for the crm_config row: anything malformed falls back to
 * the pre-145 behaviour for that key only, so a typo in one field never
 * silences (or un-silences) everything else.
 */
export function resolveNotifications(raw: unknown): NotificationsConfig {
  const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const rawChannels = row.channels && typeof row.channels === 'object' && !Array.isArray(row.channels)
    ? row.channels as Record<string, unknown>
    : {};
  const channels = {} as Record<AlertChannel, boolean>;
  for (const channel of ALERT_CHANNELS) {
    const value = rawChannels[channel];
    channels[channel] = typeof value === 'boolean' ? value : DEFAULT_NOTIFICATIONS.channels[channel];
  }
  return {
    perInboundTelegram: row.perInboundTelegram === true,
    channels,
    minSeverity: isSeverity(row.minSeverity) ? row.minSeverity : DEFAULT_NOTIFICATIONS.minSeverity,
  };
}

export function meetsMinSeverity(severity: AlertSeverity, min: AlertSeverity): boolean {
  return (SEVERITY_RANK[severity] ?? 0) >= (SEVERITY_RANK[min] ?? 0);
}

export function decideAlertPolicy(
  input: { kind: string; severity: AlertSeverity; config: NotificationsConfig },
): AlertPolicyDecision {
  const { kind, severity, config } = input;
  if (kind !== SELFTEST_KIND && !meetsMinSeverity(severity, config.minSeverity)) {
    return { channels: { whatsapp: false, email: false, telegram: false }, suppressed: 'below_min_severity' };
  }
  const channels = { ...config.channels };
  const anyEnabled = ALERT_CHANNELS.some((channel) => channels[channel]);
  return { channels, suppressed: anyEnabled ? null : 'all_channels_disabled' };
}

/** The `skipped` value a channel result carries when policy, not a missing secret, held it back. */
export function skippedByPolicy(decision: AlertPolicyDecision): 'below_min_severity' | 'disabled' {
  return decision.suppressed === 'below_min_severity' ? 'below_min_severity' : 'disabled';
}

/**
 * The reason recorded on the ledger row. Beyond the policy's own verdict, an
 * alert that no channel even attempted — every enabled channel is missing
 * its secrets — is `no_configured_channel`: there was nowhere to send it,
 * and composing it again on the next worker tick would not change that. It
 * counts as handled for the throttle, or ai_watchdog (every 5 minutes)
 * would write 288 rows a day until the Telegram secrets exist. A channel
 * that tried and failed carries no `skipped`; that is a real failure, stays
 * unsuppressed and is retried on the next tick as before.
 */
export function finalSuppression(
  decision: AlertPolicyDecision,
  results: Record<string, { ok: boolean; skipped?: string }>,
): SuppressedReason | null {
  if (decision.suppressed) return decision.suppressed;
  const attempted = Object.values(results).some((result) => result.ok || !result.skipped);
  return attempted ? null : 'no_configured_channel';
}
