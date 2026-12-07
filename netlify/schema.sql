-- Turso schema for Resource Planner. netlify/functions/state.mjs reads and
-- writes these tables; netlify/functions/lib/store.mjs maps them to the app's JSON state.

PRAGMA foreign_keys = ON;

CREATE TABLE settings (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  full_day_hours          REAL    NOT NULL,
  partial_day_percent     REAL    NOT NULL,
  default_base_target     REAL    NOT NULL,
  default_additional_target REAL  NOT NULL,
  target_rounding_step    INTEGER NOT NULL,
  utilization_goal        REAL    NOT NULL,
  effort_min              REAL    NOT NULL,
  effort_max              REAL    NOT NULL,
  currency                TEXT    NOT NULL DEFAULT '',
  default_rate            REAL
);

CREATE TABLE resources (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  color       TEXT,
  start_date  TEXT,              -- YYYY-MM-DD, NULL = open-ended
  end_date    TEXT,
  sort_order  INTEGER NOT NULL,
  day_hours   REAL               -- this person's full day (e.g. 6); NULL = the settings default
);

CREATE TABLE resource_rates (
  resource_id TEXT PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  rate        REAL NOT NULL
);

CREATE TABLE months (
  month_key          TEXT PRIMARY KEY,   -- YYYY-MM
  base_hours         REAL NOT NULL,
  additional_hours   REAL NOT NULL,
  last_bulk_from     TEXT,
  last_bulk_percent  REAL,
  locked             INTEGER NOT NULL DEFAULT 0  -- 1 = month closed, read-only in the app
);

-- Per person per month: default billing and whole-month unbillable flag.
CREATE TABLE month_billing (
  month_key        TEXT NOT NULL REFERENCES months(month_key) ON DELETE CASCADE,
  resource_id      TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  billing          TEXT NOT NULL CHECK (billing IN ('full', 'partial')),
  unbillable_month INTEGER NOT NULL DEFAULT 0 CHECK (unbillable_month IN (0, 1)),
  PRIMARY KEY (month_key, resource_id)
);

-- Week N of a month: full / partial, or unbillable.
CREATE TABLE week_billing (
  month_key   TEXT NOT NULL REFERENCES months(month_key) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  week_num    INTEGER NOT NULL CHECK (week_num BETWEEN 1 AND 6),
  billing     TEXT NOT NULL CHECK (billing IN ('full', 'partial', 'unbillable')),
  PRIMARY KEY (month_key, resource_id, week_num)
);

-- Day-level billing override and fine-tune (hours added or removed).
CREATE TABLE day_plan (
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  date        TEXT NOT NULL,
  billing     TEXT CHECK (billing IN ('full', 'partial')),
  adjustment  REAL,
  PRIMARY KEY (resource_id, date),
  CHECK (billing IS NOT NULL OR adjustment IS NOT NULL)
);

CREATE TABLE resource_targets (
  month_key   TEXT NOT NULL REFERENCES months(month_key) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  hours       REAL NOT NULL,
  PRIMARY KEY (month_key, resource_id)
);

CREATE TABLE leaves (
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  date        TEXT NOT NULL,
  label       TEXT NOT NULL,
  color       TEXT,
  PRIMARY KEY (resource_id, date)
);

CREATE TABLE holidays (
  date  TEXT PRIMARY KEY,
  label TEXT NOT NULL
);

CREATE INDEX leaves_by_date ON leaves(date);
CREATE INDEX day_plan_by_date ON day_plan(date);

-- One row, bumped on every save, so a browser holding an older copy can't overwrite newer changes.
CREATE TABLE sync (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  revision    INTEGER NOT NULL,
  updated_at  TEXT    NOT NULL
);
INSERT INTO sync (id, revision, updated_at) VALUES (1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
