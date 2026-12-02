import { jsonResponse, preflight } from '../_shared/cors.ts';
import { getServiceSupabase } from '../_shared/supabase.ts';
import { ensurePendingQueueItem, resolveQueueItem } from '../_shared/queue-service.ts';
import { logLeadEvent, transitionLeadStatus, updateLeadFields } from '../_shared/lead-service.ts';
import { AuthError, requireStaff, type StaffRole } from '../_shared/auth.ts';
import { correlationFromRequest, log } from '../_shared/logger.ts';
import { env } from '../_shared/env.ts';
import { runMatchingRules } from '../_shared/automation-engine.ts';
import { buildLeadContext } from '../_shared/event-context.ts';
import { ensureProgramMember } from '../_shared/member-service.ts';
import { activeChannelNames, alertChannelStatus, loadNotifications, notifyOperator } from '../_shared/operator-alert.ts';
import { loadEmailChannel } from '../_shared/email-channel.ts';

type ActionName =
  | 'assign_to_mia'
  | 'return_to_ai'
  | 'mark_phone_escalation'
  | 'mark_dnc'
  | 'mark_lost'
  | 'mark_won'
  | 'reopen_lead'
  | 'resolve_queue'
  | 'log_phone_call'
  | 'schedule_meeting'
  | 'update_meeting_status'
  | 'advance_deal_stage'
  | 'record_seriousness_deposit'
  | 'update_lead_meta'
  | 'merge_lead_duplicate'
  | 'mark_program_member'
  | 'mark_reviewed'
  | 'snooze_lead'
  | 'unsnooze_lead'
  | 'set_outcome'
  | 'set_no_followup'
  | 'test_alert_channels';

const REOPEN_TARGETS = new Set(['responded', 'qualified', 'nurture', 'human_handoff']);

// Per-action role allowlist. Sales reps can only log their own calls and
// resolve queue items; lifecycle transitions (won/lost/dnc/handoff) and
// ownership re-routing belong to Mia / admins / owners.
const ACTION_ROLES: Record<ActionName, StaffRole[]> = {
  assign_to_mia: ['owner', 'admin', 'mia'],
  return_to_ai: ['owner', 'admin', 'mia'],
  mark_phone_escalation: ['owner', 'admin', 'mia'],
  mark_dnc: ['owner', 'admin', 'mia'],
  mark_lost: ['owner', 'admin', 'mia'],
  mark_won: ['owner', 'admin', 'mia'],
  // Reopening a closed (won/lost) lead is an audited override. Per product
  // call, restricted to owner/admin — Mia escalates to them rather than
  // ping-ponging closed states on her own.
  reopen_lead: ['owner', 'admin'],
  resolve_queue: ['owner', 'admin', 'mia', 'sales_rep'],
  log_phone_call: ['owner', 'admin', 'mia', 'sales_rep'],
  schedule_meeting: ['owner', 'admin', 'mia', 'sales_rep'],
  update_meeting_status: ['owner', 'admin', 'mia', 'sales_rep'],
  advance_deal_stage: ['owner', 'admin', 'mia', 'sales_rep'],
  // Records the deposit that starts the commission chain (trigger
  // trg_deal_deposit_paid, migration 061). Nothing wrote
  // seriousness_deposit_paid_at before this, so the "automatic" commission
  // the UI promised could never be created.
  record_seriousness_deposit: ['owner', 'admin', 'mia'],
  update_lead_meta: ['owner', 'admin', 'mia'],
  // The case body re-checks owner/admin; listed here so the generic
  // role gate lets the request through to that check.
  merge_lead_duplicate: ['owner', 'admin'],
  mark_program_member: ['owner', 'admin', 'mia'],
  // Triage actions (phase B): "טופל" is open to every handling role;
  // snooze/outcome/no-followup shape the pipeline → manager tier.
  mark_reviewed: ['owner', 'admin', 'mia', 'sales_rep'],
  snooze_lead: ['owner', 'admin', 'mia'],
  unsnooze_lead: ['owner', 'admin', 'mia'],
  set_outcome: ['owner', 'admin', 'mia'],
  set_no_followup: ['owner', 'admin', 'mia'],
  // Sends a real message on every configured channel. Owner/admin only —
  // it is the one action whose whole purpose is to reach the owner's phone.
  test_alert_channels: ['owner', 'admin'],
};

const WON_TRACKS = new Set(['program', 'presale', 'investor_mentorship']);

interface ActionPayload {
  action: ActionName;
  leadId?: string;
  conversationId?: string | null;
  queueItemId?: string;
  note?: string | null;
  targetStatus?: string;
  dealId?: string;
  targetStage?: string;
  callOutcome?: 'connected' | 'no_answer' | 'voicemail' | 'declined' | 'callback_requested';
  callDurationMinutes?: number;
  meetingType?: 'phone' | 'zoom' | 'office';
  meetingStartsAt?: string;
  meetingEndsAt?: string | null;
  meetingSummary?: string | null;
  meetingUrl?: string | null;
  meetingId?: string;
  meetingStatus?: 'scheduled' | 'held' | 'cancelled' | 'no_show';
  duplicateLeadId?: string;
  snoozeUntil?: string;
  outcome?: 'program' | 'investor_mentorship' | 'consultation' | 'other' | null;
  outcomeNote?: string | null;
  // mark_won: what was bought, used to open the deal when none is open.
  wonTrack?: 'program' | 'presale' | 'investor_mentorship' | null;
  enabled?: boolean;
  metaUpdates?: {
    goal_summary?: string | null;
    pain_point_summary?: string | null;
    main_blocker?: string | null;
    next_action_type?: string | null;
    inquiry_type?: string | null;
    product_interest?: string | null;
    intake_segment?: string | null;
    primary_track?: string | null;
    interest_topic?: string | null;
    consent_email?: boolean | null;
    consent_whatsapp?: boolean | null;
  };
}

// Operator-editable lead fields. Two tiers:
//  - free-text fields (capped at META_MAX_LENGTH chars, trimmed, blank → null)
//  - enum fields (rejected if value not in the per-field allowlist)
// Phone is intentionally NOT here — it's the lead identity for routing,
// changing it would orphan inbound webhooks; needs a dedicated migration flow.
const META_TEXT_FIELDS = new Set([
  'goal_summary',
  'pain_point_summary',
  'main_blocker',
  'next_action_type',
  'full_name',
  'email',
  'city',
  'decision_context',
  'lost_reason',
  'interest_topic',
  'notes_internal',
]);
const META_ENUM_FIELDS: Record<string, Set<string>> = {
  lead_heat: new Set(['cold', 'cool', 'warm', 'hot']),
  lead_fit: new Set(['low', 'medium', 'high']),
  readiness_level: new Set(['exploring', 'considering', 'decided', 'paying']),
  inquiry_type: new Set([
    'program_details',
    'pricing',
    'financing',
    'eligibility',
    'property_search',
    'mentorship',
    'purchase_ready',
    'support',
    'unknown',
  ]),
  product_interest: new Set([
    'digital_program',
    'investor_mentorship',
    'contractor_group_purchase',
    'personal_consultation',
    // Legacy values accepted for backwards compatibility with older rows.
    'mentorship',
    'student_tools',
    'financing_guidance',
    'unknown',
  ]),
  intake_segment: new Set([
    'hot_sales',
    'needs_human',
    'needs_nurture',
    'info_seeker',
    'support_or_existing',
    'unknown',
  ]),
  primary_track: new Set(['program', 'presale', 'investor_mentorship']),
};
// Consent flags. Tri-state: true = opted in, false = refused, null = never
// asked. Editable here so an operator can record a consent given by phone
// or in person — until 2026-09-14 no sanctioned path could write these at
// all, and the only way to fix a wrong value was a migration. Every change
// is logged as consent_granted / consent_revoked with basis 'manual'.
const META_BOOL_FIELDS = new Set(['consent_email', 'consent_whatsapp']);
// Per-field caps. The old blanket 280 silently amputated operator notes
// and long AI-written summaries (open row + save = data loss); free-prose
// fields now get room to breathe while label-ish fields stay short.
const META_MAX_LENGTH = 280;
const META_FIELD_MAX: Record<string, number> = {
  notes_internal: 2000,
  goal_summary: 600,
  pain_point_summary: 600,
  main_blocker: 600,
  decision_context: 600,
  lost_reason: 600,
};

type MetaValue = string | boolean | null;

function sanitiseMetaUpdates(input: ActionPayload['metaUpdates']): Record<string, MetaValue> | null {
  if (!input || typeof input !== 'object') return null;
  const out: Record<string, MetaValue> = {};
  for (const [k, v] of Object.entries(input)) {
    if (META_BOOL_FIELDS.has(k)) {
      if (v === null || typeof v === 'boolean') out[k] = v;
    } else if (META_TEXT_FIELDS.has(k)) {
      if (v === null) {
        out[k] = null;
      } else if (typeof v === 'string') {
        const trimmed = v.trim().slice(0, META_FIELD_MAX[k] ?? META_MAX_LENGTH);
        out[k] = trimmed.length === 0 ? null : trimmed;
      }
    } else if (k in META_ENUM_FIELDS) {
      if (v === null) out[k] = null;
      else if (typeof v === 'string' && META_ENUM_FIELDS[k].has(v)) out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return jsonResponse(req, { error: 'Method not allowed' }, 405);

  const correlationId = correlationFromRequest(req);

  let staff;
  try {
    // Allow any staff role through the door; per-action gating runs below
    // once we know which action was requested.
    staff = await requireStaff(req, { allow: ['owner', 'admin', 'mia', 'sales_rep'] });
  } catch (err) {
    if (err instanceof AuthError) return jsonResponse(req, { error: err.message }, err.status);
    throw err;
  }

  const body = (await req.json().catch(() => ({}))) as ActionPayload;
  const {
    action,
    leadId,
    conversationId,
    queueItemId,
    note,
    targetStatus,
    callOutcome,
    callDurationMinutes,
    snoozeUntil,
    outcome,
    outcomeNote,
    wonTrack,
    enabled,
  } = body;

  if (!action) return jsonResponse(req, { error: 'Missing action' }, 400);

  const allowedRoles = ACTION_ROLES[action];
  if (!allowedRoles) return jsonResponse(req, { error: 'Unsupported action' }, 400);
  if (!allowedRoles.includes(staff.role)) {
    return jsonResponse(req, { error: `Role '${staff.role}' not permitted for action '${action}'` }, 403);
  }

  const supabase = getServiceSupabase();

  if (action === 'resolve_queue') {
    if (!queueItemId) return jsonResponse(req, { error: 'Missing queueItemId' }, 400);
    await resolveQueueItem(supabase, queueItemId, note ?? null);
    log.info('admin_action', { fn: 'admin-actions', correlationId, userId: staff.userId, action });
    return jsonResponse(req, { ok: true, action });
  }

  // Answers "are alerts actually configured, and do they actually arrive?"
  // — a question nobody could answer before, which is how ten alert call
  // sites stayed silent no-ops in production without anyone noticing.
  if (action === 'test_alert_channels') {
    const [emailCfg, notifications] = await Promise.all([
      loadEmailChannel(supabase).catch(() => null),
      loadNotifications(supabase),
    ]);
    const status = alertChannelStatus(emailCfg, notifications);
    // `configured` keeps its pre-145 boolean shape (the runbook shows it);
    // `enabled` is the policy switch, `active` the intersection.
    const configured = Object.fromEntries(Object.entries(status).map(([name, s]) => [name, s.configured]));
    const enabled = Object.fromEntries(Object.entries(status).map(([name, s]) => [name, s.enabled]));
    const active = activeChannelNames(status);
    const result = await notifyOperator(supabase, {
      kind: 'selftest',
      dedupeKey: `selftest:${correlationId}`,
      throttleMinutes: 0,
      severity: 'info',
      title: 'בדיקת ערוצי התראה — קרנף CRM',
      lines: [
        'זו הודעת בדיקה. אם קיבלת אותה, הערוץ הזה עובד.',
        `ערוצים פעילים: ${active.join(', ') || 'אף אחד'}`,
        `נשלח על ידי: ${staff.role}`,
      ],
      link: 'https://karnaf-crm.vercel.app/inbox',
      correlationId,
    });
    log.info('admin_action', { fn: 'admin-actions', correlationId, userId: staff.userId, action });
    return jsonResponse(req, {
      ok: true, action, configured, enabled, active, minSeverity: notifications.minSeverity,
      delivered: result.delivered, suppressed: result.suppressed, channels: result.channels,
    });
  }

  if (!leadId) return jsonResponse(req, { error: 'Missing leadId' }, 400);

  const meta = {
    actor_user_id: staff.userId,
    role: staff.role,
    note: note ?? null,
    correlation_id: correlationId,
  };
  const ts = new Date().toISOString();

  switch (action) {
    case 'assign_to_mia': {
      await updateLeadFields(supabase, leadId, {
        ownership_mode: 'mia_active',
        human_owner_id: staff.userId,
        last_human_touch_at: ts,
      });
      await transitionLeadStatus(supabase, leadId, 'human_handoff', staff.role, 'manual_assign_to_mia');
      await ensurePendingQueueItem(supabase, {
        leadId,
        queueType: 'human_handoff',
        priorityLevel: 2,
        reason: note ?? 'Assigned to Mia manually',
        queueSummary: note ?? 'Manual assignment to Mia',
        payloadJson: meta,
        createdByActorType: staff.role,
      });
      await logLeadEvent(
        supabase,
        leadId,
        'manual_assign_to_mia',
        staff.role,
        meta,
        conversationId ?? undefined,
        staff.userId,
      );
      break;
    }
    case 'return_to_ai': {
      // Belt-and-suspenders fix for the "AI stays silent after handback" bug:
      //  (a) flip ownership back to AI and clear the human owner indicator.
      //  (b) if Mia's takeover parked the lead in human_handoff, walk it back
      //      to 'responded' — otherwise the playbook router falls into the
      //      qualification branch with stale context and may stay silent.
      //  (c) fire orchestrate-message so the AI evaluates the current
      //      transcript instead of waiting for the next inbound. The
      //      orchestrator handles its own lock + ownership recheck.
      await updateLeadFields(supabase, leadId, {
        ownership_mode: 'ai_active',
        human_owner_id: null,
      });
      const { data: currentLead } = await supabase
        .from('leads')
        .select('lead_status')
        .eq('id', leadId)
        .maybeSingle();
      if (currentLead?.lead_status === 'human_handoff') {
        await transitionLeadStatus(supabase, leadId, 'responded', staff.role, 'manual_return_to_ai');
      }
      await logLeadEvent(
        supabase,
        leadId,
        'manual_return_to_ai',
        staff.role,
        meta,
        conversationId ?? undefined,
        staff.userId,
      );
      // Find the active conversation if the caller didn't supply one — we
      // need to fire orchestrate with a conversationId.
      let cid = conversationId ?? null;
      if (!cid) {
        const { data: conv } = await supabase
          .from('conversations')
          .select('id')
          .eq('lead_id', leadId)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        cid = conv?.id ?? null;
      }
      if (cid) {
        const orchestrateUrl = `${env.supabaseUrl()}/functions/v1/orchestrate-message`;
        // Fire-and-forget — the orchestrator handles its own locking +
        // ownership recheck. A 404/timeout here doesn't block the operator's
        // action.
        fetch(orchestrateUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.serviceRoleKey()}`,
            'Content-Type': 'application/json',
            'x-correlation-id': correlationId,
            'x-trigger': 'manual_return_to_ai',
          },
          body: JSON.stringify({ leadId, conversationId: cid }),
        }).catch((err) =>
          log.error('orchestrate_dispatch_after_return_failed', {
            fn: 'admin-actions',
            correlationId,
            leadId,
            err: String(err),
          }),
        );
      }
      break;
    }
    case 'mark_phone_escalation': {
      await updateLeadFields(supabase, leadId, {
        ownership_mode: 'phone_sales_pending',
        requested_phone_call: true,
        last_human_touch_at: ts,
      });
      await ensurePendingQueueItem(supabase, {
        leadId,
        queueType: 'phone_escalation',
        priorityLevel: 1,
        reason: note ?? 'Phone escalation requested',
        queueSummary: note ?? null,
        payloadJson: meta,
        createdByActorType: staff.role,
      });
      await logLeadEvent(
        supabase,
        leadId,
        'manual_phone_escalation',
        staff.role,
        meta,
        conversationId ?? undefined,
        staff.userId,
      );
      break;
    }
    case 'mark_dnc': {
      await updateLeadFields(supabase, leadId, { do_not_contact: true });
      await transitionLeadStatus(supabase, leadId, 'do_not_contact', staff.role, 'manual_mark_dnc');
      await logLeadEvent(
        supabase,
        leadId,
        'manual_mark_dnc',
        staff.role,
        meta,
        conversationId ?? undefined,
        staff.userId,
      );
      break;
    }
    case 'mark_lost': {
      await updateLeadFields(supabase, leadId, { lost_at: ts, lost_reason: note ?? null });
      await transitionLeadStatus(supabase, leadId, 'lost', staff.role, 'manual_mark_lost');
      await logLeadEvent(
        supabase,
        leadId,
        'manual_mark_lost',
        staff.role,
        meta,
        conversationId ?? undefined,
        staff.userId,
      );
      // Tier 4.D.2 — emit deal.lost to the engine. Symmetric to
      // deal.won emit from mark_won. Context includes the most-
      // recent open deal (now flipped to lost) so a bridge rule can
      // condition on its track / value / partner. Errors here don't
      // block the lost marking — automations are best-effort.
      const { data: lostDeal } = await supabase
        .from('deals')
        .select('id, track, value, currency, partner_id, project_id, status')
        .eq('lead_id', leadId)
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lostDeal?.id) {
        // Flip the open deal to lost — keeps engine context truthful
        // and stops the deal from appearing in "open" lists. Won deals
        // are left intact (analytics keeps the conversion record).
        await supabase.from('deals').update({
          status: 'lost',
          lost_at: ts,
        }).eq('id', lostDeal.id);
      }
      // Tier 7.B.1 — canonical context shape.
      const leadCtxLost = await buildLeadContext(supabase, leadId);
      if (leadCtxLost) {
        await runMatchingRules(supabase, {
          triggerEvent: 'deal.lost',
          context: {
            lead: leadCtxLost,
            deal: lostDeal ?? null,
            lost_reason: note ?? null,
          },
          contactId: leadId,
          correlationId,
        });
      }
      break;
    }
    case 'mark_won': {
      // Without a deal there is no track to start the onboarding journey for
      // and no commission to create, so the won chain needs one. It used to
      // refuse ("create a deal first") and send the owner hunting for a
      // collapsed card; now the operator says what was bought and the deal
      // is opened here — the same rule set_outcome already follows.
      const { data: existingDeal } = await supabase
        .from('deals')
        .select('id, track')
        .eq('lead_id', leadId)
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      let openDeal = existingDeal as { id: string; track: string } | null;
      if (!openDeal && wonTrack && WON_TRACKS.has(wonTrack)) {
        const { data: createdDeal, error: createErr } = await supabase
          .from('deals')
          .insert({
            lead_id: leadId,
            track: wonTrack,
            status: 'open',
            stage: 'new',
            source: 'manual_mark_won',
            metadata: { correlationId },
          })
          .select('id, track')
          .single();
        if (createErr) return jsonResponse(req, { error: createErr.message }, 400);
        openDeal = createdDeal as { id: string; track: string };
      }
      if (!openDeal) {
        return jsonResponse(req, {
          error: 'אין עסקה פתוחה לליד הזה. בחרו מה נרכש כדי לסמן סגירה.',
          code: 'no_open_deal',
        }, 400);
      }
      await completeWonFlow(supabase, {
        dealId: openDeal.id,
        leadId,
        staffRole: staff.role,
        staffUserId: staff.userId,
        eventType: 'manual_mark_won',
        transitionReason: 'manual_mark_won',
        meta,
        conversationId: conversationId ?? undefined,
        correlationId,
        ts,
      });
      break;
    }
    case 'mark_program_member': {
      const result = await ensureProgramMember(supabase, {
        leadId,
        joinedVia: 'manual',
        actorType: staff.role,
        actorId: staff.userId,
        correlationId,
      });
      log.info('admin_action', { fn: 'admin-actions', correlationId, userId: staff.userId, action, leadId });
      return jsonResponse(req, { ok: true, action, created: result.created });
    }
    case 'reopen_lead': {
      // The RPC is the source of truth: it role-gates (owner/admin only),
      // clears the right timestamps based on the prior state (won_at on a
      // won lead, lost_at + lost_reason on a lost lead), preserves payments
      // for accounting truth, and inserts audited lead_reopened +
      // lead_status_changed events. It also enforces the state machine for
      // the chosen target.
      if (!targetStatus || !REOPEN_TARGETS.has(targetStatus)) {
        return jsonResponse(req, { error: 'Invalid targetStatus for reopen_lead' }, 400);
      }
      const { error: reopenErr } = await supabase.rpc('reopen_lead', {
        p_lead_id: leadId,
        p_target_status: targetStatus,
        p_actor_role: staff.role,
        p_reason: note ?? null,
        p_actor_user_id: staff.userId,
      });
      if (reopenErr) {
        log.warn('reopen_lead_failed', {
          fn: 'admin-actions',
          correlationId,
          leadId,
          err: reopenErr.message,
        });
        return jsonResponse(req, { error: reopenErr.message }, 400);
      }
      // Reopen also resets DNC/removed_by_request flags + ownership so the
      // AI can take the next turn. The RPC focuses on the audited status
      // change; these side-effects stay here.
      await updateLeadFields(supabase, leadId, {
        ownership_mode: 'ai_active',
        human_owner_id: null,
        do_not_contact: false,
        removed_by_request: false,
      });
      // Fire orchestrate so the AI engages on the current transcript without
      // waiting for the next inbound. Mirrors return_to_ai's pattern.
      let cid = conversationId ?? null;
      if (!cid) {
        const { data: conv } = await supabase
          .from('conversations')
          .select('id')
          .eq('lead_id', leadId)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        cid = conv?.id ?? null;
      }
      if (cid) {
        const orchestrateUrl = `${env.supabaseUrl()}/functions/v1/orchestrate-message`;
        fetch(orchestrateUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.serviceRoleKey()}`,
            'Content-Type': 'application/json',
            'x-correlation-id': correlationId,
            'x-trigger': 'manual_reopen_lead',
          },
          body: JSON.stringify({ leadId, conversationId: cid }),
        }).catch((err) =>
          log.error('orchestrate_dispatch_after_reopen_failed', {
            fn: 'admin-actions',
            correlationId,
            leadId,
            err: String(err),
          }),
        );
      }
      break;
    }
    case 'merge_lead_duplicate': {
      // Tier 8.E3 — collapse a duplicate row into the lead being viewed.
      // The RPC repoints every linked table, fills missing contact
      // fields, neutralizes the duplicate, and audits both sides.
      if (staff.role !== 'owner' && staff.role !== 'admin') {
        return jsonResponse(req, { error: 'merge requires owner/admin' }, 403);
      }
      const duplicateLeadId = typeof body.duplicateLeadId === 'string' ? body.duplicateLeadId : null;
      if (!duplicateLeadId) return jsonResponse(req, { error: 'Missing duplicateLeadId' }, 400);
      const { error: mergeErr } = await supabase.rpc('merge_leads', {
        p_survivor: leadId,
        p_duplicate: duplicateLeadId,
      });
      if (mergeErr) {
        log.warn('merge_leads_failed', { fn: 'admin-actions', correlationId, leadId, duplicateLeadId, err: mergeErr.message });
        return jsonResponse(req, { error: mergeErr.message }, 400);
      }
      // Close any pending merge-review queue items that referenced this pair.
      await supabase
        .from('work_queue')
        .update({ status: 'resolved', resolved_at: new Date().toISOString(), resolution_note: 'מוזג' })
        .eq('queue_type', 'manual_review_required')
        .eq('status', 'pending')
        .eq('lead_id', leadId)
        .eq('payload_json->>duplicate_lead_id', duplicateLeadId);
      break;
    }
    case 'update_lead_meta': {
      const sanitised = sanitiseMetaUpdates(body.metaUpdates);
      if (!sanitised) return jsonResponse(req, { error: 'No meta fields to update' }, 400);
      const primaryTrack = sanitised.primary_track;
      if (typeof primaryTrack === 'string') {
        const { data: current } = await supabase.from('leads').select('active_tracks').eq('id', leadId).maybeSingle();
        const currentTracks = Array.isArray(current?.active_tracks)
          ? current.active_tracks.filter((t) => typeof t === 'string') as string[]
          : [];
        (sanitised as Record<string, unknown>).active_tracks = [...new Set([...currentTracks, primaryTrack])];
      }

      // Consent changes stamp consent_updated_at and get their own audit
      // event on top of lead_meta_updated, so "who granted this and when"
      // is answerable from the timeline alone.
      const consentKeys = ['consent_email', 'consent_whatsapp'].filter((k) => k in sanitised);
      let previousConsent: Record<string, boolean | null> = {};
      if (consentKeys.length) {
        const { data: before } = await supabase
          .from('leads').select('consent_email, consent_whatsapp').eq('id', leadId).maybeSingle();
        previousConsent = {
          consent_email: (before?.consent_email as boolean | null) ?? null,
          consent_whatsapp: (before?.consent_whatsapp as boolean | null) ?? null,
        };
        (sanitised as Record<string, unknown>).consent_updated_at = new Date().toISOString();
      }

      await updateLeadFields(supabase, leadId, sanitised);
      await logLeadEvent(
        supabase,
        leadId,
        'lead_meta_updated',
        staff.role,
        { ...meta, updates: sanitised },
        conversationId ?? undefined,
        staff.userId,
      );
      for (const key of consentKeys) {
        const next = sanitised[key] as boolean | null;
        const previous = previousConsent[key];
        if (next === previous) continue;
        await logLeadEvent(
          supabase,
          leadId,
          next === true ? 'consent_granted' : 'consent_revoked',
          staff.role,
          {
            channel: key === 'consent_email' ? 'email' : 'whatsapp',
            basis: 'manual',
            previous,
            value: next,
            actor_user_id: staff.userId,
            correlation_id: meta.correlation_id,
          },
          conversationId ?? undefined,
          staff.userId,
        );
      }
      break;
    }
    case 'advance_deal_stage': {
      if (!body.dealId || !body.targetStage) {
        return jsonResponse(req, { error: 'Missing dealId or targetStage' }, 400);
      }
      const { error: stageErr } = await supabase.rpc('advance_deal_stage', {
        p_deal_id: body.dealId,
        p_to_stage: body.targetStage,
        p_actor_type: staff.role,
        p_reason: note ?? 'manual_stage_change',
        p_actor_id: staff.userId,
        p_metadata: { correlation_id: correlationId },
      });
      if (stageErr) return jsonResponse(req, { error: stageErr.message }, 400);
      break;
    }
    case 'record_seriousness_deposit': {
      if (!body.dealId) return jsonResponse(req, { error: 'Missing dealId' }, 400);
      const { data: deal, error: dealErr } = await supabase
        .from('deals')
        .select('id, lead_id, track, status, partner_id, seriousness_deposit_paid_at')
        .eq('id', body.dealId)
        .eq('lead_id', leadId)
        .maybeSingle();
      if (dealErr) return jsonResponse(req, { error: dealErr.message }, 400);
      if (!deal) return jsonResponse(req, { error: 'Deal not found for lead' }, 404);
      if (deal.status !== 'open') return jsonResponse(req, { error: 'העסקה אינה פתוחה' }, 409);
      if (deal.seriousness_deposit_paid_at) {
        return jsonResponse(req, { ok: true, action, alreadyRecorded: true, depositPaidAt: deal.seriousness_deposit_paid_at });
      }
      if (deal.track === 'investor_mentorship' && !deal.partner_id) {
        return jsonResponse(req, { error: 'לעסקה אין שותף — יש לשייך שותף לפני רישום דמי הרצינות (העמלה מחושבת ממנו)' }, 409);
      }
      const { error: depositErr } = await supabase
        .from('deals')
        .update({ seriousness_deposit_paid_at: ts })
        .eq('id', deal.id)
        .is('seriousness_deposit_paid_at', null);
      if (depositErr) return jsonResponse(req, { error: depositErr.message }, 400);
      await updateLeadFields(supabase, leadId, { last_human_touch_at: ts });
      await logLeadEvent(supabase, leadId, 'deal_deposit_recorded', staff.role, {
        ...meta, deal_id: deal.id, track: deal.track, partner_id: deal.partner_id, note: note ?? null,
      });
      break;
    }
    case 'update_meeting_status': {
      if (!body.meetingId) return jsonResponse(req, { error: 'Missing meetingId' }, 400);
      const meetingStatus = body.meetingStatus;
      if (!meetingStatus || !['scheduled', 'held', 'cancelled', 'no_show'].includes(meetingStatus)) {
        return jsonResponse(req, { error: 'Invalid meetingStatus' }, 400);
      }
      const { data: meeting, error: meetingLoadErr } = await supabase
        .from('meetings')
        .select('id, lead_id, meeting_type, starts_at')
        .eq('id', body.meetingId)
        .eq('lead_id', leadId)
        .maybeSingle();
      if (meetingLoadErr) return jsonResponse(req, { error: meetingLoadErr.message }, 400);
      if (!meeting) return jsonResponse(req, { error: 'Meeting not found for lead' }, 404);
      const statusMeta = { ...meta, meeting_id: body.meetingId, status: meetingStatus };
      const { error: meetingUpdateErr } = await supabase
        .from('meetings')
        .update({ status: meetingStatus, summary: note ?? undefined, metadata: statusMeta })
        .eq('id', body.meetingId)
        .eq('lead_id', leadId);
      if (meetingUpdateErr) return jsonResponse(req, { error: meetingUpdateErr.message }, 400);
      await updateLeadFields(supabase, leadId, { last_human_touch_at: ts });
      await logLeadEvent(
        supabase,
        leadId,
        `meeting_${meetingStatus}`,
        staff.role,
        { ...statusMeta, meeting_type: meeting.meeting_type, starts_at: meeting.starts_at },
        conversationId ?? undefined,
        staff.userId,
      );
      if (meetingStatus === 'no_show' || meetingStatus === 'cancelled') {
        const followupReason = meetingStatus === 'no_show'
          ? 'פולואפ אחרי לקוח שלא הגיע לפגישה'
          : 'פולואפ אחרי פגישה שבוטלה';
        await ensurePendingQueueItem(supabase, {
          leadId,
          queueType: 'phone_escalation',
          priorityLevel: meetingStatus === 'no_show' ? 1 : 2,
          reason: followupReason,
          queueSummary: followupReason,
          dueAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          payloadJson: { ...statusMeta, meeting_type: meeting.meeting_type, starts_at: meeting.starts_at },
          createdByActorType: staff.role,
        });
      }
      break;
    }
    case 'schedule_meeting': {
      const meetingType = body.meetingType ?? 'phone';
      if (!['phone', 'zoom', 'office'].includes(meetingType)) {
        return jsonResponse(req, { error: 'Invalid meetingType' }, 400);
      }
      if (!body.meetingStartsAt) return jsonResponse(req, { error: 'Missing meetingStartsAt' }, 400);
      const startsAt = new Date(body.meetingStartsAt);
      if (!Number.isFinite(startsAt.getTime())) return jsonResponse(req, { error: 'Invalid meetingStartsAt' }, 400);
      const endsAt = body.meetingEndsAt ? new Date(body.meetingEndsAt) : null;
      if (endsAt && !Number.isFinite(endsAt.getTime())) return jsonResponse(req, { error: 'Invalid meetingEndsAt' }, 400);
      if (endsAt && endsAt.getTime() <= startsAt.getTime()) return jsonResponse(req, { error: 'meetingEndsAt must be after meetingStartsAt' }, 400);
      const summary = typeof body.meetingSummary === 'string' && body.meetingSummary.trim()
        ? body.meetingSummary.trim().slice(0, 500)
        : note ?? null;
      const meetingMeta = {
        ...meta,
        source: 'manual_admin_action',
        correlation_id: correlationId,
      };
      const { data: meeting, error: meetingErr } = await supabase.from('meetings').insert({
        lead_id: leadId,
        deal_id: body.dealId ?? null,
        meeting_type: meetingType,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt ? endsAt.toISOString() : null,
        assigned_to_user_id: staff.userId,
        status: 'scheduled',
        summary,
        meeting_url: body.meetingUrl ?? null,
        metadata: meetingMeta,
      }).select('id').single();
      if (meetingErr) return jsonResponse(req, { error: meetingErr.message }, 400);
      await updateLeadFields(supabase, leadId, {
        next_action_type: 'scheduled_meeting',
        next_action_due_at: startsAt.toISOString(),
        last_human_touch_at: ts,
      });
      await logLeadEvent(
        supabase,
        leadId,
        'meeting_scheduled',
        staff.role,
        { ...meetingMeta, meeting_id: meeting?.id ?? null, meeting_type: meetingType, starts_at: startsAt.toISOString() },
        conversationId ?? undefined,
        staff.userId,
      );
      break;
    }
    case 'log_phone_call': {
      const callMeta = {
        ...meta,
        outcome: callOutcome ?? 'connected',
        duration_minutes: callDurationMinutes ?? null,
      };
      await supabase.from('lead_tasks').insert({
        lead_id: leadId,
        task_type: 'phone_call_logged',
        task_status: 'done',
        owner_type: staff.role === 'sales_rep' ? 'sales_rep' : staff.role,
        owner_user_id: staff.userId,
        title: `שיחת טלפון: ${callOutcome ?? 'connected'}`,
        description: note ?? null,
        priority_level: 3,
        completed_at: ts,
        completion_note: note ?? null,
        payload_json: callMeta,
      });
      await updateLeadFields(supabase, leadId, { last_human_touch_at: ts });
      // A logged call IS the handling of the phone queues — resolve them
      // so the inbox row doesn't stay critical forever. no_answer keeps
      // phone_escalation open (the customer still needs to be reached),
      // but phone_overdue clears either way (sla-worker won't re-raise it
      // thanks to its recent-call guard).
      const resolvedTypes = callOutcome === 'connected'
        ? ['phone_overdue', 'phone_escalation']
        : ['phone_overdue'];
      await supabase
        .from('work_queue')
        .update({
          status: 'resolved',
          resolved_at: ts,
          resolution_note: `נרשמה שיחה (${callOutcome ?? 'connected'})`,
        })
        .eq('lead_id', leadId)
        .in('status', ['pending', 'claimed'])
        .in('queue_type', resolvedTypes);
      await logLeadEvent(
        supabase,
        leadId,
        'phone_call_logged',
        staff.role,
        callMeta,
        conversationId ?? undefined,
        staff.userId,
      );
      break;
    }
    case 'mark_reviewed': {
      // "טופל" — clears the lead from the attention inbox until the next
      // fresh signal (a new customer message un-clears via the 115
      // trigger). Also drops an expired snooze so the snooze_due row
      // doesn't linger.
      await updateLeadFields(supabase, leadId, { triage_cleared_at: ts });
      await supabase
        .from('leads')
        .update({ snoozed_until: null, snoozed_at: null, snooze_note: null })
        .eq('id', leadId)
        .lte('snoozed_until', ts);
      await resolveLeadQueueRows(supabase, leadId, note ? `טופל: ${note}` : 'טופל מהתיבה');
      await logLeadEvent(supabase, leadId, 'lead_marked_reviewed', staff.role, meta, conversationId ?? undefined, staff.userId);
      break;
    }
    case 'snooze_lead': {
      const untilMs = Date.parse(snoozeUntil ?? '');
      if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
        return jsonResponse(req, { error: 'snoozeUntil חייב להיות תאריך עתידי' }, 400);
      }
      if (untilMs > Date.now() + 180 * 24 * 3600 * 1000) {
        return jsonResponse(req, { error: 'השהיה מוגבלת ל-180 יום' }, 400);
      }
      await updateLeadFields(supabase, leadId, {
        snoozed_until: new Date(untilMs).toISOString(),
        snoozed_at: ts,
        snooze_note: note ? String(note).trim().slice(0, 280) || null : null,
        triage_cleared_at: ts,
      });
      await resolveLeadQueueRows(supabase, leadId, 'הושהה לבדיקה חוזרת');
      await logLeadEvent(supabase, leadId, 'lead_snoozed', staff.role, {
        ...meta,
        snoozed_until: new Date(untilMs).toISOString(),
      }, conversationId ?? undefined, staff.userId);
      break;
    }
    case 'unsnooze_lead': {
      await updateLeadFields(supabase, leadId, {
        snoozed_until: null,
        snoozed_at: null,
        snooze_note: null,
      });
      await logLeadEvent(supabase, leadId, 'lead_unsnoozed', staff.role, meta, conversationId ?? undefined, staff.userId);
      break;
    }
    case 'set_outcome': {
      if (outcome === null) {
        // Clearing a recorded outcome is an audited override.
        if (staff.role !== 'owner' && staff.role !== 'admin') {
          return jsonResponse(req, { error: 'ביטול תוצאה מותר למנהל בלבד' }, 403);
        }
        await updateLeadFields(supabase, leadId, { outcome: null, outcome_note: null, outcome_at: null });
        await logLeadEvent(supabase, leadId, 'lead_outcome_cleared', staff.role, meta, conversationId ?? undefined, staff.userId);
        break;
      }
      const OUTCOMES = new Set(['program', 'investor_mentorship', 'consultation', 'other']);
      if (!outcome || !OUTCOMES.has(outcome)) {
        return jsonResponse(req, { error: 'outcome לא חוקי' }, 400);
      }
      const cleanOutcomeNote = outcomeNote ? String(outcomeNote).trim().slice(0, 600) || null : null;
      if (outcome === 'other' && !cleanOutcomeNote) {
        return jsonResponse(req, { error: 'תוצאה "אחר" דורשת תיאור' }, 400);
      }
      await updateLeadFields(supabase, leadId, {
        outcome,
        outcome_note: cleanOutcomeNote,
        outcome_at: ts,
        triage_cleared_at: ts,
      });
      await resolveLeadQueueRows(supabase, leadId, `נסגר לתהליך: ${outcome}`);
      await logLeadEvent(supabase, leadId, 'lead_outcome_set', staff.role, {
        ...meta,
        outcome,
        outcome_note: cleanOutcomeNote,
      }, conversationId ?? undefined, staff.userId);
      // program / investor closes are real sales — run the full won
      // chain (deal, status, journeys, commissions, membership). A deal
      // is auto-created when none is open, so the operator isn't blocked
      // on plumbing.
      if (outcome === 'program' || outcome === 'investor_mentorship') {
        const { data: openDeal } = await supabase
          .from('deals')
          .select('id')
          .eq('lead_id', leadId)
          .eq('track', outcome)
          .eq('status', 'open')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        let dealId = openDeal?.id as string | undefined;
        if (!dealId) {
          const { data: createdDeal } = await supabase
            .from('deals')
            .insert({
              lead_id: leadId,
              track: outcome,
              status: 'open',
              stage: 'new',
              source: 'manual_outcome',
              metadata: { correlationId, outcome_note: cleanOutcomeNote },
            })
            .select('id')
            .maybeSingle();
          dealId = createdDeal?.id as string | undefined;
        }
        if (dealId) {
          await completeWonFlow(supabase, {
            dealId,
            leadId,
            staffRole: staff.role,
            staffUserId: staff.userId,
            eventType: 'manual_mark_won',
            transitionReason: 'outcome_set',
            meta: { ...meta, outcome },
            conversationId: conversationId ?? undefined,
            correlationId,
            ts,
          });
        }
      }
      break;
    }
    case 'set_no_followup': {
      await updateLeadFields(supabase, leadId, { no_proactive_contact: enabled === true });
      await logLeadEvent(supabase, leadId, 'lead_no_followup_set', staff.role, {
        ...meta,
        enabled: enabled === true,
      }, conversationId ?? undefined, staff.userId);
      break;
    }
    default:
      return jsonResponse(req, { error: 'Unsupported action' }, 400);
  }

  log.info('admin_action', { fn: 'admin-actions', correlationId, userId: staff.userId, action, leadId });
  return jsonResponse(req, { ok: true, action });
});

// Shared "the deal is won" sequence — used by mark_won and by
// set_outcome (program / investor_mentorship), so both paths fire the
// same journeys/commissions/membership side effects.
async function completeWonFlow(
  supabase: ReturnType<typeof getServiceSupabase>,
  input: {
    dealId: string;
    leadId: string;
    staffRole: StaffRole;
    staffUserId: string;
    eventType: string;
    transitionReason: string;
    meta: Record<string, unknown>;
    conversationId?: string;
    correlationId: string;
    ts: string;
  },
) {
  const { dealId, leadId, staffRole, staffUserId, eventType, transitionReason, meta, conversationId, correlationId, ts } = input;
  // The deal needs to be marked won *first* so the downstream
  // engine context picks it up via the .eq('status','won') filter.
  await supabase.from('deals').update({ status: 'won', won_at: ts }).eq('id', dealId);
  await updateLeadFields(supabase, leadId, { won_at: ts });
  await transitionLeadStatus(supabase, leadId, 'won', staffRole, transitionReason);
  await logLeadEvent(supabase, leadId, eventType, staffRole, meta, conversationId, staffUserId);
  // Emit deal.won so engine rules + journey starters listening on that
  // trigger can act. Errors here don't block the won marking.
  const { data: wonDeal } = await supabase
    .from('deals')
    .select('id, track, value, currency, partner_id, project_id')
    .eq('lead_id', leadId)
    .eq('status', 'won')
    .order('won_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const leadCtxWon = await buildLeadContext(supabase, leadId);
  if (leadCtxWon) {
    await runMatchingRules(supabase, {
      triggerEvent: 'deal.won',
      context: { lead: leadCtxWon, deal: wonDeal ?? null },
      contactId: leadId,
      correlationId,
    });
  }
  // A won program deal makes the lead a member — same record the
  // payment webhook creates, so both paths land in one place.
  if (wonDeal?.track === 'program') {
    await ensureProgramMember(supabase, {
      leadId,
      joinedVia: 'won',
      actorType: staffRole,
      actorId: staffUserId,
      correlationId,
    });
  }
}

// "טופל" semantics: resolve every actionable queue row for the lead —
// except payment_pending, which represents money in flight and must be
// closed by the payment webhook or an explicit decision.
async function resolveLeadQueueRows(
  supabase: ReturnType<typeof getServiceSupabase>,
  leadId: string,
  resolutionNote: string,
) {
  await supabase
    .from('work_queue')
    .update({ status: 'resolved', resolved_at: new Date().toISOString(), resolution_note: resolutionNote })
    .eq('lead_id', leadId)
    .in('status', ['pending', 'claimed'])
    .neq('queue_type', 'payment_pending');
}
