# הגדרת התראות למפעיל — צעד אחר צעד

> המדריך המרוכז לבעלים: [`owner-step-by-step.md`](./owner-step-by-step.md), בעיה 3.

## איך זה עובד מ-28.11 (מיגרציה 145)

כל התראה למפעיל עוברת דרך `notifyOperator()` (`_shared/operator-alert.ts`) ונרשמת
בטבלה `operator_alerts`. **מי מהערוצים באמת שולח, ומאיזו רמת חומרה, קובעת שורה
במסד** — `crm_config.notifications` — ולא הסודות:

```json
{ "perInboundTelegram": true,
  "channels": { "whatsapp": false, "email": false, "telegram": true },
  "minSeverity": "error" }
```

- ערוץ עם `false` מדולג גם אם הסודות שלו קיימים (`skipped: 'disabled'`).
- התראה מתחת ל-`minSeverity` (הסדר: `info < warn < error < critical`) נרשמת ולא
  נשלחת לשום ערוץ (`skipped: 'below_min_severity'`, `suppressed_reason` על השורה).
  היוצא מן הכלל: `selftest` — כפתור "שלח הודעת בדיקה" — מתעלם מהסף אבל לא
  מערוצים כבויים, כך שהוא בודק בדיוק את הנתיב החי.
- התראה שעברה את המדיניות אבל לכל ערוץ מופעל חסרים הסודות (טלגרם לפני שלב 1)
  נרשמת עם `suppressed_reason = 'no_configured_channel'` — לא היה לאן לשלוח. במסך
  מצב המערכת היא מסומנת 📭.
- שורה עם `suppressed_reason` (מכל אחת משלוש הסיבות) נספרת ל-throttle ול-watermark
  של הדיגסט כמו שורה שנשלחה, אחרת `ai_watchdog` (רמת error, כל 5 דקות) היה כותב
  288 שורות ביום על ליד תקוע אחד. ערוץ שניסה ונכשל (בלי `skipped`) אינו מדוכא,
  וההתראה תנסה שוב בריצה הבאה.
- אם שורת המדיניות לא ניתנת לקריאה (שגיאת מסד), ברירת המחדל היא **טלגרם בלבד,
  תקלות בלבד** — כשל קריאה לא מחזיר את וואטסאפ ומייל.
- **שינוי המדיניות = מיגרציה חדשה** (`jsonb_set` על השורה), לא הדשבורד.

הסוד רק מאפשר: ערוץ מופעל שחסרים לו סודות מוצג ב-`/admin/status` כ"לא מוגדר",
וערוץ עם סודות שכבוי בהגדרות — "כבוי בהגדרות".

למה ככה: הסודות של וואטסאפ ומייל היו קיימים, ומייל בכלל לא ניתן לכיבוי דרך סודות
(הוא נופל חזרה לכתובת ה-forwardTo של ערוץ המייל). כשמיגרציה 143 החזירה את
ה-workers לחיים (25.11), הדיגסט השעתי, תיבת הבוקר, מצב ה-SLA וה-AI watchdog הגיעו
כולם לטלפון ולג'ימייל של הבעלים. הוא ביקש להפסיק ולהשאיר טלגרם לתקלות בלבד.

---

## שלב 1 — טלגרם (הערוץ היחיד שמופעל), כ-5 דקות

### א. בוט
1. בטלגרם: [@BotFather](https://t.me/BotFather) → `/newbot`.
2. שם לבוט (למשל `Karnaf CRM`) ושם משתמש שנגמר ב-`bot` (למשל `karnaf_crm_alerts_bot`).
3. BotFather מחזיר טוקן בצורה `1234567890:ABC…` — זה `TELEGRAM_BOT_TOKEN`.

### ב. chat id
1. פתח את הבוט (`t.me/<שם המשתמש>`) ולחץ **Start** או שלח "היי". לקבוצה: הוסף את
   הבוט לקבוצה ושלח שם הודעה.
2. בדפדפן: `https://api.telegram.org/bot<TOKEN>/getUpdates`.
3. בתשובה: `"chat":{"id":123456789` — המספר הוא `TELEGRAM_ALERT_CHAT_ID` (שלילי
   בקבוצה, למשל `-1001234…`). אם `"result":[]` — שלח לבוט עוד הודעה ורענן.
4. אופציונלי: קבוצה עם נושאים (forum) → `TELEGRAM_ALERT_THREAD_ID` = מזהה הנושא.

### ג. הסודות
<https://supabase.com/dashboard/project/svkzkpgccahwmyflobvn/settings/functions> →
**Edge Functions → Secrets → Add new secret**:

| שם הסוד | ערך |
|---|---|
| `TELEGRAM_BOT_TOKEN` | הטוקן מ-א.3 |
| `TELEGRAM_ALERT_CHAT_ID` | המספר מ-ב.3 |

> **חשוב:** אל תשלח את ערכי הסודות בצ'אט. הוסף אותם בדשבורד וכתוב "הוספתי".

הסודות נקראים בזמן ריצה — אין צורך בפריסה.

---

## שלב 2 — אימות

<https://karnaf-crm.vercel.app/admin/status> → **"שלח הודעת בדיקה"** (owner/admin),
או הפעולה `test_alert_channels` ב-`admin-actions`. התשובה:

```json
{
  "ok": true,
  "configured": { "whatsapp": true,  "email": true,  "telegram": true },
  "enabled":    { "whatsapp": false, "email": false, "telegram": true },
  "active": ["telegram"],
  "minSeverity": "error",
  "delivered": true,
  "suppressed": null,
  "channels": {
    "whatsapp": { "ok": false, "skipped": "disabled" },
    "email":    { "ok": false, "skipped": "disabled" },
    "telegram": { "ok": true }
  }
}
```

`delivered: true` = לפחות ערוץ אחד קיבל. לפני שהסודות של טלגרם קיימים התשובה היא
`telegram: { "ok": false, "skipped": "no_token" }`, `delivered: false` ו-
`"suppressed": "no_configured_channel"` — ההודעה נרשמה בלבד, והטוסט אומר
"טלגרם: אין טוקן". אם הסודות קיימים והשליחה נכשלה (למשל chat id שגוי), הטוסט מציג
את תשובת טלגרם עצמה. כל ניסיון נשמר ב-`operator_alerts` עם התוצאה לכל ערוץ ועם
`suppressed_reason` כשלא נשלח בכוונה; דוח ה-ops (`alert ledger`) מציג את זה.

---

## מה מגיע לטלגרם עם `minSeverity = error`

| סוג | חומרה | מגיע? |
|---|---|---|
| `intake_silence` — מטא לא שלחה עדכון 36 שעות | critical | ✅ |
| `ai_watchdog` — AI לא מגיב / handoff בלי מענה | error / critical | ✅ (כל 3 שעות כל עוד נמשך) |
| `sla_worker_degraded`, `automation_tick_degraded`, `nightly_jobs_failed` | error | ✅ |
| `hourly_digest` כשיש הודעות שנכשלו סופית (DLQ) | error | ✅ |
| `broadcast_email_optout_removal_failed` | error | ✅ |
| `hourly_digest` רגיל, `daily_inbox` (תיבת בוקר), `sla_tick` (מצב SLA) | info / warn | ⏸ נרשם בלבד |
| `inbound_human_owned`, `inbound_window_opened` (לקוח כתב) | warn | ⏸ נרשם בלבד |
| `templates_*`, `broadcast_paused/stalled/failed`, `email_reply_*` | warn | ⏸ נרשם בלבד |

כדי לקבל גם את שורות ה-warn: מיגרציה שמשנה `minSeverity` ל-`warn`.

---

## נספח — להדליק וואטסאפ או מייל מחדש

רק דרך מיגרציה שמשנה את `channels` בשורה. ואז:

- **מייל (Resend):** `RESEND_API_KEY` (Sending access, <https://resend.com/api-keys>);
  `ALERT_EMAIL_TO` / `ALERT_EMAIL_FROM` אופציונליים — ברירת המחדל היא כתובות ערוץ
  המייל (Settings → ערוץ מייל: שולח `info@karnafnadlan.com`, forwardTo).
- **וואטסאפ:** `ALERT_WHATSAPP_TO` (`972559966175`, בלי `+`), ותבנית **UTILITY**
  ב-`ALERT_WHATSAPP_TEMPLATE` (בעיה 11 במדריך לבעלים) — תבנית MARKETING נדחית על
  ידי מטא אחרי כמה ביום (131049). מחוץ לחלון 24 השעות ההתראה יוצאת כתבנית
  של שורה אחת; תשובה בוואטסאפ פותחת חלון של 24 שעות לטקסט מלא.
