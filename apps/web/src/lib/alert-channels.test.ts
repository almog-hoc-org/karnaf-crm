import { describe, expect, it } from 'vitest';
import { alertRowIcon, channelState, describeChannel, describeChannelResult } from './alert-channels';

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
});
