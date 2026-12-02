import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFICATIONS,
  decideAlertPolicy,
  meetsMinSeverity,
  resolveNotifications,
  skippedByPolicy,
} from './alert-policy';

// The production row before migration 145 (seeded by 117) and after it.
const ROW_117 = { perInboundTelegram: true };
const ROW_145 = {
  perInboundTelegram: true,
  channels: { whatsapp: false, email: false, telegram: true },
  minSeverity: 'error',
};

describe('resolveNotifications', () => {
  it('treats the pre-145 row as "every channel on, every severity sent"', () => {
    const cfg = resolveNotifications(ROW_117);
    expect(cfg.channels).toEqual({ whatsapp: true, email: true, telegram: true });
    expect(cfg.minSeverity).toBe('info');
    expect(cfg.perInboundTelegram).toBe(true);
  });

  it('reads the Telegram-only, failures-only row', () => {
    const cfg = resolveNotifications(ROW_145);
    expect(cfg.channels).toEqual({ whatsapp: false, email: false, telegram: true });
    expect(cfg.minSeverity).toBe('error');
    expect(cfg.perInboundTelegram).toBe(true);
  });

  it('falls back per key, not wholesale, on malformed values', () => {
    const cfg = resolveNotifications({
      perInboundTelegram: 'yes',
      channels: { whatsapp: 'off', email: false, extra: true },
      minSeverity: 'loud',
    });
    expect(cfg.perInboundTelegram).toBe(false);
    expect(cfg.channels).toEqual({ whatsapp: true, email: false, telegram: true });
    expect(cfg.minSeverity).toBe('info');
    expect(Object.keys(cfg.channels)).toEqual(['whatsapp', 'email', 'telegram']);
  });

  it('returns the defaults for a missing or non-object row', () => {
    for (const raw of [null, undefined, 'x', 42, [1]]) {
      expect(resolveNotifications(raw)).toEqual(DEFAULT_NOTIFICATIONS);
    }
  });

  it('never hands out the shared default object', () => {
    const cfg = resolveNotifications(null);
    cfg.channels.whatsapp = false;
    expect(DEFAULT_NOTIFICATIONS.channels.whatsapp).toBe(true);
  });
});

describe('meetsMinSeverity', () => {
  it('orders info < warn < error < critical and lets an equal level through', () => {
    expect(meetsMinSeverity('info', 'info')).toBe(true);
    expect(meetsMinSeverity('warn', 'error')).toBe(false);
    expect(meetsMinSeverity('error', 'error')).toBe(true);
    expect(meetsMinSeverity('critical', 'error')).toBe(true);
    expect(meetsMinSeverity('error', 'critical')).toBe(false);
  });
});

describe('decideAlertPolicy', () => {
  const config = resolveNotifications(ROW_145);

  it('silences an alert below the floor on every channel', () => {
    const d = decideAlertPolicy({ kind: 'hourly_digest', severity: 'info', config });
    expect(d.suppressed).toBe('below_min_severity');
    expect(d.channels).toEqual({ whatsapp: false, email: false, telegram: false });
    expect(skippedByPolicy(d)).toBe('below_min_severity');
  });

  it('sends a failure on the enabled channel only', () => {
    const d = decideAlertPolicy({ kind: 'nightly_jobs_failed', severity: 'error', config });
    expect(d.suppressed).toBeNull();
    expect(d.channels).toEqual({ whatsapp: false, email: false, telegram: true });
    expect(skippedByPolicy(d)).toBe('disabled');
  });

  it('lets the self-test ignore the floor but not the disabled channels', () => {
    const d = decideAlertPolicy({ kind: 'selftest', severity: 'info', config });
    expect(d.suppressed).toBeNull();
    expect(d.channels).toEqual({ whatsapp: false, email: false, telegram: true });
  });

  it('names the reason when every channel is off', () => {
    const allOff = resolveNotifications({ channels: { whatsapp: false, email: false, telegram: false } });
    const d = decideAlertPolicy({ kind: 'intake_silence', severity: 'critical', config: allOff });
    expect(d.suppressed).toBe('all_channels_disabled');
    expect(skippedByPolicy(d)).toBe('disabled');
    // Even the self-test stays silent then — the ledger row is the evidence.
    expect(decideAlertPolicy({ kind: 'selftest', severity: 'info', config: allOff }).suppressed).toBe('all_channels_disabled');
  });

  it('is the pre-145 behaviour with the pre-145 row', () => {
    const d = decideAlertPolicy({ kind: 'daily_inbox', severity: 'info', config: resolveNotifications(ROW_117) });
    expect(d.suppressed).toBeNull();
    expect(d.channels).toEqual({ whatsapp: true, email: true, telegram: true });
  });

  it('does not mutate the config it was given', () => {
    const d = decideAlertPolicy({ kind: 'x', severity: 'critical', config });
    d.channels.whatsapp = true;
    expect(config.channels.whatsapp).toBe(false);
  });
});
