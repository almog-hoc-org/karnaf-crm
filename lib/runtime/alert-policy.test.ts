import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFICATIONS,
  decideAlertPolicy,
  finalSuppression,
  meetsMinSeverity,
  notificationsWhenUnreadable,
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

// Production right after migration 145: Telegram is the only enabled channel
// and has no secrets yet. An error-level alert passes the policy, WhatsApp
// and email answer `disabled`, Telegram answers `no_token`.
describe('finalSuppression', () => {
  const config = resolveNotifications(ROW_145);
  const passed = decideAlertPolicy({ kind: 'ai_watchdog', severity: 'critical', config });
  const disabled = { ok: false, skipped: 'disabled' };

  it('marks an alert nobody could even attempt, so the throttle counts it', () => {
    const results = { whatsapp: disabled, email: disabled, telegram: { ok: false, skipped: 'no_token' } };
    expect(passed.suppressed).toBeNull();
    expect(finalSuppression(passed, results)).toBe('no_configured_channel');
  });

  it('leaves a real provider failure unsuppressed, to be retried on the next tick', () => {
    const results = { whatsapp: disabled, email: disabled, telegram: { ok: false } };
    expect(finalSuppression(passed, results)).toBeNull();
    // sendTelegramAlert spreads an undefined `skipped` into the result.
    const withUndefined = { whatsapp: disabled, email: disabled, telegram: { ok: false, skipped: undefined } };
    expect(finalSuppression(passed, withUndefined)).toBeNull();
  });

  it('is null when a channel delivered', () => {
    const results = { whatsapp: disabled, email: disabled, telegram: { ok: true } };
    expect(finalSuppression(passed, results)).toBeNull();
  });

  it("keeps the policy's own reason", () => {
    const below = decideAlertPolicy({ kind: 'hourly_digest', severity: 'info', config });
    const skipped = { ok: false, skipped: 'below_min_severity' };
    expect(finalSuppression(below, { whatsapp: skipped, email: skipped, telegram: skipped })).toBe('below_min_severity');
  });
});

describe('notificationsWhenUnreadable', () => {
  it('never brings WhatsApp or email back when the policy row cannot be read', () => {
    const cfg = notificationsWhenUnreadable();
    expect(cfg.channels).toEqual({ whatsapp: false, email: false, telegram: true });
    expect(cfg.minSeverity).toBe('error');
    const d = decideAlertPolicy({ kind: 'sla_worker_degraded', severity: 'error', config: cfg });
    expect(d.channels).toEqual({ whatsapp: false, email: false, telegram: true });
    expect(decideAlertPolicy({ kind: 'hourly_digest', severity: 'info', config: cfg }).suppressed).toBe('below_min_severity');
  });

  it('hands out a fresh object each time', () => {
    notificationsWhenUnreadable().channels.whatsapp = true;
    expect(notificationsWhenUnreadable().channels.whatsapp).toBe(false);
  });
});
