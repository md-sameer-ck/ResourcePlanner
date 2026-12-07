# Resource Planner

A static, single-page web app for planning and tracking monthly billable hours across a project team. Built for service-based teams that need to check "are we hitting our billing target this month" without a spreadsheet.

No build step, no backend, no signup. Open `index.html` or deploy the folder as-is.

## Features

- **Resources** — add/rename/remove team members, filter by name, and sort by hours, utilization or leave. Each person's card has an initials avatar (click it to change their colour), badges for anything unusual (unbillable, joining, rolling off, on leave today), their month in numbers (planned hours, days worked, leave and the hours it cost, utilization against the goal, target and variance, value when rates are set) and a day-by-day strip you can click to edit a day. **Amend** and **Leave** open the range editor for that person. Set an **assigned start/end date** (blank = open-ended; outside it the person is excluded from totals). Setting a start date resets every saved month from that date on to the **Full day** default. The month and week billing selects (Full / Partial / month default) include an **Unbillable** option, and each week shows the hours it adds up to. **Copy setup from last month** carries last month's targets and per-person billing defaults forward.
- **Calendar** — Monday–Sunday grid for the month, for the whole team or one person (the **Show** select). Team view: each day shows planned hours against capacity (each available person's own billing day, so two full and two partial people give 8 + 8 + 4 + 4 = 24h), who's in, and who's on leave; its bar turns amber when the day is below target pace (the tick). One person's view tints each day full, partial, leave, holiday or unbillable. A **Week** column totals each week and, for the team, how far it is from pace. Out-of-month days are greyed and inert; weekends stay clickable for overtime. Arrow keys move between days, Home/End jump to the start or end of the week, Enter opens the day.
- **Day editor** (click any weekday or weekend) —
  - Mark the day a **public holiday** (zeroes everyone).
  - Per resource: a **leave toggle** (separate from the billing dropdown) that greys out that resource's name/slider for the day; a billing dropdown (Full/Partial/Inherit on weekdays, Weekend/Full/Partial on weekends); and a **fine-tune slider** to nudge that resource's hours in 0.25h (full-billed) or 0.125h (partial-billed) steps. New leave tags default to red, with a colour picker to override.
  - A master **"All resources"** slider at the top scales every resource's fine-tune slider together for that one day.
  - A live **team total** for the day shows what it will add up to, and the change from now, before you save.
- **Leaves & Holidays** — leave this month (days and billing hours lost), peak absence (most people out on one working day) and the cost of public holidays; **Who's out** today and in the next 14 days, with when each person is back; and a **leave calendar** (person × day) for this week and next, or the whole month. Book leave for a date range (weekends skipped) with an optional type (blank saves as "Leave"), colour and quick ranges (today, next working day, rest of this week, next week); a live preview shows the working days and billing it costs before you add it. A range may **span a month boundary**: each day is filed under its own month. Leave is listed as ranges (Fri + Mon is one entry) and removing one removes the whole range. Holidays show what they cost the team, and the form previews it.
- **Calculations (team dashboard)** — everything a manager needs for the month on one page:
  - **KPI cards** — planned vs. target (base + additional hours, with the gap and an **Edit target** link to Settings), team utilization against a goal, pace to date (with the hours per day the rest of the month needs), team size with working days, holidays, unbillable people and weekend overtime, and billable value when rates are set. Leave figures live on the Leaves & Holidays tab and in the capacity bar, per-person figures on the Resources cards.
  - **Where the capacity went** — one bar splitting every assigned weekday's allocated hours (each person's Full or Partial day) into billable, leave, public holidays, unbillable, and hours fine-tuned down, plus weekend overtime on top.
  - **Charts** — daily hours stacked by person with the hours lost to leave hatched on top and the average target pace as a line; and a pace chart of cumulative planned hours against the target line, with today marked.
  - **People table** — per person: days worked of days available (full / partial split), leave days with hours lost and leave types, unbillable days, weekend overtime, billable hours (and net fine-tunes), average hours per day worked, utilization bar with the goal tick, an editable **monthly target** with variance, share of the team's hours and, with rates, billable value. Sortable by any column. A **Period** picker narrows it (and the day views) to month to date, rest of month or any single week; targets are then pro-rated by available days.
  - **Person targets** — type them in, **Split target by capacity** (the month target shared by each person's allocated hours after leave and unbillable days, so a partial person gets half the share), or **Lock targets to plan** so later changes show up as variance.
  - **Day by day** — **By person**: a person × day grid of hours, with leave, holidays, weekends, unbillable and fine-tuned days marked, and per-day rows for team hours, people working, people on leave and leave hours lost. **By day**: a ledger of each day's type, who's working, who's on leave, planned hours, leave hours lost, cumulative hours, target pace and how far ahead or behind pace it is. Click any day or cell to open the day editor.
  - **Weekly summary** — person × week hours with leave-day badges, team totals, the target pace per week and the difference.
- **Amend a person** — from the People table or a name in the grid: pick a date range (or a quick range: whole month, from today, a week) and set billing (Full / Partial / back to default), scale effort by a %, mark leave, remove leave, or reset day overrides and fine-tunes. A live preview shows days changed, that person's and the team's new totals, and the result vs. target before you apply.
- **"Adjust effort to hit target"** — pick a start date and drag an effort % slider (0.25h steps on a full day; 3.125% at 8h) to preview and apply a uniform hours adjustment across every resource for every remaining working day in the month, e.g. to close a gap discovered mid-month.
- **Per-person day** — a **Full day** field on each Resources card for someone on a shorter contract (e.g. 6h); their partial day, allocation, utilization and every total follow from it. Blank uses the Settings default.
- **Status on each card** — On target / −Xh vs target when a person target is set, otherwise On track / Under goal against the utilization goal, plus a flag for leave later this week.
- **Close month** (Calculations) — marks a billed month final: views, CSV and PDF still work, every edit is off, and a banner says so until someone reopens it. Undo reverses a close.
- **Help** tab — a first-time guide: five setup steps, what each tab is for, where to change what, and what every number means, with links that jump to the tab or open Settings.
- **Settings** (Calculations tab) — this month's target; **public holidays** for a whole year as one editable list sorted by date (`Republic Day - 26/01/2027`, day-first dates, `2027-01-26` or `26 Jan 2027` also work): add, change or delete lines or paste a list, and saving updates each month; default target and rounding step for new months; full-day hours and the partial day as a % of it; the effort slider's min and max %; the utilization goal; and optional billing rates (currency symbol, a default hourly rate, and per-person rates). Settings are saved with the plan, so everyone sees the same ones.
- **Undo** — every change (day edits, amendments, bulk adjust, leave and holiday changes, target and settings changes, clear month, remove resource) can be undone from the toolbar, the toast that follows it, or Ctrl/⌘ + Z. Undo history lasts until the page is reloaded.
- **Clear month** — wipe every override, fine-tune, leave and holiday for the month you're viewing. The month's targets, your resources and all other months are kept.
- **Dark / light theme toggle**, persisted, defaulting to your system preference.
- **Export CSV** — the month as a spreadsheet for finance: a summary (planned vs. target, allocated hours, utilization, leave, holidays, overtime, value), one row per person (billing, own day, days, allocated and billable hours, utilization, leave, target and variance, share, value), one row per day with a column per person (L/H/U markers, target pace, notes for leave and fine-tunes), a week × person table against pace, and the leave and holiday lists. A CSV has no page layout; to print it, use Excel's *Fit Sheet on One Page*.
- **Export PDF** — opens a one-page A4 landscape billing report for the month (it scales itself to always fit exactly one page) and brings up the print dialog (choose "Save as PDF"). It shows the summary cards, a person × day grid (full, partial, fine-tuned, leave, holiday, weekend, unbillable) with totals and utilization, a people table (billing, days, allocated and billable hours, leave, overtime, fine-tunes, target, variance, value), leave by person, weeks against target pace, and the month's holidays.
- **Keyboard & screen readers** — the tab rail responds to arrow keys, calendar days take arrow keys and open with Enter/Space, dialogs are labelled, trap focus and close on Escape, and focus returns to the control you were on after a save re-renders the page.

## Hosting

The app is served by Netlify at **https://ckresourceplanner.netlify.app**, from this GitHub repo: every push to `main` deploys. `netlify.toml` publishes the repo root as-is (no build step) and serves `netlify/functions/` alongside it.

Cloud sync is one function, `netlify/functions/state.mjs`, at `/api/state` on the same site. It holds the Turso credentials, so the browser never sees them, and it refuses browser requests from any other site. `netlify/functions/lib/store.mjs` maps the app's JSON to the tables in `netlify/schema.sql` and back. Its one dependency, `@libsql/client`, is installed from `package.json` during the deploy. Columns added since the first release (`resources.day_hours`, `months.locked`) are added by the function itself on its first request, with `ALTER TABLE ... ADD COLUMN`, so an existing database needs no manual step.

The function reads its settings from environment variables, set under Netlify → Site configuration → Environment variables:

| Variable | Value |
| --- | --- |
| `TURSO_DATABASE_URL` | `libsql://resource-planner-md-sameer-ck.aws-eu-west-1.turso.io` |
| `TURSO_AUTH_TOKEN` | from `turso db tokens create resource-planner` |
| `PASSCODE` | the team passcode for editing. Anyone with the link can read the plan; the server saves only when the request carries this passcode. Without it set, anyone who opens the site can view and change the plan. |

After changing a variable, redeploy (Deploys → Trigger deploy) so the function picks it up.

`netlify dev` runs the site and the function locally, but against the real database.

## Data & storage

The plan is kept in a Turso database, so everyone who opens https://ckresourceplanner.netlify.app sees the same plan.

**View only by default.** The app opens read-only for everyone. Changes can still be tried on screen, but nothing is saved, and a refresh brings back the shared plan. The **Edit** button (key icon, top right) asks for the team passcode; the server checks it, and only then does the app save. The passcode is kept for the browser tab; tick **Remember on this device** to open in edit mode next time. Press **Editing** to go back to view only. On the server, `GET /api/state` is open and reports `canEdit`; `PUT` needs the passcode, and a wrong passcode gets 401.

In edit mode each browser also keeps a copy in `localStorage` (key `capacityLedgerState_v1`), so the app opens instantly and keeps working offline. Months you've only looked at aren't saved. The page also loads its fonts from Google Fonts.

- Every change is saved in the browser at once and sent to the cloud about a second later. Sync runs quietly; the app only speaks up when it can't reach the cloud or the passcode has changed.
- Offline, changes stay in the browser and are sent when the connection is back.
- The app picks up other people's changes when it opens and whenever you come back to its tab.
- If someone else saved after this browser last synced, and this browser has changes too, the app asks which copy to keep. Nothing is merged or overwritten silently. Loading the cloud copy can be undone.
- Sync state is stored in this browser under `capacityLedgerCloud`, and a remembered passcode under `capacityLedgerPasscode`.

Theme preference is stored separately under `capacityLedgerTheme`.

## How the hours are calculated

For each resource, on each day, in priority order:

1. **Outside assigned start/end date** (if set) → 0h, shown as disabled/greyed.
2. **Public holiday** → 0h for everyone.
3. **Unbillable** (month- or week-level, set on the Resources tab) → 0h, shown as disabled/greyed.
4. **Leave** (toggled per day, or bulk-added on the Leaves tab) → 0h.
5. **Weekend** → 0h by default, unless a day-level Full/Partial override is set (for logging overtime).
6. **Weekday** → resolved as **day override → week override → month default → Full**, i.e. the most specific setting wins.

The resolved base (a full day is 8h and a partial day 4h by default; both are set in Settings) is then adjusted by that day's fine-tune slider value (if any), clamped to a minimum of 0.

### Dashboard terms

- **Available days** — weekdays the person is assigned that aren't public holidays. Leave and unbillable days still count as available, so they lower utilization.
- **Allocated hours** — each available day at the person's billing type: a full day (8h) or a partial day (4h). A partial-billed person is shared with another project, so their partial day is their whole allocation here.
- **Utilization** — billable hours ÷ allocated hours, so the goal means the same for everyone: at 90%, 90h of a 100h full-time month or 45h of a 50h partial month. Weekend overtime counts toward billable hours, so it can pass 100%.
- **Leave hours lost** — for each weekday of leave, the hours that day would have billed (full or partial). Weekend leave costs nothing.
- **Target pace** — the month target spread evenly over the working days (weekdays that aren't public holidays); weekends and holidays don't advance it.

## Browser support

Any evergreen browser (Chrome, Edge, Firefox, Safari). Uses native `<input type="range">`, `<input type="date">`/`<input type="month">`, and inline SVG for charts — no external chart or UI library.

## Known limitations

- Cloud sync keeps one copy for the whole team. When two people change the plan at the same time, one of them chooses whose copy to keep; the two are not merged.
- The month/week/day override hierarchy and the "Adjust effort to hit target" tool both operate on the currently viewed month only.
- "Adjust effort to hit target" and the Amend dialog never touch weekends or public holidays — weekend overtime stays exactly as you logged it, and is carried through the projection unchanged.
- Changing full-day hours or the partial-day % in Settings re-prices every month at once, since days are stored as Full or Partial rather than as hours. Fine-tunes are stored in hours and don't scale.
- Undo history is kept in memory only; reloading the page clears it.
- "Copy setup from previous month" copies targets (team and per person) and month/week billing defaults only. Leaves, holidays and per-day fine-tunes are tied to specific dates, so they aren't copied.
- Week numbers are positions in the current month's grid (week 1 = the week containing the 1st), not ISO week numbers.
