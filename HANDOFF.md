# Karnaf CRM — Developer Handoff

_Last updated: 2026-10-17 (audit round; the body below is the original 2026-04-28 handoff and is partly historical — the "Repo map" in README.md and `supabase/config.toml` are current)._

> **סבב ביקורת 17.10.2026 — מה השתנה (קרא קודם):**
> - **אבטחה (PR #100):** כל פונקציית SQL ב-`public` סגורה ל-anon ול-PUBLIC; views ב-`security_invoker`; מדיניות RLS לכתיבה הוסרה (כתיבה רק דרך Edge Functions); `purge_lead_pii(uuid)` למחיקת ליד אחד; `users-manage` עם כללי owner; הפריסה ל-Supabase ול-Vercel רצה רק אחרי CI ירוק על master. **מוסכמה:** כל פונקציה חדשה מסתיימת ב-`revoke all on function ... from public` + grant מפורש — ה-db-smoke נכשל אחרת. מיגרציה 142 (`close_stray_write_policies()`) מוחקת כל מדיניות כתיבה של anon/authenticated/public גם כשנוצרה ידנית בדשבורד (הבדיקה בפרודקשן מצאה 9 כאלה על טבלאות שלא במיגרציות); אין ליצור טבלאות או מדיניות דרך הדשבורד — רק במיגרציה.
> - **אמינות:** נעילת שיחה כ-lease על `conversations.turn_lock_until` (ה-advisory lock דלף דרך ה-pool); `leads.awaiting_reply` (עמודה מחושבת) מסננת ב-SQL לפני ה-limit; `merge_leads` v3 מאחד שיחות (וסוגר פריטי תור כפולים, משאיר turn שבתור על השיחה המאוחדת); `automation-tick?dryRun=true` באמת לא מריץ כלום; שער כפילות ל-journeys; כשל ספק חולף בתשובת AI → 503 ו-retry מה-dispatcher בלי להעביר את הליד ל-Mia; `email-replies-poll` לא נתקע על מייל שלא ניתן להעביר (3 ניסיונות + התראה).
> - **חוק הספאם:** `consent_email=false` חוסם תמיד (גם כש-requireConsent כבוי); זיהוי "הסרה/ביטול/מחק" (פעלים דו-משמעיים רק כהודעה שלמה — "בטל את הפגישה" נשאר שיחה) והודעות ארוכות שמזכירות את רשימת התפוצה; מילות מפתח מההגדרות מתווספות לברירת המחדל ולא מחליפות אותה; תשובת "חזור" במייל מחזירה לרשימה; GET על קישור ההסרה מציג דף אישור (סורקי קישורים לא מסירים יותר); אימות הטוקן מקבל גם סוד ייעודי וגם את מפתח ה-service-role.
> - **התראות:** מייל יוצא מכתובת ערוץ המייל אם `ALERT_EMAIL_FROM` חסר; receipts של Meta נרשמים על ההתראה (131049); נדרשת תבנית UTILITY — ראה `docs/runbooks/owner-step-by-step.md` בעיה 11. **28.11 (מיגרציה 145):** הבעלים ביקש להפסיק וואטסאפ ומייל; המתג הוא השורה `crm_config.notifications` (`channels`, `minSeverity=error`) שנקראת ב-`_shared/alert-policy.ts` — טלגרם בלבד, תקלות בלבד; התראות שדוכאו נרשמות ב-`operator_alerts` עם `suppressed_reason` ונספרות ל-throttle ול-watermark של הדיגסט. שינוי המדיניות = מיגרציה, לא דשבורד. טלגרם עצמו עדיין ללא סודות בפרודקשן (`docs/runbooks/operator-alerts-setup.md`).
> - **תקרית 24.11:** המסד נחנק (Supabase דיווחה db/auth/rest UNHEALTHY), תוקן ב-Restart דרך `ops-skipped-leads.yml` (`restart_project=true`, מסרב כשהמסד בריא). הדוח מתחיל עכשיו בבריאות הפרויקט, דיסק ו-compute, ומציג סשנים/שאילתות/טבלאות גדולות. נמצאו 5 משימות cron שהושבתו ידנית ב-5.11 — מיגרציה 143 מפעילה אותן מחדש וה-db-smoke נכשל אם משימת `karnaf_*` אינה פעילה. מיגרציה 144 מתקנת את `purge_rate_limit_buckets()` (011) שנכשלה כל שעה עם "query returned more than one row" (`returning 1 into` על מחיקה מרובת שורות) — הטבלה `webhook_rate_limit` לא נוקתה מעולם; הדוח מציג `cron last run per job` כדי לתפוס כשל כזה בפעם הבאה.
> - **כלים:** `api/` ב-typecheck/lint; `supabase-js` נעול ל-2.117.2; mirrors חדשים ב-`lib/runtime` (webhook-signature, email-unsubscribe, broadcast-segment); טבלת env מלאה ב-`docs/runbooks/secret-rotation.md`.

מסמך זה הוא נקודת ההתחלה של המפתח שמקבל את הפרויקט. הוא משלים את [DEPLOYMENT.md](DEPLOYMENT.md) (פעולות פריסה מעשיות) ואת [IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md) (תיעוד מצב הקוד). מחליף את [OPEN-WORK-PLAN.md](OPEN-WORK-PLAN.md) הישן.

---

## 1. סקירה כללית

**מה זה:** CRM מבוסס WhatsApp + AI שנועד למכור את התוכנית הדיגיטלית "הדרך לדירה". ליד נכנס מטופס/WhatsApp/אימייל → AI מסווג ומגיב → Mia (אדם) מתערבת רק כשצריך → תשלום → ליד ב־`won` → אונבורדינג אוטומטי.

**Stack בקצרה:**
- **DB:** Supabase Postgres 15 + RLS + pg_cron + pg_net + Storage.
- **Backend:** Supabase Edge Functions ב־Deno (טייפסקריפט).
- **AI:** OpenAI Chat Completions עם playbook system + forbidden-claim filter + state-machine enforcement + circuit breaker.
- **Frontend:** React 19 + Vite 7 + Tailwind 4 + TanStack Query 5 + React Router 6 + Supabase JS 2.

**ריפו:** https://github.com/mogibot/karnaf-crm  
**ענף ראשי:** `master`  
**Last commit בעת כתיבת המסמך המקורי:** `248edcc` (docs)

**Pipeline מאומת לאחר סבב הייצוב האחרון:**
```
typecheck  ✓
lint       ✓
tests      ✓  suites הורחבו מעבר ל-151 המקוריים
build      ✓
```

---

## 2. ארכיטקטורה

```
┌─────────────────────────────────────────────────────────┐
│ Public webhooks (verify_jwt=false, signed + rate-limited)│
│ whatsapp-webhook ─── payment-webhook ─── email-webhook  │
│ provider-status-webhook ─── leads-intake                │
└─────────────┬─────────────────────────┬─────────────────┘
              │                         │
              ▼                         ▼
   ┌────────────────────┐   ┌──────────────────────┐
   │ Internal cron jobs │   │ AI orchestrator      │
   │ sla-worker         │   │ orchestrate-message  │
   │ nightly-jobs       │   │ (advisory locks +    │
   │ purge-rate-limit   │   │  state-machine RPC)  │
   └─────────┬──────────┘   └──────────┬───────────┘
             │                         │
             └──────────┬──────────────┘
                        ▼
        ┌───────────────────────────────────┐
        │  Postgres + RLS + RPCs            │
        │  18 migrations (001 → 018)        │
        │  • lead lifecycle state machine   │
        │  • prompt_variants A/B            │
        │  • whatsapp-media storage bucket  │
        └───────────────┬───────────────────┘
                        ▼
        ┌───────────────────────────────────┐
        │  Operator endpoints (JWT-gated)   │
        │  dashboard / lead-detail /        │
        │  leads-list / queue-list /        │
        │  analytics / users-manage /       │
        │  prompt-variants / admin-actions /│
        │  send-reply / queue-resolve       │
        └───────────────┬───────────────────┘
                        ▼
        ┌───────────────────────────────────┐
        │  React operator console           │
        │  Login → Dashboard / Leads /      │
        │  LeadDetail / Queue / Analytics / │
        │  Users / Prompts                  │
        └───────────────────────────────────┘
```

---

## 3. מבנה הריפו

```
karnaf-crm/
├─ apps/web/                  React operator console (Vite root)
│  └─ src/
│     ├─ auth/                AuthProvider, ProtectedRoute, LoginPage
│     ├─ components/          Layout, Toast, Spinner, Badge, ErrorBoundary
│     ├─ lib/                 api, supabase, types, format, i18n,
│     │                       observability, queryClient, hooks
│     ├─ pages/               Dashboard, Leads, LeadDetail, Queue,
│     │                       Analytics, Users, PromptVariants
│     ├─ test/setup.ts        Testing-Library bootstrap
│     ├─ index.css            Tailwind v4 entry + design tokens
│     ├─ main.tsx, router.tsx
│     └─ vite-env.d.ts
│
├─ lib/                       Node-side mirrors of Deno _shared
│  ├─ runtime/                state-machine, phone, ai-validation,
│  │                          forbidden-claims, conversation-window,
│  │                          webhook-signature, transcript-summary,
│  │                          playbooks, client-identifier  (+ tests)
│  └─ view-models/            דanis* helpers used by lib/runtime
│
├─ supabase/
│  ├─ migrations/             001 → 017 (see DEPLOYMENT.md §1)
│  ├─ functions/
│  │  ├─ _shared/             env, cors, logger, auth, supabase,
│  │  │                       webhook-signature, lead-service,
│  │  │                       queue-service, conversation-lock/window,
│  │  │                       circuit-breaker, idempotency, rate-limit,
│  │  │                       whatsapp-provider, ai-* runtime,
│  │  │                       playbooks, forbidden-claims,
│  │  │                       prompt-variant, transcript-summary,
│  │  │                       media-fetch
│  │  ├─ whatsapp-webhook/    Public webhooks
│  │  ├─ payment-webhook/
│  │  ├─ provider-status-webhook/
│  │  ├─ email-webhook/
│  │  ├─ leads-intake/
│  │  ├─ orchestrate-message/  Service-role internals
│  │  ├─ sla-worker/
│  │  ├─ nightly-jobs/
│  │  ├─ admin-actions/        JWT-gated operator endpoints
│  │  ├─ dashboard-summary/
│  │  ├─ lead-detail/
│  │  ├─ leads-list/
│  │  ├─ queue-list/
│  │  ├─ analytics-summary/
│  │  ├─ send-reply/
│  │  ├─ queue-resolve/
│  │  ├─ users-manage/
│  │  └─ prompt-variants/
│  ├─ config.toml             verify_jwt mapping per function
│  └─ seed.sql
│
├─ e2e/                       Opt-in Playwright (login.spec.ts)
├─ integration/               Opt-in vitest vs `supabase start`
├─ .github/workflows/ci.yml   typecheck → lint → test → build
├─ DEPLOYMENT.md              ← קרא ראשון
├─ IMPLEMENTATION-STATUS.md
├─ HANDOFF.md                 ← המסמך הזה
├─ OPEN-WORK-PLAN.md          (ישן, מוחלף ע"י HANDOFF.md)
├─ karnaf-crm-full-spec.md    מפרט מקורי, מקור אמת מוצרי
└─ <שאר מסמכי ה-spec>          רקע מעמיק
```

---

## 4. מה הושלם — סיכום ב־commits

הריפו ב־GitHub כעת מכיל 6 commits שנדחפו ב־2026-04-28:

| Commit | תיאור |
|---|---|
| `fc91ecc` | **chore: workspace tooling** — package.json, package-lock.json, tsconfig (strict + paths), vite/vitest/eslint/prettier configs, .env.example, GitHub Actions CI, playwright.config.ts |
| `62b8473` | **feat(db): hardening migrations 002-017** — profiles + RLS + state-machine RPCs + analytics views + rate limit + retention + scheduled jobs + prompt_variants A/B + media bucket + email/summary config |
| `2ee2449` | **feat(backend): hardened Edge Functions** — 5 public webhooks (HMAC + rate-limit), 3 service-role workers (orchestrator, sla-worker, nightly-jobs), 9 JWT-gated operator endpoints, AI runtime עם playbooks + variants + circuit breaker |
| `ff830aa` | **feat(frontend): Tailwind shell + auth + 7 pages** — Dashboard, Leads, LeadDetail, Queue, Analytics, Users, PromptVariants עם toasts + i18n seam + a11y |
| `9c59977` | **test: 151 vitest suites + Playwright + integration harness** — 77 unit (lib/runtime) + 74 component (apps/web), opt-in E2E + integration |
| `248edcc` | **docs: DEPLOYMENT.md + IMPLEMENTATION-STATUS.md + OPEN-WORK-PLAN.md** |
| `f1063ab` | **fix: stabilize operator auth and queue urgency** |
| `7238334` | **docs(README): rewrite root README as router to HANDOFF / DEPLOYMENT / STATUS** |
| `e76a5ea` | **feat(i18n): route more high-traffic UI through dictionary seam** |
| `db2160b` | **test: component coverage for AnalyticsPage, QueuePage, PromptVariantsPage** |
| `b8e53d5` | **feat(analytics): cohort breakdown + first-response SLA tracking** |

`git log origin/master..HEAD` יראה את אלה אם מ־clone חדש.

---

## 5. מה לא מוכן עדיין — סדור לפי דחיפות

### 🔴 סבב השיקום 2026-09-04 — PR #84 (ענף `claude/campaign-broadcasts-handoff-elew7z`)

מה שנמצא ותוקן, בקצרה (פירוט מלא בהודעות הקומיטים):

| בעיה | שורש | תיקון |
|---|---|---|
| מסך השיחה ריק | `sla_breach` נכתב כל 10 דק' (2,219 שורות/3 לידים ב-30 יום) → `activities` → תקרת 400 | הצ'אט מ-`messages`; גייטינג על `created`; מיגרציה 123 מנקה |
| אפס התראות | טלגרם בלבד, מעולם לא הוגדר | `_shared/operator-alert.ts`: וואטסאפ + Resend + טלגרם, ledger `operator_alerts`, throttle |
| אוטומציות זמן מתות | מיזוג 72854e7 מחק 201 שורות מ-`automation-tick` | שוחזר **במצב יבש** — `AUTOMATION_TIME_RULES=live` רק אחרי אישור לכל כלל |
| קליטה שקטה מ-27.8 | לא מהקוד — Meta | `webhook_inbox` מחווט; `meta-template-status action=subscription`; watchdog לשקט |
| באנר אדום שקרי | heartbeat רק בהצלחה מלאה; `[]` מ-RLS = "כולם מתים" | heartbeat על כל ריצה; מצב "לא זמין" נפרד |

**מצב 2026-09-10 (אחרי ה-Restart):**
- **מסד הנתונים** — נפתר 9.9 אחרי Restart project. כל ה-heartbeats בדקות, תור pg_net ריק, `lead_events` ≈5k שורות.
- **היסטוריית pg_cron** — ה-drain (job 14) סיים; בוטל ב-10.9. מיגרציה 125 הוחלה (Deploy #43): ניקוי לילי ל-14 יום. **בלי אינדקס** — `cron.job_run_details` בבעלות supabase_admin ו-postgres לא רשאי ליצור עליו אינדקס (42501).
- **הדייג'סט השעתי מעולם לא רץ** — ל-`operator-digest` לא הייתה כניסה ב-`supabase/config.toml`, כלומר `verify_jwt=true`, וה-gateway דחה את ה-bearer של pg_cron ב-401 `UNAUTHORIZED_INVALID_JWT_FORMAT` בכל שעה (מתועד ב-`net._http_response`). תוקן ב-10.9 ונפרס. זה גם למה לא הייתה התראת `intake_silence` על 3 ימים בלי הודעה נכנסת (האחרונה 7.9 05:01 UTC).
- **`sla_tick` שלח וואטסאפ זהה כל 70 דק'** — מונים עומדים (payment_pending, deal_stalled, meeting_outcome_pending) הפעילו את ההתראה בכל טיק אבל לא היו במפתח ה-dedupe, וה-throttle היה 60 דק'. עכשיו: כל המונים במפתח, צורה זהה חוזרת פעם ב-6 שעות.
- **דוח ה-dry-run (10.9 14:00 UTC):** 297 לידים נסרקו, **0 התאמות** בכל הכללים המופעלים (b5, b6, b7, b14 על `time.elapsed`; b3 על `deal.investor_open`). `AUTOMATION_TIME_RULES=live` עדיין לא הוגדר — ממתין לאישור הבעלים כלל-כלל.
- **התראות** — וואטסאפ מגיע ✅. מייל מדולג: חסר `ALERT_EMAIL_FROM`.
- **Meta מגיע ל-webhook** — `webhook_inbox` מקבל callbacks של סטטוס אחרי כל התראה יוצאת (`unsupported_payload` = עדכון סטטוס, לא הודעה). כלומר החיבור תקין; פשוט אין הודעות נכנסות מלקוחות מאז 7.9.
- **`auth.audit_log_entries` ריק** (0 שורות ב-7 ימים) — Supabase לא כותב לשם במופע הזה. לא תקלה שלנו.
- **PR #84 מוזג 2026-09-10** אחרי שהבעלים הסיר את דרישת ה-review מהגנת הענף (המחבר לא יכול לאשר את עצמו). Deploy Supabase #44 על master ירוק.
- **אישור דיוור ללידים מדפי נחיתה (14.9)** — החלטת הבעלים: כל מי שמגיע מדף נחיתה מאשר דיוור. מיגרציה 126 תפסה רק `source='landing_page'` (ליד אחד); בפועל 314 מתוך 337 הלידים הם `responder_form` (טפסי רב מסר — שם דפי הנחיתה). מיגרציה 127: הפרדיקט `public.is_form_source(source)` (landing_page, responder_form, lead_magnet, presale_form, webinar, webinar_registration, investor_mentorship_form) — backfill של `consent_email=true` לכל ליד כזה בלי ערך, אירוע `consent_granted` לכל ליד, וטריגר על insert ללידים חדשים. וואטסאפ/אינסטגרם/ידני/פייסבוק לא נכללים. `false` מפורש לא נדרס; `consent_whatsapp` לא נגעו. טקסט הטופס בדף הנחיתה עודכן ("...וקבלת דיוור במייל"). כלל רב מסר `b20` עדיין כבוי וללא list_id — הסכמה לבד לא מוסיפה לרשימה.
- **הסכמה ניתנת לעריכה דרך ה-CRM (14.9)** — עד עכשיו אף מסלול ניהול לא קיבל את שדות ההסכמה (`update_lead_meta` ענה "No meta fields to update"). עכשיו: `admin-actions` `update_lead_meta` מקבל `consent_email` / `consent_whatsapp` (true/false/null), חותם `consent_updated_at` ורושם `consent_granted` / `consent_revoked` עם `basis:'manual'`; `bulk-lead-actions` קיבל פעולה `set_consent` (channel + value, עד 200 לידים, אירוע לכל ליד); במסך הליד שורות ההסכמה הפכו לנפתחות (owner/admin/mia), ובסרגל הפעולות המרובות נוסף "הסכמת דיוור". הפרונט מגיע לפרודקשן רק אחרי מיזוג ל-master.
- **הסכמה כברירת מחדל + הסרה בכל הודעה (15.9, מיגרציה 128)** — כל ליד חדש מכל מקור מקבל `consent_email`/`consent_whatsapp=true` בכניסה (basis `default_opt_in`, או `form_submission` למקורות טופס). `_shared/opt-out.ts` (מראה ב-`lib/runtime`): זיהוי "הסר"/STOP וכו' בהודעה קצרה בוואטסאפ/אינסטגרם/מייל → `applyOptOut` (שני הדגלים false, `no_proactive_contact`, אירוע `consent_revoked`, ביטול journeys/dispatch/recipients בהמתנה) + אישור הסרה; "חזור" מחזיר. ה-AI (playbook `opt_out`) עושה אותו דבר. `contact-guard` חוסם וואטסאפ יזום כש-`consent_whatsapp=false`. `dispatch-outbound` מוסיף את שורת ההסרה מ-`crm_config.messaging` לכל טקסט יזום (freeform + fallback); לתבניות מטא בשם — הפוטר חייב להיות בתבנית, וסנכרון התבניות מסמן `has_opt_out` ומתריע על תבניות שיווק בלעדיו. מייל: שורת הסרה בשלד + חוזה `ravmesser_unsubscribe_v1` (`intake_source_contracts.action='revoke_consent'`). `reengagement` עבר לתור. 18 לידים ישנים עם consent null — לא נגעו.
- **מעבר ל-Resend בתפוצות מייל (15.9)** — `broadcast-dispatch` היה מקודד לרב מסר והתעלם מ-`crm_config.email_channel.provider`, ולכן שינוי ההגדרה ל-`resend` לא עשה כלום. עכשיו: `_shared/email-channel.ts` (קורא provider + preflight אחד לתזמון ולשליחה), `_shared/resend.ts` (שליחה פר-נמען עם Idempotency-Key, סיווג 429/5xx כזמני), `_shared/email-unsubscribe.ts` + פונקציה ציבורית `email-unsubscribe` (טוקן HMAC לכל ליד, GET דף אישור בעברית, POST one-click לפי RFC 8058, `applyOptOut` scope email), קישור הסרה בכל מייל שיווקי + כותרות `List-Unsubscribe`, עמודה `broadcast_recipients.provider_ref` (מזהה ההודעה ב-Resend), כרטיס "ערוץ מייל" בהגדרות (ספק / שם שולח / כתובת שולח / reply-to). מיגרציה 130 מעבירה את הספק ל-resend ומעתיקה את הג'ימייל ל-replyTo. **חסום עד שהבעלים יאמת דומיין ב-resend.com/domains ויכתוב כתובת שולח עליו** — תזמון תפוצת מייל נחסם בכוונה עד אז (קוד `resend_domain_not_verified`). החבילה החינמית: 100 מיילים ביום, ל-311 צריך חבילה בתשלום.
- **⚠️ לידים חדשים לא נשמרו 15.9–1.10** — הטריגר `leads_landing_page_consent_after_insert` ממיגרציה 128 השתמש ב-`text[] || 'email'`, ש-Postgres מפרש כמערך||מערך → `malformed array literal` על **כל** הכנסת ליד. תוקן ב-PR #96 (מיגרציה 134, `array_append`) + בדיקת CI חדשה `db-smoke` שמריצה את כל המיגרציות על Postgres אמיתי ויוצרת ליד. לידים מהתקופה הזו לא נכנסו ל-CRM: לידי האתר בגיליונות הגיבוי, לידי Make/פייסבוק ב-Lead Center.
- **תשובות לדיוור מייל (1.10)** — תשובות הלכו ל-`replyTo` (ג'ימייל הבעלים), ולכן מי שענה "הסר" לדיוור של 29.9 לא הוסר (רק 5 שלחצו על הקישור). חדש: `email-replies-poll` (cron כל 5 דקות, מיגרציה 135) מושך מ-Resend Receiving (`GET /emails/receiving`), מעבד דרך `_shared/inbound-email.ts` (משותף ל-`email-webhook`; זיהוי הסרה על טקסט התשובה בלבד אחרי `extractReplyText` — לפני כן ציטוט הדיוור גרם ל-`detectOptOut` לפספס תמיד), לא יוצר לידים משולחים לא מוכרים, ומעביר כל תשובה ל-`email_channel.forwardTo`. `replyTo` עובר ל-`inboundAddress` (`reply@reply.karnafnadlan.com`) רק אחרי שהבעלים מוסיף MX ובדיקת קליטה עוברת (ops: `email_test` + `email_test_target=inbound`, `run_replies_poll`, `switch_reply_to_inbound`). תשובות 29.9: ops `revoke_email_consent` אחרי שהבעלים מחבר את Gmail של karnaf.yazamut.
- **וואטסאפ — החלטת הבעלים 28.9** — כפתור הוואטסאפ באתר מוביל עכשיו למספר הוואטסאפ העסקי של הבעלים (מעט פניות, הוא עונה בעצמו), לא למספר ה-CRM. לפי בקשתו: הבוט ממשיך לענות על מספר ה-CRM, והודעת הפתיחה ללידים חדשים (`lifecycle_landing_lead_welcome`) ממשיכה. לידים שכותבים למספר העסקי לא נכנסים ל-CRM. ההתראה `intake_silence` ב-`operator-digest` לא מתבססת יותר על הודעות לקוחות (6 שעות); היא נשלחת רק אם אין אף קריאה של Meta ל-`whatsapp-webhook` (כולל אישורי מסירה) במשך 36 שעות.
- **וואטסאפ — אבחון 28.9** — Meta מוגדרת נכון (האפליקציה מנויה ל-WABA, המספר 972559925725 על Cloud API, ה-webhook מצביע על `whatsapp-webhook`, איכות GREEN). אבל מאז 7.9 הגיעו רק אישורי מסירה ואף הודעת לקוח — כלומר אף אחד לא כותב למספר הזה. אישורי המסירה נזרקו כ-`unsupported_payload` (ל-Meta יש כתובת webhook אחת לאפליקציה; `provider-status-webhook` לא קיבל כלום) — תוקן ב-PR #93 (`_shared/provider-status.ts`). 266 שליחות נכשלו ב-30 יום עם #131047 (הודעה חופשית מחוץ לחלון 24 שעות) — אלה ההתראות לבעלים: Meta קיבלה אותן ודחתה אחר כך, ולכן ה-ledger רשם "נמסר". `operator-alert` בודק עכשיו את `last_inbound_at` של מספר הבעלים ושולח תבנית מחוץ לחלון. בדיקה: `whatsapp-channel-status` + שלושת חלקי הוואטסאפ בדוח ה-ops.
- **קמפיין ה-311 מתוזמן** ל-29.9 18:00 שעון ישראל (15:00Z), דרך ה-ops input `schedule_broadcast_id`. ניתן לבטל במסך התפוצות עד אז.
- **Resend חי (28.9)** — `karnafnadlan.com` מאומת ב-Resend. פונקציה `email-channel-status` שואלת את Resend על הדומיינים (בעלים/מנהל, או מפתח service role לדוח ה-ops; `verify_jwt` חייב להישאר true) ושולחת מייל בדיקה רק לכתובת של המבקש. מיגרציה 133: `fromEmail = info@karnafnadlan.com`, `replyTo` נשאר הג'ימייל. דוח ה-ops מדפיס את מצב Resend בכל הרצה ומקבל `email_test` + `email_test_broadcast_id`. קמפיין ה-311 (`7e269453…`) עדיין `failed` וממתין לאישור הבעלים אחרי מייל הבדיקה, ולחבילה בתשלום ב-Resend (החינמית: 100 ביום). הערה: ב-28.9 ~15:40 נתוני `pg_stat` התאפסו (n_live_tup = 0) — ספירות אמיתיות תקינות (337 לידים, 656 אירועי consent), כנראה ריסטארט של ה-DB.
- **תפוצת מייל 14.9 נכשלה** — "ravmesser not configured": ארבעת הסודות `RAVMESSER_*` חסרים ב-Supabase. ה-worker/cron תקינים (200 כל דקה). תוקן: `broadcasts.last_error/started_at/finished_at`, heartbeat `broadcast_dispatch`, סירוב לתזמן/לנסות שוב תפוצת מייל בלי הסודות, פעולה `retry` וכפתור "שלח שוב". הבעלים: להוסיף את הסודות (runbook רב מסר) ואז "שלח שוב".
- מדריך לבעלים: `docs/runbooks/owner-step-by-step.md`.


### ✅ מוזג — סבב "מינימום לחיצות" (PR #83, 2026-08-16) וסבב השיקום (PR #84, 2026-09-10)

שני הסבבים ב-`master`. הפרונט נפרס ל-Vercel מהמיזוג של #84 (תיקון הכניסה, `/admin/status`, שערי תפקידים); ה-backend נפרס ב-"Deploy Supabase" #44 על master (אין מיגרציות ממתינות — 122–125 כבר הוחלו מהענף). הענף `claude/campaign-broadcasts-handoff-elew7z` אופס ל-master להמשך עבודה.

הסבב הראשון הוסיף מענה אינליין מהאינבוקס, סיווג מהיר, קיצורי מקלדת ומיון ברשימת הלידים.

**ה-backend כבר בפרודקשן** (2026-08-14, ריצת "Deploy Supabase" #35 שהופעלה ידנית על הענף): מיגרציות 118+119 הוחלו (מתברר ש-v4 מעולם לא הוחלה — הפרודקשן רץ על v3 עד עכשיו), וה-edge functions `leads-list`, `broadcasts`, `meta-template-status` נפרסו. שינוי ה-RPC הוא append-only, כך שהפרונט הקיים ממשיך לעבוד ללא שינוי.

**בדיקה אחרי הפריסה:** כרטיס בליין "לענות עכשיו" מציג "השב כאן 💬", וה-digest היומי בטלגרם ממשיך להגיע.

אימות ללא קרדנשיאלס: `npx playwright test e2e/inbox-stubbed.spec.ts` — חבילת e2e עם backend מסומלץ שרצה בכל סביבה (ראו הערות בקובץ עצמו).

### P0 — חוסמי הפעלה בפרודקשן

אלה דברים שאי אפשר לקבל לידים אמיתיים בלעדיהם. כולם תלויים ב־credentials שלך (לא בקוד).

| # | משימה | עומק | תלות |
|---|---|---|---|
| P0.1 | **לפתוח Supabase project + לחבר ה־CLI** (`supabase link`) | 30 דק' | חשבון Supabase |
| P0.2 | **`supabase db push`** של 17 המיגרציות | 5 דק' | P0.1 |
| P0.3 | **להפעיל extensions:** pgcrypto, pg_cron, pg_net, vault | 2 דק' | P0.1 — Dashboard > Database > Extensions |
| P0.4 | **להגדיר `app.sla_worker_url` + `app.nightly_jobs_url`** ב־Postgres + להכניס `sla_worker_secret` ל־vault | 10 דק' | P0.3 — DEPLOYMENT.md §2 |
| P0.5 | **להכניס את כל ה־secrets ל־Edge Functions** (טבלה ב־DEPLOYMENT.md §3) | 30 דק' | חשבונות Meta/Open AI/payment |
| P0.6 | **`supabase functions deploy`** של כל 19 ה־functions | 5 דק' | P0.5 |
| P0.7 | **להגיש ל־Meta את template `karnaf_followup_v1` בעברית + לחכות לאישור** | 10 דק' עבודה + 24-72 שעות המתנה | חשבון Meta WABA |
| P0.8 | **לחבר webhook ב־Meta** ל־`/whatsapp-webhook` עם ה־VERIFY_TOKEN | 10 דק' | P0.6 |
| P0.9 | **לקבל מ־רב מסר/Skooler דוגמת payload + מנגנון חתימה** ולהתאים אם צריך | 1-2 שעות | קשר עם רב מסר |
| P0.10 | **לחבר את הטפסים** (landing pages, webinar) ל־`/leads-intake` עם HMAC | 1 שעה לכל מקור | INTAKE_WEBHOOK_SECRET |
| P0.11 | **ליצור משתמש ראשון Mia** + לקדם ל־`role='owner'` (DEPLOYMENT.md §7) | 5 דק' | P0.6 |
| P0.12 | **לפרוס frontend ב־Vercel** עם `VITE_SUPABASE_*` envs | 30 דק' | חשבון Vercel + דומיין |
| P0.13 | **CORS_ALLOWED_ORIGINS** בדומיין הפרודקשן + לדפלוי functions שוב | 5 דק' | P0.12 |
| P0.14 | **לרוץ על Pre-flight checklist** ב־DEPLOYMENT.md §9 | 1 שעה | הכל למעלה |

> סה"כ עבודה אנושית: ~6-8 שעות + 24-72 שעות המתנה לאישור template ב־Meta.

### P1 — דורש עבודת מפתח, לא חוסם הפעלה אבל קריטי לאיכות

| # | משימה | עומק | סטטוס |
|---|---|---|---|
| P1.1 | **Sentry SDK אמיתי** במקום ה־POST hook הבסיסי שב־`lib/observability.ts` | חצי יום | hook קיים → לחבר `@sentry/react` |
| P1.2 | **Iteration על ה־prompts בעברית** מול 50 שיחות אמת בשבועיים הראשונים. `/prompts` UI מוכן | מתמשך, 5-10 שעות בשבוע | Infra A/B מוכן |
| P1.3 | **Component tests** לזרמי מסך חסרים נוספים מעבר לכיסוי החדש של AnalyticsPage, QueuePage, PromptVariantsPage | חצי יום | כיסוי למסכים הללו כבר נוסף |
| P1.4 | **Playwright** הרחבת `e2e/` מעבר ל־login: send-reply, mark_won, queue resolve, admin role gating | יום | בסיס מוכן |
| P1.5 | **Integration tests מול `supabase start`** הרחבת `integration/orm.spec.ts` ל־webhooks דרך HTTP, לא רק RPCs | יום-יומיים | בסיס מוכן |
| P1.6 | **Outbound email composer** (היום email-webhook הוא inbound only). דורש ספק email + form ב־UI | 1-2 ימים | תלוי בבחירת ספק |
| P1.7 | **תרגום מלא של ה־UI דרך `t()` seam** (היום יותר מסכי ליבה כבר מחוברים, אך לא הכל) — מועיל גם אם נשארים בעברית | חצי יום | infra קיים |
| P1.8 | **Bootstrap admin promotion** (`014_bootstrap_admin.sql`) — לסקור ולוודא שהיא תואמת אסטרטגיית הצטרפות | שעה | אתה כתבת את זה ידנית |

### P2 — איכות לטווח קצר-בינוני

| # | משימה | עומק |
|---|---|---|
| P2.1 | **Mobile UI smoke** ב־iPhone + Android אמיתיים (ה־responsive Tailwind נראה טוב, צריך לוודא) | חצי יום, ידיים על מכשיר |
| P2.2 | **Accessibility audit ידני** ב־axe-core/Lighthouse + תיקונים | יום |
| P2.3 | **`prompt-variants` analytics לעומק** — חיתוך לפי source/heat, לא רק playbook | יום |
| P2.4 | **Phone sales rep workflow** — היום יש form לתיעוד שיחה, אפשר להעמיק (call queue, scheduling, callbacks) | 2-3 ימים |
| P2.5 | **שיפור transcript summary** — קונפיגורציה ב־`crm_config.summary_runtime` קיימת, אפשר להעמיק עם chunking, multi-turn distillation | 1-2 ימים |
| P2.6 | **Backups verification** — Supabase יש PITR אוטומטי, אבל לתעד RPO/RTO ולעשות restore drill | חצי יום |
| P2.7 | **API documentation** — להפיק OpenAPI מה־Edge Functions (לטובת אינטגרציות עתידיות) | יום |

### P3 — מעבר 100/100, מסלול ארוך טווח

| # | משימה | עומק |
|---|---|---|
| P3.1 | **Multi-product support** — היום ה־schema תומך, אבל ה־AI/playbooks מקודדים ל"הדרך לדירה" | 3-5 ימים |
| P3.2 | **Cohort analytics** — להעמיק מעבר ל-week/source שכבר נוספו, לכיוון retention, time-to-purchase, source ROI | 1-2 ימים |
| P3.3 | **WhatsApp media analysis** (תמונות, אודיו) ב־AI — היום נשמר ב־Storage אבל לא נקרא | 2-3 ימים |
| P3.4 | **Instagram DM ingestion** דרך Meta Graph API | 1-2 ימים |
| P3.5 | **Slack/Telegram notifications** ל־alerts (SLA breach, hot lead) | יום |

---

## 6. תלויות חיצוניות שהמפתח לא יכול לפתור לבד

המפתח יצטרך ממך:

| תלות | למה | מי הולך להשיג? |
|---|---|---|
| Supabase project credentials | DB + Edge Functions | בעל המוצר |
| Meta WhatsApp Business Account + permanent token + WABA Phone ID + App Secret | Inbound + Outbound WhatsApp | בעל המוצר (verification דורש מסמכים עסקיים) |
| OPENAI_API_KEY | AI runtime | בעל המוצר (חשבון בתשלום) |
| חתימת webhook ל־רב מסר/Skooler + sample payload | Payment integration | קשר ישיר עם הספק |
| INTAKE_WEBHOOK_SECRET (אתה ממציא) + הגדרת HMAC בכל טופס לידים | Lead intake | בעל המוצר + מי שמתחזק טפסים |
| EMAIL_WEBHOOK_SECRET + ספק email (Mailgun/Postmark/SendGrid) | Email channel | בעל המוצר |
| נוסח טקסט ל־`karnaf_followup_v1` template + שפה | Outbound מחוץ ל־24h window | בעל המוצר + Mia |
| First Mia user email + password | Login first time | בעל המוצר |
| Production domain | CORS + Vercel | בעל המוצר |
| Vercel team/account | Frontend hosting | בעל המוצר |

עד שכל הפריטים האלה זמינים — המפתח יכול:
1. להריץ את הכל מקומית מול `supabase start`.
2. לכתוב בדיקות אינטגרציה.
3. לעבוד על P1/P2/P3 שלא תלויים ב־credentials.
4. להמשיך iterating על ה־UI.

---

## 7. סדר עבודה מומלץ למפתח

### שבוע 1 — חיבור לסביבה אמיתית
1. ליצור Supabase **staging** project (לא prod עדיין).
2. לעבור על P0.1-P0.6 ב־staging כדי לראות שהכל קם.
3. להגיש את ה־template ל־Meta (פעולה ארוכת המתנה — להתחיל מוקדם).
4. להפעיל את הוובהוקים מול Meta sandbox (ולא מספר פרודקשן עדיין).
5. לוודא שכל ה־checklist ב־DEPLOYMENT.md §9 עוברים על staging.

### שבוע 2 — חיווט מקורות אמיתיים
1. לחבר טופס אחד ל־`/leads-intake`.
2. לחבר webhook של רב מסר/Skooler ל־`/payment-webhook` (אחרי שיש sample payload).
3. לרוץ E2E מול staging (ידנית): ליד נכנס מ־טופס → AI עונה → תשלום → `won` → onboarding queue.
4. לבדוק ש־SLA worker רץ נכון (חיכיון של 12 שעות מבושם דרך `update leads set last_inbound_at = now() - interval '13 hours'` ידני).

### שבוע 3 — Cutover לפרודקשן
1. ליצור Supabase **production** project.
2. לעבור על P0 כולו על ה־prod project.
3. להחליף ב־Meta את ה־webhook לכתובת ה־prod.
4. להחליף ב־טפסים ובקופה את ה־webhooks לכתובת ה־prod.
5. לפרוס ב־Vercel עם ה־ENVs של prod.
6. לעקוב על ה־logs (Supabase > Functions > Logs) ב־24 שעות הראשונות.

### שבוע 4+ — Iteration + P1/P2
1. Sentry + alerts.
2. Tuning של ה־prompts בעברית מול שיחות אמיתיות.
3. הרחבת ה־component tests + Playwright.
4. כל מה שמ־P1.

---

## 8. צ'קליסט קבלה (QA) לפני go-live

לפני שמספר WhatsApp אמיתי מפנה לוובהוק:

- [ ] `supabase db push` הצליח על production project, כל 17 המיגרציות.
- [ ] `select * from cron.job` מציג: `karnaf_sla_worker`, `karnaf_nightly_jobs`, `karnaf_purge_rate_limit`.
- [ ] `pgcrypto`, `pg_cron`, `pg_net`, `vault` מופעלים.
- [ ] `vault.create_secret('<random>', 'sla_worker_secret')` רץ.
- [ ] `app.sla_worker_url` ו־`app.nightly_jobs_url` מוגדרים ב־`alter database postgres set ...`.
- [ ] Frontend עולה ב־Vercel; דף login מופיע ב־production domain.
- [ ] Mia user נוצר עם `role='owner'`. הצליח להתחבר.
- [ ] `/dashboard` נטען ללא שגיאות.
- [ ] `GET /whatsapp-webhook?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=42` מחזיר `42`.
- [ ] שלחת הודעה מ־WhatsApp אישי לטסטים — היא הופיעה ב־`messages` עם `provider_message_id` ייחודי.
- [ ] ב־`ai_decisions` יש שורה עם `execution_status='openai_success'` (אם מודל מחובר).
- [ ] AI שלח reply שהגיעה ל־WhatsApp.
- [ ] שלחת payload בדיקה ל־`/payment-webhook` עם signature תקין → ליד עבר ל־`won` + `lead_tasks` עם `flow=onboarding_kickoff` נוצרו.
- [ ] Mia הצליחה לסמן ליד DNC מתוך `/leads/<id>` → סטטוס עבר ל־`do_not_contact`.
- [ ] Mia שלחה manual reply דרך LeadDetail → ההודעה הגיעה לוואטסאפ.
- [ ] Mia הוסיפה log of phone call → טאסק `phone_call_logged` נוצר.
- [ ] Owner נכנס ל־`/users` והוסיף משתמש viewer חדש; viewer לא רואה את `/users` ולא את `/prompts`.
- [ ] Owner נכנס ל־`/prompts`, יצר variant נוסף עם weight=50 על playbook `qualification`, וראה אותו ב־`/analytics` תוך כמה דקות.
- [ ] בקשת "תסיר אותי" מ־WhatsApp → `lead_status='do_not_contact'`, ה־AI לא שולח עוד.

---

## 9. תפעול שוטף (Day-2)

### Logs
- Supabase Studio > Logs > Edge Functions. סנן לפי `fn` או `correlationId`.
- כל webhook ו־orchestrator עוטף עם `correlation_id` שמתפזר לאורך כל ה־chain — זה ה־primary key ל־debug.

### Metrics
- `/analytics` ב־UI מציג funnel + source perf + AI vs Mia + prompt variants.
- `select * from v_recent_activity limit 20` ב־SQL ל־live activity.

### Health checks (אוטומטיים)
- `karnaf_sla_worker` רץ כל 10 דקות. אם אין `select * from work_queue where queue_type='sla_risk'` למרות שיש לידים ישנים — הבעיה היא ב־vault secret או ב־`app.sla_worker_url`.
- `karnaf_nightly_jobs` רץ ב־02:00 IL.

### Operations Mia עושה יומיומית
1. בודקת `/queue` (תור אדום = SLA risk / human handoff / phone escalation).
2. עוברת על `/leads?heat=hot` לסקירה.
3. סוגרת payment-pending leads.
4. בסוף יום: marks won/lost/dnc.

### Audit trail
- כל פעולה ידנית כותבת ל־`lead_events` עם `actor_type`, `actor_id`, `event_payload.correlation_id`.
- `select event_type, actor_type, count(*) from lead_events where created_at > now() - interval '7 days' group by 1,2 order by 3 desc` ייתן תמונת פעילות.

---

## 10. שאלות שאני ממליץ לסגור עם המפתח לפני התחלה

1. **Staging vs Production** — האם פותחים שני Supabase projects? (מומלץ; ההפרדה זולה.)
2. **Domain strategy** — `crm.karnaf.com` או subdomain אחר? אצל איזה רשם?
3. **WhatsApp number** — האם זה מספר חדש ייעודי או הרחבת מספר קיים? (ה־spec ממליץ על מספר ייעודי.)
4. **Email provider** — אם רוצים inbound email, איזה ספק? (Mailgun/Postmark/SendGrid כולם עובדים עם הקוד הקיים בלי שינוי.)
5. **Outbound email** — האם בכלל רלוונטי? אם כן, צריך SMTP/API נפרדים.
6. **Sentry / Logflare** — חשבון קיים? אם לא, איזה ספק?
7. **Backup retention** — Supabase ברירת מחדל 7 ימים PITR. צריך יותר?
8. **Migration ownership** — מי כותב מיגרציות חדשות? פרוצדורת PR?
9. **Prompt iteration ownership** — מי כותב/מאשר נוסחי הודעות בעברית? Mia? בעלים?
10. **SLA אמיתי** — 12 שעות ב־spec, אבל בפועל מה האירוע בשעות הלילה? האם מותר ל־AI לענות אחרי 21:00?

---

## 11. מקורות לקריאה

לפי סדר חשיבות למפתח שמתחיל:

1. **DEPLOYMENT.md** — runbook פריסה צעד אחר צעד.
2. **IMPLEMENTATION-STATUS.md** — מה קיים בכל שכבה.
3. **HANDOFF.md** (המסמך הזה) — מה לעשות הלאה.
4. **karnaf-crm-full-spec.md** — מפרט מקורי, מקור אמת מוצרי.
5. **karnaf-crm-master-implementation-blueprint.md** — אדריכלות גבוהה.
6. **karnaf-crm-supabase-schema-spec.md** — תיאור הסכמה (יושב ביישום בפועל ב־migrations).
7. **karnaf-crm-env-secrets-deploy-map.md** — מפת secrets (כפול על DEPLOYMENT.md אבל מתאר את ה־"למה").
8. **autonomous-crm-operating-model.md** — אופי המוצר ופילוסופיית התפעול.
9. **karnaf-crm-build-roadmap.md, karnaf-crm-v1-engineering-backlog.md** — backlog מקורי, נחתך ב־HANDOFF.md הזה.

ב־`supabase/functions/README.md` יש מפת Edge Functions קצרה.

---

## 12. תמיכה / שאלות

הקוד מתועד בשפע inline. כל פונקציה גדולה כתובה בלשון עיתון: רישא קצרה שמסבירה למה הקוד קיים, לא רק מה הוא עושה. נקודות חשובות:

- **`supabase/functions/_shared/auth.ts`** — איך JWT verification + role gate עובדים. אם אי פעם תהיה תקלת 403 פתאומית — להתחיל כאן.
- **`supabase/functions/_shared/state-machine.ts`** + **`supabase/migrations/008_runtime_rpcs.sql`** — מה מותר ומה אסור במעברי lead_status. שינוי שם דורש זהירות.
- **`supabase/functions/_shared/ai-validation.ts`** — כל ה־guardrails על ה־AI. שם נחסמות תגובות עם הבטחות אסורות.
- **`supabase/functions/_shared/playbooks.ts`** — לוגיקת בחירת ה־flow לפי הקשר. הוסף playbook חדש כאן.
- **`apps/web/src/lib/api.ts`** — קליינט API טייפ-בטוח. כל endpoint חדש צריך typed function כאן.

תאריך: 2026-04-28.
