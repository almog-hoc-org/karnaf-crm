// daily-sales-inbox — runs once a day (cron 05:00 UTC ≈ 08:00 IL).
// Pulls the attention_inbox snapshot, summarises by kind + lane, and
// sends a Telegram digest to Mia so she opens her day knowing exactly
// which leads are at risk. Implements automation B19 from the v4 spec.

import { jsonResponse, preflight } from '../_shared/cors.ts';
import { getServiceSupabase } from '../_shared/supabase.ts';
import { verifyBearer } from '../_shared/webhook-signature.ts';
import { env } from '../_shared/env.ts';
import { correlationFromRequest, log } from '../_shared/logger.ts';
import { notifyOperator } from '../_shared/operator-alert.ts';
import { logAutomationRun } from '../_shared/automation-log.ts';

// Labels + lanes come from the shared kind registry so the digest, the
// inbox UI, and the RPC can no longer drift apart (the lib mirror's
// test enforces full coverage of the RPC kinds).
import { kindLabel, kindLane } from '../_shared/inbox-kinds.ts';

interface AttentionRow {
  kind: string;
  priority_level: number;
  ownership_mode: string;
  lead_status: string;
  lead_id: string;
  lead_name: string | null;
  due_at: string | null;
}

const APP_BASE_URL = 'https://karnaf-crm.vercel.app';

// Compact Hebrew relative time for the digest lines ("לפני שעתיים",
// "בעוד 3 ימים"). Coarse on purpose — the operator needs a sense of
// urgency, not a stopwatch.
function relativeHe(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  const diffMin = Math.round((now - ts) / 60_000);
  const abs = Math.abs(diffMin);
  const phrase = abs < 60
    ? `${Math.max(abs, 1)} דק'`
    : abs < 48 * 60
      ? `${Math.round(abs / 60)} שע'`
      : `${Math.round(abs / (24 * 60))} ימים`;
  return diffMin >= 0 ? `לפני ${phrase}` : `בעוד ${phrase}`;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return jsonResponse(req, { error: 'Method not allowed' }, 405);

  const correlationId = correlationFromRequest(req);
  // Same shared secret as the SLA worker — they run from the same pg_cron
  // chain and Almog doesn't need a separate token to manage.
  const expected = env.slaWorkerSecret();
  if (!expected) {
    log.error('daily_inbox_secret_missing', { fn: 'daily-sales-inbox', correlationId });
    return jsonResponse(req, { error: 'Worker secret not configured' }, 500);
  }
  if (!verifyBearer(req, expected)) return jsonResponse(req, { error: 'Unauthorized' }, 401);

  try {
    const supabase = getServiceSupabase();
    // Take a generous snapshot so even a busy morning (200+ items) gets
    // counted accurately. The summary itself stays terse.
    const { data, error } = await supabase.rpc('attention_inbox', { p_limit: 500 });
    if (error) {
      log.error('daily_inbox_rpc_failed', { fn: 'daily-sales-inbox', correlationId, err: error.message });
      return jsonResponse(req, { ok: false, error: error.message }, 500);
    }
    const rows = (data ?? []) as AttentionRow[];

    const byKind = new Map<string, number>();
    const byLane: Record<'reply' | 'call' | 'risk' | 'ops', number> = { reply: 0, call: 0, risk: 0, ops: 0 };
    let critical = 0;
    for (const row of rows) {
      byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + 1);
      const lane = kindLane(row.kind);
      byLane[lane]++;
      // Priority 1 = critical regardless of kind. Captures phone_overdue
      // + investor-track deal_stalled + ai_stuck in one signal.
      if (row.priority_level <= 1) critical++;
    }

    const total = rows.length;

    // Compose Hebrew digest. Order kinds by descending count so the
    // worst signal lands at the top — Mia scans line 1 first.
    const sortedKinds = Array.from(byKind.entries()).sort((a, b) => b[1] - a[1]);
    const lines: string[] = [];
    lines.push(`📋 בוקר טוב! בתיבה היום ${total} פריטים${critical > 0 ? ` (מהם ${critical} דחופים)` : ''}.`);
    if (total > 0) {
      lines.push('');
      lines.push(`לפי מסלול עבודה: מענה ${byLane.reply} · שיחות ${byLane.call} · סיכון ${byLane.risk} · תפעול ${byLane.ops}`);
      lines.push('');
      lines.push('פירוט לפי סוג:');
      for (const [kind, count] of sortedKinds) {
        const label = kindLabel(kind);
        lines.push(`• ${label}: ${count}`);
      }
      // The RPC already returns rows ordered worst-first (priority, then
      // due date) — the first five ARE the morning's top priorities.
      const top = rows.slice(0, 5);
      const now = Date.now();
      lines.push('');
      lines.push('🔝 5 הראשונים:');
      for (const row of top) {
        const rel = relativeHe(row.due_at, now);
        lines.push(
          `• ${row.lead_name || 'ליד ללא שם'} — ${kindLabel(row.kind)}${rel ? ` (${rel})` : ''}`,
        );
        lines.push(`  ${APP_BASE_URL}/leads/${row.lead_id}`);
      }
    } else {
      lines.push('');
      lines.push('🎉 התיבה ריקה — אין פריטים פתוחים. יום נעים!');
    }

    // The daily digest is already gated by its 05:00 cron, so no throttle —
    // suppressing it would just mean a silent morning.
    const delivery = await notifyOperator(supabase, {
      kind: 'daily_inbox',
      dedupeKey: `daily_inbox:${new Date().toISOString().slice(0, 10)}`,
      throttleMinutes: 0,
      severity: critical > 0 ? 'warn' : 'info',
      title: 'תיבת בוקר — קרנף CRM',
      lines,
      link: 'https://karnaf-crm.vercel.app/inbox',
      correlationId,
    });

    // The run log used to say "success / telegram_digest_sent" whatever the
    // channels did, so a morning nobody received read as a morning sent.
    const deliveredVia = Object.entries(delivery.channels).filter(([, c]) => c.ok).map(([n]) => n);
    log.info('daily_inbox_sent', {
      fn: 'daily-sales-inbox', correlationId, total, critical, byLane,
      delivered: delivery.delivered, deliveredVia, suppressed: delivery.suppressed,
    });
    await logAutomationRun(supabase, {
      ruleCode: 'b19_daily_recap',
      triggerEvent: 'cron.daily',
      context: { total, critical, byLane },
      actionResults: [{
        kind: 'operator_digest', items: total, lanes: byLane,
        delivered: delivery.delivered, channels: deliveredVia,
      }],
      // A morning the owner's policy silenced (migration 145) is not a
      // morning that failed to send.
      status: delivery.suppressed ? 'skipped' : delivery.delivered ? 'success' : 'failed',
      correlationId,
    });
    return jsonResponse(req, { ok: true, delivered: delivery.delivered, total, critical, byLane, correlationId });
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    log.error('daily_inbox_unhandled', { fn: 'daily-sales-inbox', correlationId, err: message });
    return jsonResponse(req, { ok: false, error: message, correlationId }, 500);
  }
});
