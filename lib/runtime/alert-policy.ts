// Operator-alert policy: which channels may fire and from which severity.
// This file IS the tested mirror of supabase/functions/_shared/alert-policy.ts
// (the Deno side is identical apart from the AlertSeverity import); keep the
// two in sync.
//
// The crm_config row `notifications` decides, not the secrets:
//   { "perInboundTelegram": true,
//     "channels": { "whatsapp": false, "email": false, "telegram": true },
//     "minSeverity": "error" }
// A missing key means the pre-145 behaviour: every channel on, every
// severity sent. The owner's 28.11 request ("stop WhatsApp and email, send
// only on Telegram and only if you must") is migration 145's row.

export type AlertSeverity = 'info' | 'warn' | 'error' | 'critical';

export type AlertChannel = 'whatsapp' | 'email' | 'telegram';
export const ALERT_CHANNELS: readonly AlertChannel[] = ['whatsapp', 'email', 'telegram'];

export const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warn: 1, error: 2, critical: 3 };

/** The alert kind raised by the "send a test message" button; it ignores the severity floor. */
export const SELFTEST_KIND = 'selftest';

export interface NotificationsConfig {
  perInboundTelegram: boolean;
  channels: Record<AlertChannel, boolean>;
  minSeverity: AlertSeverity;
}

export const DEFAULT_NOTIFICATIONS: Readonly<NotificationsConfig> = {
  perInboundTelegram: false,
  channels: { whatsapp: true, email: true, telegram: true },
  minSeverity: 'info',
};

export type SuppressedReason = 'below_min_severity' | 'all_channels_disabled';

export interface AlertPolicyDecision {
  channels: Record<AlertChannel, boolean>;
  suppressed: SuppressedReason | null;
}

function isSeverity(value: unknown): value is AlertSeverity {
  return typeof value === 'string' && value in SEVERITY_RANK;
}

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

export function skippedByPolicy(decision: AlertPolicyDecision): 'below_min_severity' | 'disabled' {
  return decision.suppressed === 'below_min_severity' ? 'below_min_severity' : 'disabled';
}
