# Resource Planner

A static, single-page web app for planning and tracking monthly billable hours across a project team. Built for service-based teams that need to check "are we hitting our billing target this month" without a spreadsheet.

No build step, no backend, no signup. Open `index.html` or deploy the folder as-is.

## Features

- **Resources** — add/rename/remove team members, filter by name, and sort by hours, utilization or leave. A summary row shows people on the project this month (and who's joining, rolling off or not assigned), planned hours vs. target, team utilization and leave. Each person's card has an initials avatar (click it to change their colour), badges for anything unusual (unbillable, joining, rolling off, on leave today), their month in numbers (planned hours, days worked, leave and the hours it cost, utilization against the goal, target and variance, value when rates are set) and a day-by-day strip you can click to edit a day. **Amend** and **Leave** open the range editor for that person. Set an **assigned start/end date** (blank = open-ended; outside it the person is excluded from totals). Setting a start date resets every saved month from that date on to the **Full day** default. The month and week billing selects (Full / Partial / month default) include an **Unbillable** option, and each week shows the hours it adds up to. **Copy setup from last month** carries last month's targets and per-person billing defaults forward.
- **Calendar** — Monday–Sunday grid for the month, for the whole team or one person (the **Show** select). Team view: each day shows planned hours against capacity (people available × full-day hours), who's in, and who's on leave; its bar turns amber when the day is below target pace (the tick). One person's view tints each day full, partial, leave, holiday or unbillable. A **Week** column totals each week and, for the team, how far it is from pace. A summary row shows planned vs. target, working days and leave. Out-of-month days are greyed and inert; weekends stay clickable for overtime. Arrow keys move between days, Home/End jump to the start or end of the week, Enter opens the day.
- **Day editor** (click any weekday or weekend) —
  - Mark the day a **public holiday** (zeroes everyone).
  - Per resource: a **leave toggle** (separate from the billing dropdown) that greys out that resource's name/slider for the day; a billing dropdown (Full/Partial/Inherit on weekdays, Weekend/Full/Partial on weekends); and a **fine-tune slider** to nudge that resource's hours in 0.25h (full-billed) or 0.125h (partial-billed) steps. New leave tags default to red, with a colour picker to override.
  - A master **"All resources"** slider at the top scales every resource's fine-tune slider together for that one day.
  - A live **team total** for the day shows what it will add up to, and the change from now, before you save.
- **Leaves & Holidays** — leave this month (days and billing hours lost), peak absence (most people out on one working day) and the cost of public holidays; **Who's out** today and in the next 14 days, with when each person is back; and a **leave calendar** (person × day). Book leave for a date range (weekends skipped) with a type, colour and quick ranges (today, next working day, rest of this week, next week); a live preview shows the working days and billing it costs before you add it. A range may **span a month boundary**: each day is filed under its own month. Leave is listed as ranges (Fri + Mon is one entry) and removing one removes the whole range. Holidays show what they cost the team, and the form previews it.
- **Calculations (team dashboard)** — everything a manager needs for the month on one page:
  - **Target** — base + additional hours, rounded to the step chosen in Settings (10h by default).
  - **KPI cards** — planned hours vs. target with an attainment bar, gap to target, team utilization against a goal, leave days and the billing hours they cost, average team hours per working day, planned-to-date vs. pace (with the hours per day the rest of the month needs), working days / holidays / weekend overtime, and team size, or billable value when rates are set.
  - **Where the capacity went** — one bar splitting every assigned weekday's full-day hours into billable, leave, public holidays, unbillable, and partial days & fine-tunes, plus weekend overtime on top.
  - **Charts** — daily hours stacked by person with the hours lost to leave hatched on top and the average target pace as a line; and a pace chart of cumulative planned hours against the target line, with today marked.
  - **People table** — per person: days worked of days available (full / partial split), leave days with hours lost and leave types, unbillable days, weekend overtime, billable hours (and net fine-tunes), average hours per day worked, utilization bar with the goal tick, an editable **monthly target** with variance, share of the team's hours and, with rates, billable value. Sortable by any column. A **Period** picker narrows it (and the day views) to month to date, rest of month or any single week; targets are then pro-rated by available days.
  - **Person targets** — type them in, **Split target by capacity** (the month target shared by each person's billable days, after leave and unbillable days), or **Lock targets to plan** so later changes show up as variance.
  - **Day by day** — **By person**: a person × day grid of hours, with leave, holidays, weekends, unbillable and fine-tuned days marked, and per-day rows for team hours, people working, people on leave and leave hours lost. **By day**: a ledger of each day's type, who's working, who's on leave, planned hours, leave hours lost, cumulative hours, target pace and how far ahead or behind pace it is. Click any day or cell to open the day editor.
  - **Weekly summary** — person × week hours with leave-day badges, team totals, the target pace per week and the difference.
- **Amend a person** — from the People table or a name in the grid: pick a date range (or a quick range: whole month, from today, a week) and set billing (Full / Partial / back to default), scale effort by a %, mark leave, remove leave, or reset day overrides and fine-tunes. A live preview shows days changed, that person's and the team's new totals, and the result vs. target before you apply.
- **"Adjust effort to hit target"** — pick a start date and drag an effort % slider (0.25h steps on a full day; 3.125% at 8h) to preview and apply a uniform hours adjustment across every resource for every remaining working day in the month, e.g. to close a gap discovered mid-month.
- **Settings** (gear icon) — this month's target; default target and rounding step for new months; full-day hours and the partial day as a % of it; the effort slider's min and max %; the utilization goal; and optional billing rates (currency symbol, a default hourly rate, and per-person rates). Settings are saved with your data and travel with exports.
- **Undo** — every change (day edits, amendments, bulk adjust, leave and holiday changes, target and settings changes, clear month, remove resource) can be undone from the toolbar, the toast that follows it, or Ctrl/⌘ + Z. Undo history lasts until the page is reloaded.
- **Clear month** — wipe every override, fine-tune, leave and holiday for the month you're viewing. The month's targets, your resources and all other months are kept.
- **Dark / light theme toggle**, persisted, defaulting to your system preference.
- **Export / Import** — download all data as JSON, or load a previously exported file back in (imported files are validated, and anything malformed is discarded rather than breaking the app).
- **Export CSV** — the month as a spreadsheet: one row per day with a column per resource, people working, people on leave, leave hours lost and a notes column naming each holiday/leave/unbillable day; then a per-person section (days, leave, utilization, target, variance and, with rates, value), a weekly breakdown and a summary. Cells that start with `=`, `+`, `-` or `@` (and aren't numbers) are prefixed with `'` so spreadsheets don't run them as formulas.
- **Export PDF** — opens a one-page landscape billing report for the month in a new tab and brings up the print dialog (choose "Save as PDF"). It has a resource × day grid (hours per day, colour-coded full/partial, with leave, holiday, weekend and unbillable days marked), a per-resource summary (days, leave days and hours lost, weekend overtime, utilization, billable hours, target and variance, and value when rates are set), and the month's holidays and leaves. It's stamped with when it was generated, so it works as a snapshot to send or keep as proof.
- **Keyboard & screen readers** — the tab rail responds to arrow keys, calendar days take arrow keys and open with Enter/Space, dialogs are labelled, trap focus and close on Escape, and focus returns to the control you were on after a save re-renders the page.

## Hosting

The app is served by Netlify at **https://ckresourceplanner.netlify.app**, from this GitHub repo: every push to `main` deploys. `netlify.toml` publishes the repo root as-is (no build step) and serves `netlify/functions/` alongside it.

Cloud sync is one function, `netlify/functions/state.mjs`, at `/api/state` on the same site. It holds the Turso credentials, so the browser never sees them, and it refuses browser requests from any other site. `netlify/functions/lib/store.mjs` maps the app's JSON to the tables in `netlify/schema.sql` and back. Its one dependency, `@libsql/client`, is installed from `package.json` during the deploy.

The function reads three environment variables, set under Netlify → Site configuration → Environment variables:

| Variable | Value |
| --- | --- |
| `TURSO_DATABASE_URL` | `libsql://resource-planner-md-sameer-ck.aws-eu-west-1.turso.io` |
| `TURSO_AUTH_TOKEN` | from `turso db tokens create resource-planner` |
| `APP_KEY` | the access key people type into the app's Cloud sync dialog |

To change the access key, set a new `APP_KEY` and redeploy. Every connected browser then asks for the new key. `netlify dev` runs the site and the function locally, but against the real database.

The GitHub Pages workflow (`.github/workflows/static.yml`) still publishes a copy, but cloud sync only works on the Netlify site.

## Data & storage

All data is stored in the browser's `localStorage` (key `capacityLedgerState_v1`), scoped per month. Months you've only looked at aren't saved. The page also loads its fonts from Google Fonts.

**Without cloud sync** nothing is sent to a server, so:

- Data is per-browser, per-device. Opening the app on another machine or browser starts empty.
- Clearing site data/cookies for the deployed domain will erase your data.
- Use **Export data** regularly to back up, and **Import data** to move data between devices or browsers.

**With cloud sync** (the cloud button in the top bar, then the access key) the plan is also kept in a Turso database, so every browser with the key works on the same plan:

- Every change is saved in the browser at once and sent to the cloud about a second later. The dot on the cloud button shows the state: green when saved, amber while saving, offline or waiting for a choice, red when the key is rejected.
- Offline, changes stay in the browser and are sent when the connection is back.
- The app picks up other people's changes when it opens and whenever you come back to its tab.
- If someone else saved after this browser last synced, and this browser has changes too, the app asks which copy to keep. Nothing is merged or overwritten silently. Loading the cloud copy can be undone.
- Importing a file replaces the cloud copy too.
- The access key is stored in this browser (`capacityLedgerCloud`) until you choose **Disconnect this browser**. Disconnecting keeps your data in the browser.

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
- **Utilization** — billable hours ÷ (available days × full-day hours). Weekend overtime counts toward billable hours, so it can pass 100%.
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
