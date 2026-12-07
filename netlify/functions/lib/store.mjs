// Maps the planner's JSON state to the Turso tables (see ../../schema.sql) and back.
// The browser only ever sees the JSON shape; the database stays queryable.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Parents first: inserts run in this order, deletes in reverse.
export const TABLES = {
  settings: ['id', 'full_day_hours', 'partial_day_percent', 'default_base_target', 'default_additional_target',
    'target_rounding_step', 'utilization_goal', 'effort_min', 'effort_max', 'currency', 'default_rate'],
  resources: ['id', 'name', 'color', 'start_date', 'end_date', 'sort_order', 'day_hours'],
  resource_rates: ['resource_id', 'rate'],
  months: ['month_key', 'base_hours', 'additional_hours', 'last_bulk_from', 'last_bulk_percent', 'locked'],
  month_billing: ['month_key', 'resource_id', 'billing', 'unbillable_month'],
  week_billing: ['month_key', 'resource_id', 'week_num', 'billing'],
  day_plan: ['resource_id', 'date', 'billing', 'adjustment'],
  resource_targets: ['month_key', 'resource_id', 'hours'],
  leaves: ['resource_id', 'date', 'label', 'color'],
  holidays: ['date', 'label']
};

// Same defaults as DEFAULT_SETTINGS in app.js.
const DEFAULTS = {
  fullDayHours: 8, partialDayPercent: 50, defaultBaseTarget: 480, defaultAdditionalTarget: 0,
  targetRoundingStep: 10, utilizationGoal: 90, effortMin: 50, effortMax: 150
};

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = (v, fallback = null) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const text = (v, fallback = null) => (typeof v === 'string' ? v : fallback);
const date = v => (typeof v === 'string' && DATE_RE.test(v) ? v : null);

/** Rows for every table. Anything malformed, or pointing at a removed person, is dropped. */
export function stateToRows(state) {
  const s = obj(state);
  const settings = obj(s.settings);
  const resources = (Array.isArray(s.resourceList) ? s.resourceList : [])
    .filter(r => r && ID_RE.test(r.id) && typeof r.name === 'string');
  const ids = new Set(resources.map(r => r.id));
  const known = id => ids.has(id);

  const rows = Object.fromEntries(Object.keys(TABLES).map(t => [t, []]));
  rows.settings.push([1,
    ...['fullDayHours', 'partialDayPercent', 'defaultBaseTarget', 'defaultAdditionalTarget',
      'targetRoundingStep', 'utilizationGoal', 'effortMin', 'effortMax'].map(k => num(settings[k], DEFAULTS[k])),
    text(settings.currency, ''), num(settings.defaultRate)]);
  resources.forEach((r, i) => {
    const hours = num(r.dayHours);
    rows.resources.push([r.id, r.name, text(r.color), date(r.startDate), date(r.endDate), i, hours > 0 && hours <= 24 ? hours : null]);
  });
  Object.entries(obj(settings.rates)).forEach(([id, rate]) => {
    if (known(id) && num(rate) != null) rows.resource_rates.push([id, rate]);
  });

  const dayPlan = new Map();
  const leaves = new Map();
  const holidays = new Map();
  Object.entries(obj(s.monthDataByKey)).forEach(([key, raw]) => {
    if (!MONTH_RE.test(key)) return;
    const md = obj(raw);
    const target = obj(md.target);
    const bulk = obj(md.lastBulkAdjust);
    rows.months.push([key, num(target.baseHours, 0), num(target.additionalHours, 0), date(bulk.fromDate), num(bulk.percent), md.locked ? 1 : 0]);

    Object.entries(obj(md.resourceOverrides)).forEach(([id, rawOverride]) => {
      if (!known(id)) return;
      const o = obj(rawOverride);
      rows.month_billing.push([key, id, o.month === 'partial' ? 'partial' : 'full', o.unbillableMonth ? 1 : 0]);
      const weeks = new Map();
      Object.entries(obj(o.weekOverrides)).forEach(([w, b]) => { if (b === 'full' || b === 'partial') weeks.set(Number(w), b); });
      Object.entries(obj(o.unbillableWeeks)).forEach(([w, on]) => { if (on) weeks.set(Number(w), 'unbillable'); });
      weeks.forEach((b, w) => { if (Number.isInteger(w) && w >= 1 && w <= 6) rows.week_billing.push([key, id, w, b]); });
      const plan = (d) => {
        const k = `${id}|${d}`;
        if (!dayPlan.has(k)) dayPlan.set(k, [id, d, null, null]);
        return dayPlan.get(k);
      };
      Object.entries(obj(o.dayOverrides)).forEach(([d, b]) => { if (date(d) && (b === 'full' || b === 'partial')) plan(d)[2] = b; });
      Object.entries(obj(o.dayAdjustments)).forEach(([d, h]) => { if (date(d) && num(h) != null && h !== 0) plan(d)[3] = h; });
    });

    Object.entries(obj(md.resourceTargets)).forEach(([id, h]) => {
      if (known(id) && num(h) != null) rows.resource_targets.push([key, id, h]);
    });
    Object.entries(obj(md.leaves)).forEach(([d, people]) => {
      if (!date(d)) return;
      Object.entries(obj(people)).forEach(([id, e]) => {
        if (known(id)) leaves.set(`${id}|${d}`, [id, d, text(obj(e).label) || 'Leave', text(obj(e).color)]);
      });
    });
    Object.entries(obj(md.holidays)).forEach(([d, h]) => {
      if (date(d)) holidays.set(d, [d, text(obj(h).label) || 'Holiday']);
    });
  });
  rows.day_plan = [...dayPlan.values()];
  rows.leaves = [...leaves.values()];
  rows.holidays = [...holidays.values()];
  return rows;
}

/** The app's JSON state from table rows (objects keyed by column name). */
export function rowsToState(t) {
  const s = t.settings[0];
  const state = {
    resourceList: t.resources.map(r => ({ id: r.id, name: r.name, color: r.color, startDate: r.start_date, endDate: r.end_date, dayHours: r.day_hours })),
    monthDataByKey: {},
    settings: {
      fullDayHours: s ? s.full_day_hours : DEFAULTS.fullDayHours,
      partialDayPercent: s ? s.partial_day_percent : DEFAULTS.partialDayPercent,
      defaultBaseTarget: s ? s.default_base_target : DEFAULTS.defaultBaseTarget,
      defaultAdditionalTarget: s ? s.default_additional_target : DEFAULTS.defaultAdditionalTarget,
      targetRoundingStep: s ? s.target_rounding_step : DEFAULTS.targetRoundingStep,
      utilizationGoal: s ? s.utilization_goal : DEFAULTS.utilizationGoal,
      effortMin: s ? s.effort_min : DEFAULTS.effortMin,
      effortMax: s ? s.effort_max : DEFAULTS.effortMax,
      currency: s ? s.currency : '',
      defaultRate: s ? s.default_rate : null,
      rates: Object.fromEntries(t.resource_rates.map(r => [r.resource_id, r.rate]))
    }
  };
  const month = key => {
    if (!state.monthDataByKey[key]) {
      state.monthDataByKey[key] = {
        target: { baseHours: state.settings.defaultBaseTarget, additionalHours: state.settings.defaultAdditionalTarget },
        resourceOverrides: {}, resourceTargets: {}, leaves: {}, holidays: {}
      };
    }
    return state.monthDataByKey[key];
  };
  const override = (key, id) => {
    const md = month(key);
    if (!md.resourceOverrides[id]) {
      md.resourceOverrides[id] = { month: 'full', weekOverrides: {}, dayOverrides: {}, dayAdjustments: {}, unbillableMonth: false, unbillableWeeks: {} };
    }
    return md.resourceOverrides[id];
  };

  t.months.forEach(m => {
    const md = month(m.month_key);
    md.target = { baseHours: m.base_hours, additionalHours: m.additional_hours };
    if (m.last_bulk_from) md.lastBulkAdjust = { fromDate: m.last_bulk_from, percent: m.last_bulk_percent };
    if (m.locked) md.locked = true;
  });
  t.month_billing.forEach(b => {
    const o = override(b.month_key, b.resource_id);
    o.month = b.billing;
    o.unbillableMonth = !!b.unbillable_month;
  });
  t.week_billing.forEach(w => {
    const o = override(w.month_key, w.resource_id);
    if (w.billing === 'unbillable') o.unbillableWeeks[String(w.week_num)] = true;
    else o.weekOverrides[String(w.week_num)] = w.billing;
  });
  t.day_plan.forEach(d => {
    const o = override(d.date.slice(0, 7), d.resource_id);
    if (d.billing) o.dayOverrides[d.date] = d.billing;
    if (d.adjustment != null) o.dayAdjustments[d.date] = d.adjustment;
  });
  t.resource_targets.forEach(r => { month(r.month_key).resourceTargets[r.resource_id] = r.hours; });
  t.leaves.forEach(l => {
    const leaves = month(l.date.slice(0, 7)).leaves;
    (leaves[l.date] ||= {})[l.resource_id] = { label: l.label, color: l.color };
  });
  t.holidays.forEach(h => { month(h.date.slice(0, 7)).holidays[h.date] = { label: h.label }; });
  return state;
}

const plain = rs => rs.rows.map(r => Object.fromEntries(rs.columns.map((c, i) => [c, typeof r[i] === 'bigint' ? Number(r[i]) : r[i]])));

/**
 * Columns added after the first release. ALTER TABLE ... ADD COLUMN only adds a nullable or
 * defaulted column, so it is safe to run against a live database; each runs once per table.
 */
const ADDED_COLUMNS = [
  ['resources', 'day_hours', 'day_hours REAL'],
  ['months', 'locked', 'locked INTEGER NOT NULL DEFAULT 0']
];
let schemaChecked = false;

/** Brings an older database up to date before the first read or write of this instance. */
export async function ensureSchema(client) {
  if (schemaChecked) return;
  for (const [table, column, definition] of ADDED_COLUMNS) {
    const info = plain(await client.execute(`PRAGMA table_info(${table})`));
    if (!info.some(c => c.name === column)) await client.execute(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
  schemaChecked = true;
}

/** { revision, updatedAt, state } — state is null while the database holds nothing yet. */
export async function readState(client) {
  const names = Object.keys(TABLES);
  const results = await client.batch([
    'SELECT revision, updated_at FROM sync WHERE id = 1',
    ...names.map(t => `SELECT ${TABLES[t].join(', ')} FROM ${t}${t === 'resources' ? ' ORDER BY sort_order' : ''}`)
  ], 'read');
  const sync = plain(results[0])[0] || { revision: 0, updated_at: null };
  const tables = Object.fromEntries(names.map((t, i) => [t, plain(results[i + 1])]));
  const empty = !tables.settings.length && !tables.resources.length && !tables.months.length;
  return { revision: sync.revision, updatedAt: sync.updated_at, state: empty ? null : rowsToState(tables) };
}

function insertStatements(table, cols, rows, chunk = 100) {
  const out = [];
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    out.push({
      sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES ${part.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')}`,
      args: part.flat()
    });
  }
  return out;
}

/**
 * Replaces everything with `state`, but only if nobody else saved since `baseRevision`
 * (optimistic locking). Returns { revision } or { conflict: true }.
 */
export async function writeState(client, state, baseRevision) {
  const rows = stateToRows(state);
  const tx = await client.transaction('write');
  try {
    const bump = await tx.execute({
      sql: 'UPDATE sync SET revision = revision + 1, updated_at = ? WHERE id = 1 AND revision = ?',
      args: [new Date().toISOString(), baseRevision]
    });
    if (bump.rowsAffected !== 1) {
      await tx.rollback();
      return { conflict: true };
    }
    await tx.batch([
      ...Object.keys(TABLES).reverse().map(t => `DELETE FROM ${t}`),
      ...Object.entries(TABLES).flatMap(([t, cols]) => insertStatements(t, cols, rows[t]))
    ]);
    const after = plain(await tx.execute('SELECT revision, updated_at FROM sync WHERE id = 1'))[0];
    await tx.commit();
    return { revision: after.revision, updatedAt: after.updated_at };
  } catch (err) {
    if (!tx.closed) await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
}
