-- 145_alert_policy_telegram_only.sql
--
-- Operator alerts: WhatsApp and email off, Telegram on, failures only.
--
-- Migration 143 brought the hourly digest, the SLA tick, the AI watchdog
-- and the morning inbox back to life (25.11). Every one of them goes
-- through notifyOperator(), which until now fanned out to every channel
-- whose secrets exist — so all of it landed on the owner's phone and in his
-- Gmail. His request (28.11): "אפשר להפסיק את העדכונים לוואטסאפ ולמייל
-- קרנף. תשלח רק בטלגרם אם חייב." Asked what "if you must" means he chose
-- failures only (severity error/critical).
--
-- The switch lives in crm_config.notifications (read by
-- _shared/alert-policy.ts), not in the secrets: a secret only makes a
-- channel possible, and email could never be switched off by removing one
-- because it falls back to the email channel's forwardTo address. Telegram
-- is enabled here but has no secrets in production yet; until the owner
-- adds TELEGRAM_BOT_TOKEN and TELEGRAM_ALERT_CHAT_ID every alert is only
-- recorded (visible at /admin/status), which is what he asked for.
--
-- suppressed_reason marks ledger rows the policy silenced. The throttle and
-- the digest watermark count those rows as "handled" (operator-alert.ts),
-- otherwise a silenced ai_watchdog would write a row every 5 minutes.
--
-- To change the policy later: a new migration with jsonb_set on this row.
-- Never the dashboard (HANDOFF.md).

alter table public.operator_alerts add column if not exists suppressed_reason text;
comment on column public.operator_alerts.suppressed_reason is
  'Set when crm_config.notifications silenced the alert: below_min_severity | all_channels_disabled. Counts as handled for throttling and the digest watermark.';

insert into public.crm_config (config_key, config_value)
values ('notifications', jsonb_build_object(
  'perInboundTelegram', true,
  'channels', jsonb_build_object('whatsapp', false, 'email', false, 'telegram', true),
  'minSeverity', 'error'))
on conflict (config_key) do update
  -- Shallow merge on purpose: `channels` is replaced as a whole, the
  -- existing perInboundTelegram value (migration 117) is kept.
  set config_value = crm_config.config_value || (excluded.config_value - 'perInboundTelegram'),
      updated_at = now();
