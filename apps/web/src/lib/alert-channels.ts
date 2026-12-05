// Pure helpers for the alert-channel chips and the recent-alerts list on
// /admin/status, kept out of the component so the three channel states
// (active / switched off in settings / missing secrets) and the "silenced
// by policy" row icon can be tested without rendering.
//
// Since migration 145 a channel has two independent facts: its secrets
// exist (configured) and crm_config.notifications lets it fire (enabled).

export interface ChannelStatus {
  configured: boolean;
  enabled: boolean;
}

export type ChannelState = 'active' | 'disabled' | 'unconfigured';

export function channelState(status: ChannelStatus | boolean): ChannelState {
  // An ops-status deployed before migration 145 answered with a boolean.
  if (typeof status === 'boolean') return status ? 'active' : 'unconfigured';
  if (!status.enabled) return 'disabled';
  return status.configured ? 'active' : 'unconfigured';
}

const STATE_VIEW: Record<ChannelState, { icon: string; label: string; tone: string }> = {
  active: { icon: '✅', label: 'פעיל', tone: 'kf-tone-success' },
  disabled: { icon: '⏸', label: 'כבוי בהגדרות', tone: 'kf-tone-neutral' },
  unconfigured: { icon: '⚪', label: 'לא מוגדר', tone: 'kf-tone-neutral' },
};

export function describeChannel(status: ChannelStatus | boolean) {
  const state = channelState(status);
  return { state, ...STATE_VIEW[state] };
}

// Why a channel did not send, in the operator's words. Unknown reasons are
// shown verbatim rather than hidden behind "failed".
export const SKIPPED_LABELS: Record<string, string> = {
  disabled: 'כבוי בהגדרות',
  below_min_severity: 'מתחת לסף החומרה',
  no_token: 'אין טוקן',
  no_chat: 'אין chat id',
  no_alert_whatsapp_to: 'אין נמען',
  no_resend_key: 'אין מפתח Resend',
  no_alert_email_to: 'אין נמען',
  no_alert_email_from: 'אין שולח',
};

export function describeChannelResult(result: { ok: boolean; skipped?: string }): string {
  if (result.ok) return 'נשלח';
  if (result.skipped) return SKIPPED_LABELS[result.skipped] ?? result.skipped;
  return 'נכשל';
}

// A row the policy silenced is not a failure: nothing was supposed to go
// out (⏸). A row that passed the policy and found no channel with secrets
// is different — it mattered and had nowhere to go (📭).
export function alertRowIcon(alert: { delivered: boolean; suppressed_reason?: string | null }): string {
  if (alert.delivered) return '✅';
  if (alert.suppressed_reason === 'no_configured_channel') return '📭';
  return alert.suppressed_reason ? '⏸' : '❌';
}

export interface TestAlertOutcome {
  delivered: boolean;
  suppressed?: string | null;
  enabled?: Record<string, boolean>;
  channels: Record<string, { ok: boolean; skipped?: string; detail?: string }>;
}

// The toast after "send a test message": which channel got it, or — per
// channel the policy lets fire — why it did not. A wrong chat id and a
// missing token need different fixes, so the provider's answer is shown.
export function describeTestOutcome(
  r: TestAlertOutcome,
  labels: Record<string, string> = {},
): { ok: boolean; text: string } {
  const name = (channel: string) => labels[channel] ?? channel;
  if (r.delivered) {
    const sent = Object.entries(r.channels).filter(([, c]) => c.ok).map(([n]) => name(n));
    return { ok: true, text: `נשלחה בדיקה בהצלחה אל: ${sent.join(', ')}` };
  }
  if (r.suppressed === 'all_channels_disabled') {
    return { ok: false, text: 'כל ערוצי ההתראה כבויים בהגדרות — הבדיקה נרשמה בלבד' };
  }
  const reasons = Object.entries(r.channels)
    .filter(([n]) => r.enabled?.[n] !== false)
    .map(([n, c]) => {
      const detail = !c.skipped && c.detail ? ` (${c.detail.slice(0, 140)})` : '';
      return `${name(n)}: ${describeChannelResult(c)}${detail}`;
    });
  return {
    ok: false,
    text: `הודעת הבדיקה לא הגיעה לאף ערוץ — ${reasons.join(' · ') || 'אין ערוץ פעיל'}`,
  };
}
