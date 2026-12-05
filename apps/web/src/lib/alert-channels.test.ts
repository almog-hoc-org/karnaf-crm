import { describe, expect, it } from 'vitest';
import {
  alertRowIcon, channelState, describeChannel, describeChannelResult, describeTestOutcome,
} from './alert-channels';

describe('alert channel chips', () => {
  it('distinguishes active, switched off and missing secrets', () => {
    expect(channelState({ configured: true, enabled: true })).toBe('active');
    expect(channelState({ configured: true, enabled: false })).toBe('disabled');
    expect(channelState({ configured: false, enabled: false })).toBe('disabled');
    expect(channelState({ configured: false, enabled: true })).toBe('unconfigured');
  });

  it('still reads the pre-145 boolean answer', () => {
    expect(channelState(true)).toBe('active');
    expect(channelState(false)).toBe('unconfigured');
  });

  it('labels the production state after migration 145', () => {
    expect(describeChannel({ configured: true, enabled: false }).label).toBe('כבוי בהגדרות');
    expect(describeChannel({ configured: false, enabled: true })).toMatchObject({ icon: '⚪', label: 'לא מוגדר' });
    expect(describeChannel({ configured: true, enabled: true })).toMatchObject({ icon: '✅', tone: 'kf-tone-success' });
  });
});

describe('alert rows', () => {
  it('explains why a channel did not send', () => {
    expect(describeChannelResult({ ok: true })).toBe('נשלח');
    expect(describeChannelResult({ ok: false, skipped: 'disabled' })).toBe('כבוי בהגדרות');
    expect(describeChannelResult({ ok: false, skipped: 'below_min_severity' })).toBe('מתחת לסף החומרה');
    expect(describeChannelResult({ ok: false, skipped: 'no_token' })).toBe('אין טוקן');
    expect(describeChannelResult({ ok: false, skipped: 'something_new' })).toBe('something_new');
    expect(describeChannelResult({ ok: false })).toBe('נכשל');
  });

  it('shows a silenced alert as paused, not failed', () => {
    expect(alertRowIcon({ delivered: true })).toBe('✅');
    expect(alertRowIcon({ delivered: false, suppressed_reason: 'below_min_severity' })).toBe('⏸');
    expect(alertRowIcon({ delivered: false, suppressed_reason: null })).toBe('❌');
    expect(alertRowIcon({ delivered: false })).toBe('❌');
  });

  it('marks an alert that had no configured channel differently from a silenced one', () => {
    expect(alertRowIcon({ delivered: false, suppressed_reason: 'no_configured_channel' })).toBe('📭');
  });
});

describe('test-message toast', () => {
  const LABELS = { whatsapp: 'וואטסאפ', email: 'מייל', telegram: 'טלגרם' };
  const enabled = { whatsapp: false, email: false, telegram: true };
  const off = { ok: false, skipped: 'disabled' };

  it('names the channel that received the test', () => {
    const r = describeTestOutcome(
      { delivered: true, enabled, channels: { whatsapp: off, email: off, telegram: { ok: true } } }, LABELS,
    );
    expect(r).toEqual({ ok: true, text: 'נשלחה בדיקה בהצלחה אל: טלגרם' });
  });

  it('says the token is missing before the Telegram secrets exist', () => {
    const r = describeTestOutcome({
      delivered: false, suppressed: 'no_configured_channel', enabled,
      channels: { whatsapp: off, email: off, telegram: { ok: false, skipped: 'no_token' } },
    }, LABELS);
    expect(r.ok).toBe(false);
    expect(r.text).toBe('הודעת הבדיקה לא הגיעה לאף ערוץ — טלגרם: אין טוקן');
  });

  it("shows Telegram's own answer when the secrets exist and the send failed", () => {
    const r = describeTestOutcome({
      delivered: false, suppressed: null, enabled,
      channels: { whatsapp: off, email: off, telegram: { ok: false, detail: '{"description":"Bad Request: chat not found"}' } },
    }, LABELS);
    expect(r.text).toContain('טלגרם: נכשל');
    expect(r.text).toContain('chat not found');
    expect(r.text).not.toContain('וואטסאפ');
  });

  it('says so when every channel is switched off', () => {
    const r = describeTestOutcome({
      delivered: false, suppressed: 'all_channels_disabled',
      enabled: { whatsapp: false, email: false, telegram: false },
      channels: { whatsapp: off, email: off, telegram: off },
    }, LABELS);
    expect(r.text).toBe('כל ערוצי ההתראה כבויים בהגדרות — הבדיקה נרשמה בלבד');
  });

  it('still explains itself to an admin-actions older than the web build', () => {
    const r = describeTestOutcome({
      delivered: false,
      channels: { whatsapp: { ok: false, skipped: 'no_alert_whatsapp_to' }, telegram: { ok: false, skipped: 'no_token' } },
    });
    expect(r.text).toBe('הודעת הבדיקה לא הגיעה לאף ערוץ — whatsapp: אין נמען · telegram: אין טוקן');
  });
});
