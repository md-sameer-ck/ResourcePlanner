'use strict';

/* =========================================================
   STATE
   ========================================================= */

const STORAGE_KEY = 'capacityLedgerState_v1';
const ACTIVE_TAB_STORAGE_KEY = 'capacityLedgerActiveTab';
const RESOURCE_COLORS = ['#2B3A67', '#1F9D8A', '#D98E2B', '#D9556B', '#6D5DAB', '#3A8FB7', '#B7772E', '#4E8C5E'];
const LEAVE_COLORS = ['#E14F73', '#D98E2B', '#6D5DAB', '#3A8FB7', '#4E8C5E'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;
/** Resource ids end up in data-* attributes and selectors, so only accept a plain token. */
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Also rejects ids like "__proto__" or "constructor": as object keys they resolve to
    Object.prototype members, which crashed the engine and could pollute every object. */
function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value) && !(value in Object.prototype);
}
const TARGET_ROUNDING_STEPS = [1, 5, 10, 25, 50, 100];

/** Team-wide preferences, edited from the Settings dialog and saved (and exported) with the data. */
const DEFAULT_SETTINGS = Object.freeze({
  fullDayHours: 8,
  partialDayPercent: 50,
  defaultBaseTarget: 480,
  defaultAdditionalTarget: 0,
  targetRoundingStep: 10,
  utilizationGoal: 90,
  effortMin: 50,
  effortMax: 150,
  currency: '',
  defaultRate: null,
  rates: {}
});

const UNDO_LIMIT = 30;
const undoStack = [];

let state = loadState();
let currentYear;
let currentMonth; // 0-indexed
let activeTab = 'resources';

let today = startOfToday();

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** The clock can roll past midnight while the app sits open; keep `today` honest. */
function refreshToday() {
  const now = startOfToday();
  if (now.getTime() === today.getTime()) return false;
  today = now;
  return true;
}

function getDefaultState() {
  return { resourceList: [], monthDataByKey: {}, settings: normalizeSettings(null) };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalizeState(JSON.parse(raw));
  } catch (err) {
    console.error('Failed to load saved data, starting fresh.', err);
  }
  return getDefaultState();
}

let storageWarningShown = false;

/**
 * True for a month that was only ever looked at: rendering creates a default entry, and
 * saving those used to make "Copy setup from previous month" copy a phantom default target.
 */
function isPristineMonth(monthData) {
  const settings = getSettings();
  if (Number(monthData.target.baseHours) !== settings.defaultBaseTarget) return false;
  if (Number(monthData.target.additionalHours) !== settings.defaultAdditionalTarget) return false;
  if (monthData.lastBulkAdjust) return false;
  const hasKeys = obj => !!obj && Object.keys(obj).length > 0;
  if (hasKeys(monthData.leaves) || hasKeys(monthData.holidays) || hasKeys(monthData.resourceTargets)) return false;
  return Object.values(monthData.resourceOverrides).every(o =>
    o.month !== 'partial' && !o.unbillableMonth && !hasKeys(o.weekOverrides) && !hasKeys(o.dayOverrides)
    && !hasKeys(o.dayAdjustments) && !hasKeys(o.unbillableWeeks));
}

function serializeState(space) {
  const monthDataByKey = {};
  Object.keys(state.monthDataByKey).forEach(key => {
    if (!isPristineMonth(state.monthDataByKey[key])) monthDataByKey[key] = state.monthDataByKey[key];
  });
  return JSON.stringify({ ...state, monthDataByKey }, null, space);
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, serializeState());
  } catch (err) {
    // Quota exceeded, or storage blocked (private mode / disabled cookies).
    console.error('Failed to save data.', err);
    if (!storageWarningShown) {
      storageWarningShown = true;
      showToast('Could not save to this browser — export your data to keep it.');
    }
  }
}

/* ---- Shape validation -------------------------------------------------
   Anything read back from localStorage or an imported file is untrusted:
   a half-written or hand-edited file used to crash the whole app on load.
   Everything is coerced into the expected shape here instead. */

function isDateKey(value) { return typeof value === 'string' && DATE_KEY_RE.test(value); }

/** Colours end up in inline styles and SVG attributes, so only accept literal hex. */
function safeColor(value, fallback) {
  return typeof value === 'string' && HEX_COLOR_RE.test(value) ? value : fallback;
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return getDefaultState();
  const normalized = getDefaultState();

  if (Array.isArray(raw.resourceList)) {
    const seenIds = new Set();
    raw.resourceList.forEach(r => {
      if (!r || typeof r !== 'object' || !r.id) return;
      const id = String(r.id);
      if (!isSafeId(id) || seenIds.has(id)) return;
      seenIds.add(id);
      normalized.resourceList.push({
        id,
        name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : 'Unnamed resource',
        color: safeColor(r.color, null),
        startDate: isDateKey(r.startDate) ? r.startDate : null,
        endDate: isDateKey(r.endDate) ? r.endDate : null
      });
    });
  }

  if (raw.monthDataByKey && typeof raw.monthDataByKey === 'object') {
    Object.keys(raw.monthDataByKey).forEach(key => {
      if (!MONTH_KEY_RE.test(key)) return;
      const monthData = normalizeMonthData(raw.monthDataByKey[key]);
      if (monthData) normalized.monthDataByKey[key] = monthData;
    });
  }

  normalized.settings = normalizeSettings(raw.settings);
  return normalized;
}

function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (value, min, max, fallback) => {
    const n = Number(value);
    return value !== null && value !== '' && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const settings = {
    fullDayHours: Math.round(num(r.fullDayHours, 0.25, 24, DEFAULT_SETTINGS.fullDayHours) * 4) / 4,
    partialDayPercent: num(r.partialDayPercent, 5, 100, DEFAULT_SETTINGS.partialDayPercent),
    defaultBaseTarget: num(r.defaultBaseTarget, 0, 100000, DEFAULT_SETTINGS.defaultBaseTarget),
    defaultAdditionalTarget: num(r.defaultAdditionalTarget, 0, 100000, DEFAULT_SETTINGS.defaultAdditionalTarget),
    targetRoundingStep: TARGET_ROUNDING_STEPS.includes(Number(r.targetRoundingStep))
      ? Number(r.targetRoundingStep) : DEFAULT_SETTINGS.targetRoundingStep,
    utilizationGoal: num(r.utilizationGoal, 1, 100, DEFAULT_SETTINGS.utilizationGoal),
    effortMin: num(r.effortMin, 0, 100, DEFAULT_SETTINGS.effortMin),
    effortMax: num(r.effortMax, 100, 300, DEFAULT_SETTINGS.effortMax),
    currency: typeof r.currency === 'string' ? r.currency.trim().slice(0, 4) : '',
    defaultRate: num(r.defaultRate, 0, 1e6, null),
    rates: pickNonNegativeMap(r.rates)
  };
  return settings;
}

function pickNonNegativeMap(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(key => {
      if (!isSafeId(key) || raw[key] === null || raw[key] === '') return;
      const n = Number(raw[key]);
      if (Number.isFinite(n) && n >= 0) out[key] = n;
    });
  }
  return out;
}

function normalizeMonthData(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const target = raw.target && typeof raw.target === 'object' ? raw.target : {};
  const result = {
    target: {
      baseHours: toNonNegativeNumber(target.baseHours, 480),
      additionalHours: toNonNegativeNumber(target.additionalHours, 0)
    },
    resourceOverrides: {},
    resourceTargets: pickNonNegativeMap(raw.resourceTargets),
    leaves: {},
    holidays: {}
  };

  const overrides = raw.resourceOverrides && typeof raw.resourceOverrides === 'object' ? raw.resourceOverrides : {};
  Object.keys(overrides).forEach(resourceId => {
    const o = overrides[resourceId];
    if (!isSafeId(resourceId) || !o || typeof o !== 'object') return;
    result.resourceOverrides[resourceId] = {
      month: o.month === 'partial' ? 'partial' : 'full',
      weekOverrides: pickBillingMap(o.weekOverrides),
      dayOverrides: pickBillingMap(o.dayOverrides),
      dayAdjustments: pickNumberMap(o.dayAdjustments),
      unbillableMonth: !!o.unbillableMonth,
      unbillableWeeks: pickTruthyMap(o.unbillableWeeks)
    };
  });

  const leaves = raw.leaves && typeof raw.leaves === 'object' ? raw.leaves : {};
  Object.keys(leaves).forEach(dateStr => {
    if (!isDateKey(dateStr) || !leaves[dateStr] || typeof leaves[dateStr] !== 'object') return;
    const dayEntry = {};
    Object.keys(leaves[dateStr]).forEach(resourceId => {
      const entry = leaves[dateStr][resourceId];
      if (!isSafeId(resourceId) || !entry || typeof entry !== 'object') return;
      dayEntry[resourceId] = {
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : 'Leave',
        color: safeColor(entry.color, LEAVE_COLORS[0])
      };
    });
    if (Object.keys(dayEntry).length) result.leaves[dateStr] = dayEntry;
  });

  const holidays = raw.holidays && typeof raw.holidays === 'object' ? raw.holidays : {};
  Object.keys(holidays).forEach(dateStr => {
    if (!isDateKey(dateStr) || !holidays[dateStr] || typeof holidays[dateStr] !== 'object') return;
    const label = holidays[dateStr].label;
    result.holidays[dateStr] = { label: typeof label === 'string' && label.trim() ? label.trim() : 'Holiday' };
  });

  if (raw.lastBulkAdjust && typeof raw.lastBulkAdjust === 'object' && isDateKey(raw.lastBulkAdjust.fromDate)) {
    result.lastBulkAdjust = {
      fromDate: raw.lastBulkAdjust.fromDate,
      percent: toNonNegativeNumber(raw.lastBulkAdjust.percent, 100)
    };
  }

  return result;
}

function toNonNegativeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function pickBillingMap(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(key => {
      if (raw[key] === 'full' || raw[key] === 'partial') out[key] = raw[key];
    });
  }
  return out;
}

function pickNumberMap(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(key => {
      const n = Number(raw[key]);
      if (Number.isFinite(n) && n !== 0) out[key] = n;
    });
  }
  return out;
}

function pickTruthyMap(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(key => { if (raw[key]) out[key] = true; });
  }
  return out;
}

function getMonthKey(year, month) {
  return `${year}-${pad2(month + 1)}`;
}

function getCurrentMonthKey() {
  return getMonthKey(currentYear, currentMonth);
}

function getMonthData(monthKey) {
  if (!state.monthDataByKey[monthKey]) {
    const settings = getSettings();
    state.monthDataByKey[monthKey] = {
      target: { baseHours: settings.defaultBaseTarget, additionalHours: settings.defaultAdditionalTarget },
      resourceOverrides: {},
      resourceTargets: {},
      leaves: {},
      holidays: {}
    };
  }
  return state.monthDataByKey[monthKey];
}

/* ---- Settings accessors ---- */

function getSettings() {
  if (!state.settings) state.settings = normalizeSettings(null);
  return state.settings;
}

function fullDayHours() { return getSettings().fullDayHours; }

function partialDayHours() {
  return Math.round(fullDayHours() * getSettings().partialDayPercent / 100 * 1000) / 1000;
}

/** Hours a Full or Partial billing day is worth, per the Settings dialog (8h / 4h by default). */
function baseHoursFor(billingType) {
  return billingType === 'full' ? fullDayHours() : partialDayHours();
}

/**
 * Effort sliders move in steps that shift a full day by exactly 0.25h (3.125% of 8h), and
 * their ends are snapped onto that grid so 100% always sits on a step.
 */
function effortSliderConfig() {
  const settings = getSettings();
  const step = 25 / fullDayHours();
  const below = Math.max(0, Math.round((100 - settings.effortMin) / step));
  const above = Math.max(0, Math.round((settings.effortMax - 100) / step));
  return { step, min: 100 - below * step, max: 100 + above * step };
}

function formatPercent(value) {
  return (Math.round(value * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '') + '%';
}

function getTargetTotal(monthData) {
  return roundToQuarter(Number(monthData.target.baseHours || 0) + Number(monthData.target.additionalHours || 0));
}

function roundTarget(total) {
  const step = getSettings().targetRoundingStep;
  return Math.round(total / step) * step;
}

function getResourceTargets(monthData) {
  if (!monthData.resourceTargets) monthData.resourceTargets = {};
  return monthData.resourceTargets;
}

function getRate(resourceId) {
  const settings = getSettings();
  return settings.rates[resourceId] != null ? settings.rates[resourceId] : settings.defaultRate;
}

function hasRates() {
  const settings = getSettings();
  return settings.defaultRate != null || Object.keys(settings.rates).length > 0;
}

function formatMoney(value) {
  return `${getSettings().currency}${Math.round(value).toLocaleString('en-US')}`;
}

/* ---- Undo ----
   Every amendment snapshots the whole state first; it's small (KBs), and a snapshot can't
   drift out of step with the engine the way hand-written inverse operations could. */

function pushUndo(label) {
  undoStack.push({ label, snapshot: JSON.stringify(state) });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  renderUndoButton();
}

function undoLast() {
  const entry = undoStack.pop();
  if (!entry) return;
  if (!document.getElementById('modalRoot').hidden) closeModal();
  state = normalizeState(JSON.parse(entry.snapshot));
  saveState();
  renderAll();
  renderUndoButton();
  showToast(`Undone: ${entry.label}`);
}

function renderUndoButton() {
  const btn = document.getElementById('undoBtn');
  if (!btn) return;
  const last = undoStack[undoStack.length - 1];
  btn.disabled = !last;
  btn.title = last ? `Undo: ${last.label} (Ctrl/⌘ + Z)` : 'Nothing to undo yet';
  btn.setAttribute('aria-label', last ? `Undo ${last.label}` : 'Undo');
}

const UNDO_TOAST = { label: 'Undo', onClick: () => undoLast() };

function getResourceOverride(monthKey, resourceId) {
  const monthData = getMonthData(monthKey);
  if (!Object.prototype.hasOwnProperty.call(monthData.resourceOverrides, resourceId)) {
    monthData.resourceOverrides[resourceId] = {
      month: 'full', weekOverrides: {}, dayOverrides: {}, dayAdjustments: {},
      unbillableMonth: false, unbillableWeeks: {}
    };
  }
  const override = monthData.resourceOverrides[resourceId];
  if (!override.dayOverrides) override.dayOverrides = {};
  if (!override.weekOverrides) override.weekOverrides = {};
  if (!override.dayAdjustments) override.dayAdjustments = {}; // back-fill for data saved before this feature
  if (override.unbillableMonth === undefined) override.unbillableMonth = false;
  if (!override.unbillableWeeks) override.unbillableWeeks = {};
  return override;
}

/** Step size for the daily hour slider: 0.25h (15 min) on full-billed days, 0.125h on partial-billed days. */
function getAdjustmentStep(billingType) {
  return billingType === 'full' ? 0.25 : 0.125;
}

function getResourceColor(resourceId) {
  const resourceObj = state.resourceList.find(r => r.id === resourceId);
  if (resourceObj && resourceObj.color) return safeColor(resourceObj.color, RESOURCE_COLORS[0]);
  const idx = state.resourceList.findIndex(r => r.id === resourceId);
  return RESOURCE_COLORS[Math.max(idx, 0) % RESOURCE_COLORS.length];
}

/** First unused palette colour, so a new resource never collides with an existing one. */
function nextResourceColor() {
  const used = new Set(state.resourceList.map(r => r.color).filter(Boolean));
  const free = RESOURCE_COLORS.find(c => !used.has(c));
  return free || RESOURCE_COLORS[state.resourceList.length % RESOURCE_COLORS.length];
}

/** Trims float noise so totals never render as "119.99999999999999h". */
function formatHours(value) {
  const n = Math.round(Number(value) * 1000) / 1000;
  return String(Number.isFinite(n) ? n : 0);
}

/* =========================================================
   DATE HELPERS
   ========================================================= */

function pad2(n) { return String(n).padStart(2, '0'); }

function dateKeyFromParts(year, month, day) {
  return `${year}-${pad2(month + 1)}-${pad2(day)}`;
}

function dateKeyFromDate(dateObj) {
  return dateKeyFromParts(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
}

function isWeekend(dateObj) {
  const day = dateObj.getDay();
  return day === 0 || day === 6;
}

function isSameDate(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatMonthLabel(year, month) {
  return new Date(year, month, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
}

function formatShortDate(dateObj) {
  return dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Builds Monday-start weeks covering the given month, padded with adjacent-month days. */
function buildCalendarWeeks(year, month) {
  const lastOfMonth = new Date(year, month + 1, 0);
  const firstOfMonth = new Date(year, month, 1);
  const startOffset = (firstOfMonth.getDay() + 6) % 7; // days back to Monday
  const cursor = new Date(year, month, 1 - startOffset);

  const weeks = [];
  let safety = 0;
  while (safety++ < 8) {
    const week = [];
    for (let i = 0; i < 7; i++) {
      week.push(new Date(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push(week);
    if (week[6].getTime() >= lastOfMonth.getTime()) break;
  }
  return weeks;
}

function getWeekNumberForDate(dateObj, weeks) {
  for (let i = 0; i < weeks.length; i++) {
    if (weeks[i].some(d => isSameDate(d, dateObj))) return i + 1;
  }
  return null;
}

/* =========================================================
   BILLING / HOURS ENGINE
   ========================================================= */

function resolveBillingType(monthKey, resourceId, dateStr, weekNum) {
  const override = getResourceOverride(monthKey, resourceId);
  if (override.dayOverrides[dateStr]) return override.dayOverrides[dateStr];
  return resolveInheritedBillingType(monthKey, resourceId, weekNum);
}

/** What a day falls back to with no day-level override: week override, then month default. */
function resolveInheritedBillingType(monthKey, resourceId, weekNum) {
  const override = getResourceOverride(monthKey, resourceId);
  if (weekNum != null && override.weekOverrides[weekNum]) return override.weekOverrides[weekNum];
  return override.month || 'full';
}

/** Returns { status, hours, label?, color?, billingType? } for one resource on one date. */
function computeResourceDay(monthKey, resourceId, dateObj, weekNum) {
  const dateStr = dateKeyFromDate(dateObj);
  const monthData = getMonthData(monthKey);
  const override = getResourceOverride(monthKey, resourceId);

  const resourceObj = state.resourceList.find(r => r.id === resourceId);
  if (resourceObj && !isResourceAssigned(resourceObj, dateStr)) return { status: 'unassigned', hours: 0 };

  const holiday = monthData.holidays[dateStr];
  if (holiday) return { status: 'holiday', hours: 0, label: holiday.label };

  if (isResourceUnbillable(monthKey, resourceId, weekNum)) return { status: 'unbillable', hours: 0 };

  const leaveEntry = monthData.leaves[dateStr] && monthData.leaves[dateStr][resourceId];
  if (leaveEntry) return { status: 'leave', hours: 0, label: leaveEntry.label, color: leaveEntry.color };

  if (isWeekend(dateObj)) {
    const weekendOverride = override.dayOverrides[dateStr]; // undefined = no overtime worked, the default
    if (!weekendOverride) return { status: 'weekend', hours: 0 };
    const baseHours = baseHoursFor(weekendOverride);
    const adjustment = override.dayAdjustments[dateStr] || 0;
    const hours = Math.max(0, roundToQuarter(baseHours + adjustment));
    return { status: 'working', hours, billingType: weekendOverride, baseHours, adjustment };
  }

  const billingType = resolveBillingType(monthKey, resourceId, dateStr, weekNum);
  const baseHours = baseHoursFor(billingType);
  const adjustment = override.dayAdjustments[dateStr] || 0;
  const hours = Math.max(0, roundToQuarter(baseHours + adjustment));
  return { status: 'working', hours, billingType, baseHours, adjustment };
}

/** True if the resource has no start/end date set (blank = indefinite), or dateStr falls within them. */
function isResourceAssigned(resourceObj, dateStr) {
  if (resourceObj.startDate && dateStr < resourceObj.startDate) return false;
  if (resourceObj.endDate && dateStr > resourceObj.endDate) return false;
  return true;
}

/**
 * Setting a start date makes the resource billable from then on: every saved month inside the
 * assigned range (open-ended if no end date) goes back to the Full (8h) month default.
 * Months with nothing saved already default to Full; week and day overrides are left alone.
 */
function resetAssignedMonthsToFull(resourceObj) {
  const fromKey = resourceObj.startDate.slice(0, 7);
  const toKey = resourceObj.endDate ? resourceObj.endDate.slice(0, 7) : null;
  Object.keys(state.monthDataByKey).forEach(monthKey => {
    const override = state.monthDataByKey[monthKey].resourceOverrides[resourceObj.id];
    if (!override || monthKey < fromKey || (toKey && monthKey > toKey)) return;
    override.month = 'full';
    override.unbillableMonth = false;
  });
}

/** True if the resource is marked unbillable for the whole month, or for this specific week. */
function isResourceUnbillable(monthKey, resourceId, weekNum) {
  const override = getResourceOverride(monthKey, resourceId);
  if (override.unbillableMonth) return true;
  if (weekNum != null && override.unbillableWeeks[weekNum]) return true;
  return false;
}

/**
 * True if this resource should count toward hours on dateStr at all: assigned, billable,
 * not on leave, and not a holiday. Used by the bulk "adjust effort" tool so it never
 * projects or writes hours onto a resource who isn't actually active that day.
 */
function isResourceEligibleForBulkAdjust(monthKey, resourceObj, dateStr, weekNum) {
  const monthData = getMonthData(monthKey);
  if (monthData.holidays[dateStr]) return false;
  if (!isResourceAssigned(resourceObj, dateStr)) return false;
  if (isResourceUnbillable(monthKey, resourceObj.id, weekNum)) return false;
  const leaveEntry = monthData.leaves[dateStr] && monthData.leaves[dateStr][resourceObj.id];
  if (leaveEntry) return false;
  return true;
}

/** True if the resource's assigned range (if any) overlaps [rangeStartStr, rangeEndStr] at all. */
function isResourceAssignedDuringRange(resourceObj, rangeStartStr, rangeEndStr) {
  if (resourceObj.endDate && resourceObj.endDate < rangeStartStr) return false;
  if (resourceObj.startDate && resourceObj.startDate > rangeEndStr) return false;
  return true;
}

/** True if the resource's assigned range (if any) overlaps this month at all. */
function isResourceActiveInMonth(resourceObj, year, month) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const monthStartStr = dateKeyFromParts(year, month, 1);
  const monthEndStr = dateKeyFromParts(year, month, daysInMonth);
  return isResourceAssignedDuringRange(resourceObj, monthStartStr, monthEndStr);
}

/** Avoids floating point drift (e.g. 8.1 + 0.25 = 8.099999...) when stacking 0.125-step adjustments. */
function roundToQuarter(value) {
  return Math.round(value * 1000) / 1000;
}

/** Aggregates hours for every in-month day, plus per-resource and per-week rollups. */
function computeMonthCapacity(year, month) {
  const monthKey = getMonthKey(year, month);
  const monthData = getMonthData(monthKey);
  const weeks = buildCalendarWeeks(year, month);
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const dayTotals = {};
  const weekTotals = {};
  const resourceWeekTotals = {};
  state.resourceList.forEach(r => { resourceWeekTotals[r.id] = {}; });

  let workingDayCount = 0;
  let holidayCount = 0;
  let leaveInstanceCount = 0;
  let unbillableInstanceCount = 0;
  const orderedDates = [];

  for (let day = 1; day <= daysInMonth; day++) {
    const dateObj = new Date(year, month, day);
    const dateStr = dateKeyFromDate(dateObj);
    const weekNum = getWeekNumberForDate(dateObj, weeks);
    const isWeekendDay = isWeekend(dateObj);
    const isHolidayDay = !!monthData.holidays[dateStr];
    let dayTotal = 0;

    if (!isWeekendDay) {
      if (isHolidayDay) holidayCount++;
      else workingDayCount++;
    }

    state.resourceList.forEach(resource => {
      const result = computeResourceDay(monthKey, resource.id, dateObj, weekNum);
      dayTotal += result.hours;
      resourceWeekTotals[resource.id][weekNum] = (resourceWeekTotals[resource.id][weekNum] || 0) + result.hours;
      // Only count against days the resource could actually have billed — a weekend or a
      // holiday is nobody's leave day, and counting them inflated these tallies badly
      // (a resource unbillable for the month scored ~30 "instances" instead of ~22).
      if (isWeekendDay || isHolidayDay) return;
      if (result.status === 'leave') leaveInstanceCount++;
      if (result.status === 'unbillable') unbillableInstanceCount++;
    });

    dayTotals[dateStr] = roundToQuarter(dayTotal);
    orderedDates.push({ dateObj, dateStr, weekNum, total: roundToQuarter(dayTotal), isWeekend: isWeekendDay, isHoliday: isHolidayDay });
    weekTotals[weekNum] = roundToQuarter((weekTotals[weekNum] || 0) + dayTotal);
  }

  const grandTotal = roundToQuarter(Object.values(weekTotals).reduce((sum, v) => sum + v, 0));
  return {
    weeks, dayTotals, weekTotals, resourceWeekTotals, grandTotal, monthKey,
    orderedDates, workingDayCount, holidayCount, leaveInstanceCount, unbillableInstanceCount
  };
}

/* =========================================================
   RENDER: SHARED
   ========================================================= */

function renderMonthLabels() {
  const label = formatMonthLabel(currentYear, currentMonth);
  ['resourcesMonthLabel', 'calendarMonthLabel', 'leavesMonthLabel', 'calcMonthLabel'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = label;
  });
  document.getElementById('monthPicker').value = getCurrentMonthKey();
}

/** Set when a dialog closes: the control that opened it may be rebuilt by the render that follows. */
let pendingFocusSelector = null;

function renderAll() {
  const focusKey = captureFocusKey() || pendingFocusSelector;
  refreshToday();
  renderMonthLabels();
  renderResourcesTab();
  renderCalendarTab();
  renderLeavesTab();
  renderCalcTab();
  restoreFocus(focusKey);
  pendingFocusSelector = null;
}

/** `action` ({ label, onClick }) adds a button, e.g. Undo, and keeps the toast up longer. */
function showToast(message, action) {
  const root = document.getElementById('toastRoot');
  const toast = document.createElement('div');
  toast.className = 'toast';
  const text = document.createElement('span');
  text.textContent = message;
  toast.appendChild(text);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      toast.remove();
      action.onClick();
    });
    toast.appendChild(btn);
  }
  root.appendChild(toast);
  setTimeout(() => toast.remove(), action ? 6000 : 2600);
}

/* =========================================================
   RENDER: RESOURCES TAB
   ========================================================= */

function renderResourcesTab() {
  const monthKey = getCurrentMonthKey();
  const weeks = buildCalendarWeeks(currentYear, currentMonth);
  const listEl = document.getElementById('resourceList');
  const emptyEl = document.getElementById('resourceEmptyState');
  const capacity = computeMonthCapacity(currentYear, currentMonth);

  listEl.innerHTML = '';
  emptyEl.hidden = state.resourceList.length > 0;

  state.resourceList.forEach(resource => {
    const override = getResourceOverride(monthKey, resource.id);
    const monthTotal = Object.values(capacity.resourceWeekTotals[resource.id] || {})
      .reduce((sum, v) => sum + v, 0);
    const activeThisMonth = isResourceActiveInMonth(resource, currentYear, currentMonth);
    const card = document.createElement('div');
    card.className = 'resource-card';

    const top = document.createElement('div');
    top.className = 'resource-card-top' + (activeThisMonth ? '' : ' is-inactive-period');

    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.className = 'resource-dot-input';
    colorInput.value = getResourceColor(resource.id);
    colorInput.title = 'Change resource colour';
    colorInput.setAttribute('aria-label', `${resource.name} colour`);
    colorInput.addEventListener('input', () => {
      resource.color = colorInput.value;
      saveState();
      renderCalendarTab();
      renderCalcTab();
    });
    top.appendChild(colorInput);

    const nameInput = document.createElement('input');
    nameInput.className = 'resource-name-input';
    nameInput.value = resource.name;
    nameInput.setAttribute('aria-label', 'Resource name');
    nameInput.dataset.focusKey = `name-${resource.id}`;
    nameInput.addEventListener('change', () => {
      resource.name = nameInput.value.trim() || resource.name;
      saveState();
      renderAll();
    });
    top.appendChild(nameInput);

    const monthSelect = document.createElement('select');
    monthSelect.className = 'month-default-select';
    monthSelect.innerHTML = `
      <option value="full">Full day (${formatHours(fullDayHours())}h) default</option>
      <option value="partial">Partial day (${formatHours(partialDayHours())}h) default</option>
      <option value="unbillable">Unbillable this month</option>
    `;
    monthSelect.value = override.unbillableMonth ? 'unbillable' : override.month;
    monthSelect.setAttribute('aria-label', `${resource.name} billing default for ${formatMonthLabel(currentYear, currentMonth)}`);
    monthSelect.dataset.focusKey = `month-${resource.id}`;
    monthSelect.addEventListener('change', () => {
      pushUndo(`${resource.name} billing default`);
      if (monthSelect.value === 'unbillable') {
        override.unbillableMonth = true;
      } else {
        override.unbillableMonth = false;
        override.month = monthSelect.value;
      }
      saveState();
      renderAll(); // the card's own hours chip changes too
    });
    top.appendChild(monthSelect);

    const totalChip = document.createElement('span');
    totalChip.className = 'resource-total-chip';
    totalChip.textContent = `${formatHours(monthTotal)}h`;
    totalChip.title = `${resource.name}'s planned hours for ${formatMonthLabel(currentYear, currentMonth)}`;
    top.appendChild(totalChip);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'danger-btn';
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove ${resource.name}`);
    removeBtn.addEventListener('click', () => {
      if (confirm(`Remove ${resource.name} from this project? This clears their data for all months.`)) {
        pushUndo(`Remove ${resource.name}`);
        state.resourceList = state.resourceList.filter(r => r.id !== resource.id);
        Object.values(state.monthDataByKey).forEach(md => {
          delete md.resourceOverrides[resource.id];
          if (md.resourceTargets) delete md.resourceTargets[resource.id];
          Object.keys(md.leaves).forEach(dateStr => {
            delete md.leaves[dateStr][resource.id];
            if (!Object.keys(md.leaves[dateStr]).length) delete md.leaves[dateStr];
          });
        });
        delete getSettings().rates[resource.id];
        saveState();
        renderAll();
        showToast(`${resource.name} removed`, UNDO_TOAST);
      }
    });
    top.appendChild(removeBtn);

    card.appendChild(top);

    const assignRow = document.createElement('div');
    assignRow.className = 'resource-assign-row';
    const assignLabel = document.createElement('span');
    assignLabel.className = 'assign-label';
    assignLabel.textContent = 'Assigned';
    assignRow.appendChild(assignLabel);

    const startInput = document.createElement('input');
    startInput.type = 'date';
    startInput.value = resource.startDate || '';
    startInput.setAttribute('aria-label', `${resource.name} start date`);
    startInput.dataset.focusKey = `start-${resource.id}`;
    startInput.addEventListener('change', () => {
      startInput.setCustomValidity('');
      if (startInput.value && resource.endDate && startInput.value > resource.endDate) {
        // A start after the end left the resource silently never assigned.
        startInput.setCustomValidity('Start date must be on or before the end date');
        startInput.reportValidity();
        return;
      }
      pushUndo(`${resource.name} start date`);
      resource.startDate = startInput.value || null;
      if (resource.startDate) {
        resetAssignedMonthsToFull(resource);
        monthSelect.value = override.unbillableMonth ? 'unbillable' : override.month;
      }
      saveState();
      renderAll();
    });
    assignRow.appendChild(startInput);

    const assignTo = document.createElement('span');
    assignTo.className = 'assign-to';
    assignTo.textContent = 'to';
    assignRow.appendChild(assignTo);

    const endInput = document.createElement('input');
    endInput.type = 'date';
    endInput.value = resource.endDate || '';
    endInput.setAttribute('aria-label', `${resource.name} end date`);
    endInput.dataset.focusKey = `end-${resource.id}`;
    endInput.addEventListener('change', () => {
      endInput.setCustomValidity('');
      if (startInput.value && endInput.value && endInput.value < startInput.value) {
        endInput.setCustomValidity('End date must be on or after the start date');
        endInput.reportValidity();
        return;
      }
      pushUndo(`${resource.name} end date`);
      resource.endDate = endInput.value || null;
      saveState();
      renderAll();
    });
    assignRow.appendChild(endInput);

    const assignHint = document.createElement('span');
    assignHint.className = 'assign-hint';
    assignHint.textContent = 'Leave blank for indefinite';
    assignRow.appendChild(assignHint);

    card.appendChild(assignRow);

    const weekRow = document.createElement('div');
    weekRow.className = 'resource-week-row';
    weeks.forEach((week, idx) => {
      const weekNum = idx + 1;
      const hasInMonthDay = week.some(d => d.getMonth() === currentMonth);
      if (!hasInMonthDay) return;

      const wrap = document.createElement('div');
      wrap.className = 'week-toggle';
      const weekStartStr = dateKeyFromDate(week[0]);
      const weekEndStr = dateKeyFromDate(week[6]);
      const assignedThisWeek = isResourceAssignedDuringRange(resource, weekStartStr, weekEndStr);
      if (!assignedThisWeek) wrap.classList.add('is-inactive-period');

      const label = document.createElement('span');
      label.textContent = `Week ${weekNum}`;
      wrap.appendChild(label);

      const sel = document.createElement('select');
      sel.disabled = !assignedThisWeek;
      sel.setAttribute('aria-label', `${resource.name} billing for week ${weekNum}`);
      sel.dataset.focusKey = `week-${resource.id}-${weekNum}`;
      sel.innerHTML = `
        <option value="">Inherit month</option>
        <option value="full">Full (${formatHours(fullDayHours())}h)</option>
        <option value="partial">Partial (${formatHours(partialDayHours())}h)</option>
        <option value="unbillable">Unbillable</option>
      `;
      sel.value = override.unbillableWeeks[weekNum] ? 'unbillable' : (override.weekOverrides[weekNum] || '');
      sel.addEventListener('change', () => {
        pushUndo(`${resource.name} week ${weekNum} billing`);
        if (sel.value === 'unbillable') {
          override.unbillableWeeks[weekNum] = true;
          delete override.weekOverrides[weekNum];
        } else {
          delete override.unbillableWeeks[weekNum];
          if (sel.value) override.weekOverrides[weekNum] = sel.value;
          else delete override.weekOverrides[weekNum];
        }
        saveState();
        renderAll();
      });
      wrap.appendChild(sel);

      weekRow.appendChild(wrap);
    });
    card.appendChild(weekRow);

    listEl.appendChild(card);
  });
}

document.getElementById('addResourceForm').addEventListener('submit', e => {
  e.preventDefault();
  const input = document.getElementById('newResourceName');
  const name = input.value.trim();
  if (!name) return;
  if (state.resourceList.some(r => r.name.toLowerCase() === name.toLowerCase())) {
    showToast(`${name} is already on this project`);
    input.select();
    return;
  }
  state.resourceList.push({
    id: 'res_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
    name,
    color: nextResourceColor(), // pinned at creation, so removing a resource can't reshuffle everyone's colour
    startDate: null,
    endDate: null
  });
  saveState();
  input.value = '';
  renderAll();
});

/* =========================================================
   RENDER: CALENDAR TAB
   ========================================================= */

function renderCalendarTab() {
  const monthKey = getCurrentMonthKey();
  const weeks = buildCalendarWeeks(currentYear, currentMonth);
  const grid = document.getElementById('calendarGrid');
  grid.innerHTML = '';

  ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].forEach(label => {
    const el = document.createElement('div');
    el.className = 'cal-weekday-label';
    el.textContent = label;
    grid.appendChild(el);
  });

  const maxPossibleHours = Math.max(state.resourceList.length * fullDayHours(), 1);

  weeks.forEach(week => {
    week.forEach(dateObj => {
      const inMonth = dateObj.getMonth() === currentMonth;
      const cell = document.createElement('div');
      cell.className = 'cal-cell';

      const dateEl = document.createElement('div');
      dateEl.className = 'cal-date';
      dateEl.textContent = dateObj.getDate();
      cell.appendChild(dateEl);

      if (!inMonth) {
        cell.classList.add('outside');
        grid.appendChild(cell);
        return;
      }

      if (isSameDate(dateObj, today)) cell.classList.add('today');

      const dateStr = dateKeyFromDate(dateObj);
      const monthData = getMonthData(monthKey);

      if (isWeekend(dateObj)) {
        cell.classList.add('weekend');
        const tag = document.createElement('div');
        tag.className = 'cal-tag';
        tag.textContent = 'Weekend';
        cell.appendChild(tag);
      }

      const holiday = monthData.holidays[dateStr];
      if (holiday) {
        cell.classList.add('is-holiday');
        const tag = document.createElement('div');
        tag.className = 'cal-tag';
        tag.textContent = holiday.label;
        cell.appendChild(tag);
      }

      const weekNum = getWeekNumberForDate(dateObj, weeks);
      const isWeekendDay = isWeekend(dateObj);
      let dayTotal = 0;
      const dotsWrap = document.createElement('div');
      dotsWrap.className = 'cal-dots';
      let hasDots = false;

      const dayResults = state.resourceList.map(resource => ({
        resource,
        result: computeResourceDay(monthKey, resource.id, dateObj, weekNum)
      }));

      dayResults.forEach(({ resource, result }) => {
        dayTotal += result.hours;
        const showDot = !holiday && (result.status === 'working' || !isWeekendDay);
        if (showDot) {
          const dot = document.createElement('span');
          dot.className = 'dot';
          if (result.status === 'leave') dot.style.background = safeColor(result.color, getResourceColor(resource.id));
          else if (result.status === 'unbillable' || result.status === 'unassigned') dot.style.background = 'var(--ink-faint)';
          else if (result.status === 'working' && result.billingType === 'full') dot.style.background = 'var(--full)';
          else if (result.status === 'working') dot.style.background = 'var(--partial)';
          dotsWrap.appendChild(dot);
          hasDots = true;
        }
      });

      if (hasDots) cell.appendChild(dotsWrap);

      dayTotal = roundToQuarter(dayTotal);

      const hoursEl = document.createElement('div');
      hoursEl.className = 'cal-hours';
      hoursEl.textContent = formatHours(dayTotal);
      cell.appendChild(hoursEl);

      const hoursLabel = document.createElement('div');
      hoursLabel.className = 'cal-hours-label';
      hoursLabel.textContent = 'hours';
      cell.appendChild(hoursLabel);

      const barTrack = document.createElement('div');
      barTrack.className = 'cal-bar-track';
      const barFill = document.createElement('div');
      barFill.className = 'cal-bar-fill';
      barFill.style.width = Math.min(100, (dayTotal / maxPossibleHours) * 100) + '%';
      barTrack.appendChild(barFill);
      cell.appendChild(barTrack);

      const tooltipLines = dayResults.map(({ resource, result }) => {
        let line = `${resource.name}: `;
        if (result.status === 'leave') line += `On leave (${result.label || 'Leave'})`;
        else if (result.status === 'unbillable') line += 'Unbillable this period';
        else if (result.status === 'unassigned') line += 'Not assigned this period';
        else if (result.status === 'weekend') line += 'Off (weekend)';
        else line += `${formatHours(result.hours)}h`;
        return line;
      });
      cell.title = `${formatShortDate(dateObj)}${holiday ? ' — ' + holiday.label : ''}\n${tooltipLines.join('\n')}`;

      // Keyboard-reachable: the cell opens a dialog, so it needs to behave like a button.
      cell.tabIndex = 0;
      cell.dataset.date = dateStr;
      cell.setAttribute('role', 'button');
      cell.setAttribute('aria-label', `${formatShortDate(dateObj)}, ${formatHours(dayTotal)} hours planned`);
      cell.addEventListener('click', () => openDayModal(dateObj));
      cell.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDayModal(dateObj); }
      });
      grid.appendChild(cell);
    });
  });
}

/* =========================================================
   DAY MODAL
   ========================================================= */

function openDayModal(dateObj) {
  const monthKey = getCurrentMonthKey();
  const dateStr = dateKeyFromDate(dateObj);
  const weeks = buildCalendarWeeks(currentYear, currentMonth);
  const weekNum = getWeekNumberForDate(dateObj, weeks);
  const monthData = getMonthData(monthKey);
  const existingHoliday = monthData.holidays[dateStr];
  const isWeekendDay = isWeekend(dateObj);

  prepareModal();

  const card = document.createElement('div');
  card.className = 'modal-card';

  card.innerHTML = `
    <h3>${dateObj.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}</h3>
    <p class="modal-sub">Week ${weekNum} of ${formatMonthLabel(currentYear, currentMonth)}</p>
  `;

  const holidayWrap = document.createElement('div');
  holidayWrap.className = 'modal-holiday-toggle';
  const holidayCheckbox = document.createElement('input');
  holidayCheckbox.type = 'checkbox';
  holidayCheckbox.id = 'modalHolidayCheckbox';
  holidayCheckbox.checked = !!existingHoliday;
  const holidayCheckLabel = document.createElement('label');
  holidayCheckLabel.setAttribute('for', 'modalHolidayCheckbox');
  holidayCheckLabel.textContent = 'Public holiday';
  const holidayLabelInput = document.createElement('input');
  holidayLabelInput.type = 'text';
  holidayLabelInput.placeholder = 'Holiday name';
  holidayLabelInput.value = existingHoliday ? existingHoliday.label : '';
  holidayLabelInput.hidden = !existingHoliday;
  holidayCheckbox.addEventListener('change', () => {
    holidayLabelInput.hidden = !holidayCheckbox.checked;
    resourceRowsWrap.style.opacity = holidayCheckbox.checked ? '0.4' : '1';
    resourceRowsWrap.style.pointerEvents = holidayCheckbox.checked ? 'none' : 'auto';
    masterWrap.hidden = holidayCheckbox.checked;
  });
  holidayWrap.appendChild(holidayCheckbox);
  holidayWrap.appendChild(holidayCheckLabel);
  holidayWrap.appendChild(holidayLabelInput);
  card.appendChild(holidayWrap);

  const resourceRowsWrap = document.createElement('div');
  resourceRowsWrap.className = 'resource-rows';
  if (existingHoliday) {
    resourceRowsWrap.style.opacity = '0.4';
    resourceRowsWrap.style.pointerEvents = 'none';
  }

  const rowControls = [];

  const masterWrap = document.createElement('div');
  masterWrap.className = 'adjust-wrap master-adjust-wrap';
  if (existingHoliday) masterWrap.hidden = true;
  const masterLabel = document.createElement('span');
  masterLabel.className = 'adjust-label';
  masterLabel.textContent = 'All resources';
  const masterSlider = document.createElement('input');
  masterSlider.type = 'range';
  const effortRange = effortSliderConfig();
  const fineTuneSpan = Math.max(1, Math.ceil(fullDayHours() / 2));
  masterSlider.min = String(effortRange.min);
  masterSlider.max = String(effortRange.max);
  masterSlider.step = String(effortRange.step);
  masterSlider.value = '100';
  masterSlider.setAttribute('aria-label', 'Effort percent for all resources');
  const masterReadout = document.createElement('span');
  masterReadout.className = 'adjust-readout';
  masterReadout.textContent = '100%';
  masterSlider.addEventListener('input', () => {
    const percent = parseFloat(masterSlider.value);
    masterReadout.textContent = formatPercent(percent);
    rowControls.forEach(({ isUnbillable, isRowInactive, adjustSlider, refreshAdjustUI, getEffectiveBillingType }) => {
      if (isUnbillable || isRowInactive()) return;
      const base = baseHoursFor(getEffectiveBillingType());
      const delta = roundToQuarter(base * (percent - 100) / 100);
      adjustSlider.value = String(Math.min(fineTuneSpan, Math.max(-fineTuneSpan, delta))); // stay inside the slider's own range
      refreshAdjustUI();
    });
  });
  masterWrap.appendChild(masterLabel);
  masterWrap.appendChild(masterSlider);
  masterWrap.appendChild(masterReadout);
  card.appendChild(masterWrap);

  state.resourceList.forEach(resource => {
    const result = computeResourceDay(monthKey, resource.id, dateObj, weekNum);
    const leaveEntry = monthData.leaves[dateStr] && monthData.leaves[dateStr][resource.id];

    if (result.status === 'unbillable' || result.status === 'unassigned') {
      const row = document.createElement('div');
      row.className = 'unbillable-row';
      const tagText = result.status === 'unbillable' ? 'Unbillable this week' : 'Not assigned this period';
      row.innerHTML = `
        <span class="resource-day-name">${escapeHtml(resource.name)}</span>
        <span class="unbillable-tag">${tagText}</span>
      `;
      resourceRowsWrap.appendChild(row);
      rowControls.push({ resource, isUnbillable: true });
      return;
    }

    const row = document.createElement('div');
    row.className = 'resource-day-row';

    const nameWrap = document.createElement('div');
    nameWrap.className = 'resource-day-name';
    const dot = document.createElement('span');
    dot.className = 'resource-dot';
    dot.style.background = getResourceColor(resource.id);
    dot.style.width = '9px';
    dot.style.height = '9px';
    nameWrap.appendChild(dot);
    nameWrap.appendChild(document.createTextNode(resource.name));
    row.appendChild(nameWrap);

    const leaveToggleWrap = document.createElement('label');
    leaveToggleWrap.className = 'leave-toggle-wrap';
    leaveToggleWrap.title = 'Mark this resource on leave for the day';
    const leaveToggleLabel = document.createElement('span');
    leaveToggleLabel.className = 'leave-toggle-label';
    leaveToggleLabel.textContent = 'Leave';
    const leaveToggle = document.createElement('input');
    leaveToggle.type = 'checkbox';
    leaveToggle.className = 'leave-toggle';
    leaveToggle.checked = !!leaveEntry;
    leaveToggleWrap.appendChild(leaveToggleLabel);
    leaveToggleWrap.appendChild(leaveToggle);
    row.appendChild(leaveToggleWrap);

    const statusSelect = document.createElement('select');
    const existingDayOverride = monthData.resourceOverrides[resource.id] && monthData.resourceOverrides[resource.id].dayOverrides[dateStr];
    if (isWeekendDay) {
      statusSelect.innerHTML = `
        <option value="weekend">Weekend (no work)</option>
        <option value="full">Full day (${formatHours(fullDayHours())}h)</option>
        <option value="partial">Partial day (${formatHours(partialDayHours())}h)</option>
      `;
      statusSelect.value = existingDayOverride || 'weekend';
    } else {
      statusSelect.innerHTML = `
        <option value="inherit">Inherit (${resolveInheritedBillingType(monthKey, resource.id, weekNum) === 'full' ? 'Full' : 'Partial'})</option>
        <option value="full">Full day (${formatHours(fullDayHours())}h)</option>
        <option value="partial">Partial day (${formatHours(partialDayHours())}h)</option>
      `;
      statusSelect.value = existingDayOverride || 'inherit';
    }
    statusSelect.setAttribute('aria-label', `${resource.name} billing on this day`);
    row.appendChild(statusSelect);

    const extraWrap = document.createElement('div');
    extraWrap.className = 'resource-day-extra';
    extraWrap.hidden = !leaveToggle.checked;
    const leaveLabelInput = document.createElement('input');
    leaveLabelInput.type = 'text';
    leaveLabelInput.placeholder = 'Leave label (required, e.g. Sick leave)';
    leaveLabelInput.required = true;
    leaveLabelInput.value = leaveEntry ? leaveEntry.label : '';
    leaveLabelInput.setAttribute('aria-label', `${resource.name} leave label`);
    const leaveColorInput = document.createElement('input');
    leaveColorInput.type = 'color';
    leaveColorInput.setAttribute('aria-label', `${resource.name} leave tag colour`);
    leaveColorInput.value = leaveEntry ? safeColor(leaveEntry.color, LEAVE_COLORS[0]) : LEAVE_COLORS[0];
    extraWrap.appendChild(leaveLabelInput);
    extraWrap.appendChild(leaveColorInput);
    row.appendChild(extraWrap);

    // Fine-tune slider: nudges the day's hours up/down in 0.25h (full-billed) or 0.125h (partial-billed) steps.
    const adjustWrap = document.createElement('div');
    adjustWrap.className = 'adjust-wrap';

    const adjustLabel = document.createElement('span');
    adjustLabel.className = 'adjust-label';
    adjustLabel.textContent = 'Fine-tune';

    const adjustSlider = document.createElement('input');
    adjustSlider.type = 'range';
    adjustSlider.min = String(-fineTuneSpan);
    adjustSlider.max = String(fineTuneSpan);
    adjustSlider.setAttribute('aria-label', `Fine-tune ${resource.name}'s hours`);

    const adjustReadout = document.createElement('span');
    adjustReadout.className = 'adjust-readout';

    function currentEffectiveBillingType() {
      if (statusSelect.value === 'full') return 'full';
      if (statusSelect.value === 'partial') return 'partial';
      return resolveInheritedBillingType(monthKey, resource.id, weekNum);
    }

    function isRowInactive() {
      return leaveToggle.checked || (isWeekendDay && statusSelect.value === 'weekend');
    }

    function refreshAdjustUI() {
      const billingType = currentEffectiveBillingType();
      const step = String(getAdjustmentStep(billingType));
      if (adjustSlider.step !== step) {
        // A range input snaps its value to the step, so re-apply the value afterwards or
        // switching Full <-> Partial would quietly round the user's fine-tune away.
        const current = parseFloat(adjustSlider.value) || 0;
        adjustSlider.step = step;
        adjustSlider.value = String(roundToQuarter(Math.round(current / Number(step)) * Number(step)));
      }
      const base = baseHoursFor(billingType);
      const delta = parseFloat(adjustSlider.value) || 0;
      adjustReadout.textContent = formatHours(Math.max(0, roundToQuarter(base + delta))) + 'h';
    }

    function refreshRowState() {
      const inactive = isRowInactive();
      nameWrap.classList.toggle('is-disabled', inactive);
      adjustWrap.classList.toggle('is-disabled', inactive);
      adjustSlider.disabled = inactive;
      statusSelect.disabled = leaveToggle.checked;
      extraWrap.hidden = !leaveToggle.checked;
      refreshAdjustUI();
    }

    // Step first, then value: a range input rounds any value that doesn't sit on its step,
    // and with the default step of 1 a saved ±0.125/±0.25 adjustment was being wiped to 0
    // the moment the day was reopened.
    adjustSlider.step = String(getAdjustmentStep(currentEffectiveBillingType()));
    // Read the stored value, not result.adjustment: on a holiday or leave day the result has none,
    // and saving the modal then silently deleted the fine-tune.
    adjustSlider.value = String(getResourceOverride(monthKey, resource.id).dayAdjustments[dateStr] || 0);
    adjustSlider.addEventListener('input', refreshAdjustUI);
    leaveToggle.addEventListener('change', refreshRowState);
    statusSelect.addEventListener('change', refreshRowState);
    refreshRowState();

    adjustWrap.appendChild(adjustLabel);
    adjustWrap.appendChild(adjustSlider);
    adjustWrap.appendChild(adjustReadout);
    row.appendChild(adjustWrap);

    resourceRowsWrap.appendChild(row);
    rowControls.push({
      resource, statusSelect, leaveToggle, leaveLabelInput, leaveColorInput, adjustSlider,
      refreshAdjustUI: refreshRowState, getEffectiveBillingType: currentEffectiveBillingType, isRowInactive
    });
  });

  card.appendChild(resourceRowsWrap);

  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'ghost-btn';
  cancelBtn.style.color = 'var(--ink)';
  cancelBtn.style.borderColor = 'var(--border-strong)';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', closeModal);
  const saveBtn = document.createElement('button');
  saveBtn.className = 'primary-btn';
  saveBtn.textContent = 'Save';
  saveBtn.addEventListener('click', () => {
    saveDayModal({ monthKey, dateStr, holidayCheckbox, holidayLabelInput, rowControls });
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  card.appendChild(actions);

  mountModal(card);
}

function saveDayModal({ monthKey, dateStr, holidayCheckbox, holidayLabelInput, rowControls }) {
  if (!holidayCheckbox.checked) {
    for (const rc of rowControls) {
      if (rc.isUnbillable || !rc.leaveToggle) continue;
      if (rc.leaveToggle.checked && !rc.leaveLabelInput.value.trim()) {
        rc.leaveLabelInput.focus();
        showToast(`Add a leave label for ${rc.resource.name}`);
        return;
      }
    }
  }

  pushUndo(`Edit ${formatShortDate(new Date(dateStr + 'T00:00:00'))}`);
  const monthData = getMonthData(monthKey);

  if (holidayCheckbox.checked) {
    const label = holidayLabelInput.value.trim() || 'Holiday';
    monthData.holidays[dateStr] = { label };
  } else {
    delete monthData.holidays[dateStr];
  }

  rowControls.forEach(({ resource, isUnbillable, statusSelect, leaveToggle, leaveLabelInput, leaveColorInput, adjustSlider }) => {
    if (isUnbillable) return; // controlled from the Resources tab, not editable per-day

    const override = getResourceOverride(monthKey, resource.id);

    if (monthData.leaves[dateStr]) delete monthData.leaves[dateStr][resource.id];

    if (leaveToggle.checked) {
      if (!monthData.leaves[dateStr]) monthData.leaves[dateStr] = {};
      monthData.leaves[dateStr][resource.id] = {
        label: leaveLabelInput.value.trim() || 'Leave',
        color: leaveColorInput.value
      };
      delete override.dayAdjustments[dateStr]; // leave always zeroes the day, adjustment is meaningless
      delete override.dayOverrides[dateStr];
    } else {
      const noWorkValue = statusSelect.value === 'inherit' || statusSelect.value === 'weekend';
      if (noWorkValue) delete override.dayOverrides[dateStr];
      else override.dayOverrides[dateStr] = statusSelect.value;

      const adjustment = parseFloat(adjustSlider.value) || 0;
      if (adjustment === 0 || statusSelect.value === 'weekend') delete override.dayAdjustments[dateStr];
      else override.dayAdjustments[dateStr] = adjustment;
    }
  });

  saveState();
  closeModal();
  renderAll();
  showToast('Day updated', UNDO_TOAST);
}

/* =========================================================
   MODAL PLUMBING
   ========================================================= */

const FOCUSABLE_SELECTOR = 'button, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
let lastFocusedBeforeModal = null;
let lastFocusSelectorBeforeModal = null;

/** Clears any open modal and remembers what to hand focus back to on close. */
function prepareModal() {
  lastFocusedBeforeModal = document.activeElement;
  lastFocusSelectorBeforeModal = focusSelectorFor(document.activeElement);
  const modalRoot = document.getElementById('modalRoot');
  modalRoot.innerHTML = '';
  modalRoot.hidden = false;
  return modalRoot;
}

function mountModal(card) {
  const modalRoot = document.getElementById('modalRoot');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  const heading = card.querySelector('h3');
  if (heading && !card.hasAttribute('aria-labelledby')) {
    if (!heading.id) heading.id = 'modalTitle';
    card.setAttribute('aria-labelledby', heading.id);
  }
  card.tabIndex = -1;
  modalRoot.appendChild(card);
  // Assigned (not addEventListener + { once: true }) — the old listener was torn down by the
  // first click *inside* the card, after which backdrop clicks silently stopped closing it.
  modalRoot.onclick = e => { if (e.target === modalRoot) closeModal(); };
  document.addEventListener('keydown', handleModalKeydown, true);
  card.focus();
}

function handleModalKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeModal();
    return;
  }
  if (e.key !== 'Tab') return;
  const card = document.querySelector('#modalRoot .modal-card');
  if (!card) return;
  const focusable = Array.from(card.querySelectorAll(FOCUSABLE_SELECTOR)).filter(el => !el.disabled && el.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === card)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function closeModal() {
  const modalRoot = document.getElementById('modalRoot');
  document.removeEventListener('keydown', handleModalKeydown, true);
  modalRoot.onclick = null;
  modalRoot.hidden = true;
  modalRoot.innerHTML = '';
  if (lastFocusedBeforeModal && document.contains(lastFocusedBeforeModal)) lastFocusedBeforeModal.focus();
  // Saving usually re-renders right after this and replaces that control; renderAll
  // then puts focus on its replacement instead of dropping it on <body>.
  pendingFocusSelector = lastFocusSelectorBeforeModal;
  setTimeout(() => { pendingFocusSelector = null; }, 0);
  lastFocusedBeforeModal = null;
  lastFocusSelectorBeforeModal = null;
}

/* =========================================================
   BULK "ADJUST EFFORT TO HIT TARGET" MODAL
   ========================================================= */

/**
 * Projects the month's grand total if a uniform effort % (in 3.125% / 0.25h steps)
 * is applied to every resource on every working day from fromDateStr to month end.
 * Days before fromDateStr keep their currently saved hours.
 */
function computeProjectedTotal(fromDateStr, percent) {
  const monthKey = getCurrentMonthKey();
  const weeks = buildCalendarWeeks(currentYear, currentMonth);
  const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
  let total = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateObj = new Date(currentYear, currentMonth, day);
    const dateStr = dateKeyFromDate(dateObj);
    const weekNum = getWeekNumberForDate(dateObj, weeks);

    // Days before the cut-off, and weekends (which the tool never touches — weekend overtime
    // is logged by hand), keep whatever is already saved. Skipping weekends outright used to
    // drop that overtime from the projection, so the preview disagreed with the applied result.
    if (dateStr < fromDateStr || isWeekend(dateObj)) {
      state.resourceList.forEach(resource => {
        total += computeResourceDay(monthKey, resource.id, dateObj, weekNum).hours;
      });
      continue;
    }

    state.resourceList.forEach(resource => {
      if (!isResourceEligibleForBulkAdjust(monthKey, resource, dateStr, weekNum)) return;
      const billingType = resolveBillingType(monthKey, resource.id, dateStr, weekNum);
      const base = baseHoursFor(billingType);
      const delta = base * (percent - 100) / 100;
      total += Math.max(0, roundToQuarter(base + delta));
    });
  }
  return roundToQuarter(total);
}

function openBulkAdjustModal() {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
  const monthStartStr = dateKeyFromParts(currentYear, currentMonth, 1);
  const monthEndStr = dateKeyFromParts(currentYear, currentMonth, daysInMonth);
  const targetTotal = Number(monthData.target.baseHours || 0) + Number(monthData.target.additionalHours || 0);
  const remembered = monthData.lastBulkAdjust || {};

  const defaultFromDate = (today >= new Date(currentYear, currentMonth, 1) && today <= new Date(currentYear, currentMonth, daysInMonth))
    ? dateKeyFromDate(today) : monthStartStr;

  prepareModal();

  const card = document.createElement('div');
  card.className = 'modal-card';
  card.innerHTML = `
    <h3>Adjust effort to hit target</h3>
    <p class="modal-sub">Scale every resource's daily hours from a chosen date through month end, in ${formatPercent(effortSliderConfig().step)} (0.25h) steps, to close the gap to your target.</p>
  `;

  const fromLabel = document.createElement('label');
  fromLabel.style.cssText = 'display:flex;flex-direction:column;gap:5px;font-size:12.5px;font-weight:600;color:var(--ink-soft);margin-bottom:14px;';
  fromLabel.textContent = 'Apply from';
  const fromInput = document.createElement('input');
  fromInput.type = 'date';
  fromInput.min = monthStartStr;
  fromInput.max = monthEndStr;
  fromInput.value = remembered.fromDate || defaultFromDate;
  fromLabel.appendChild(fromInput);
  card.appendChild(fromLabel);

  const sliderWrap = document.createElement('div');
  sliderWrap.className = 'adjust-wrap master-adjust-wrap';
  sliderWrap.style.marginBottom = '16px';
  const sliderLabel = document.createElement('span');
  sliderLabel.className = 'adjust-label';
  sliderLabel.textContent = 'Effort %';
  const slider = document.createElement('input');
  slider.type = 'range';
  const effortRange = effortSliderConfig();
  slider.min = String(effortRange.min);
  slider.max = String(effortRange.max);
  slider.step = String(effortRange.step);
  slider.setAttribute('aria-label', 'Effort percent');
  slider.value = String(remembered.percent || 100);
  const sliderReadout = document.createElement('span');
  sliderReadout.className = 'adjust-readout';
  sliderReadout.textContent = formatPercent(parseFloat(slider.value));
  sliderWrap.appendChild(sliderLabel);
  sliderWrap.appendChild(slider);
  sliderWrap.appendChild(sliderReadout);
  card.appendChild(sliderWrap);

  const tileGrid = document.createElement('div');
  tileGrid.className = 'bulk-tile-grid';
  card.appendChild(tileGrid);

  const preview = document.createElement('div');
  preview.className = 'bulk-preview';
  card.appendChild(preview);

  /** A date input can be cleared or typed outside its min/max, which used to produce an
      "Invalid Date" label and silently apply the adjustment to the whole month. */
  function normalizedFromDate() {
    let value = fromInput.value;
    if (!isDateKey(value)) value = defaultFromDate;
    if (value < monthStartStr) value = monthStartStr;
    if (value > monthEndStr) value = monthEndStr;
    if (fromInput.value !== value) fromInput.value = value;
    return value;
  }

  function refreshPreview() {
    const percent = parseFloat(slider.value);
    const isAdjusted = percent !== 100;
    sliderReadout.textContent = formatPercent(percent);

    const fromDateStr = normalizedFromDate();
    const fromDateLabel = formatShortDate(new Date(fromDateStr + 'T00:00:00'));
    const fullHoursNew = Math.max(0, roundToQuarter(fullDayHours() * (1 + (percent - 100) / 100)));
    const partialHoursNew = Math.max(0, roundToQuarter(partialDayHours() * (1 + (percent - 100) / 100)));

    const tiles = [
      { label: 'Full day', value: `${formatHours(fullDayHours())}h`, sub: isAdjusted ? `Until ${fromDateLabel}` : 'Applies all month' },
      { label: 'Partial day', value: `${formatHours(partialDayHours())}h`, sub: isAdjusted ? `Until ${fromDateLabel}` : 'Applies all month' }
    ];
    if (isAdjusted) {
      tiles.push({ label: 'Full day (new)', value: `${formatHours(fullHoursNew)}h`, sub: `From ${fromDateLabel}` });
      tiles.push({ label: 'Partial day (new)', value: `${formatHours(partialHoursNew)}h`, sub: `From ${fromDateLabel}` });
    }
    tileGrid.innerHTML = tiles.map(t => `
      <div class="summary-card bulk-tile">
        <div class="label">${t.label}</div>
        <div class="value">${t.value}</div>
        <div class="sublabel">${t.sub}</div>
      </div>
    `).join('');

    const projectedTotal = computeProjectedTotal(fromDateStr, percent);
    const diff = roundToQuarter(projectedTotal - targetTotal);
    preview.innerHTML = `
      <div class="bulk-preview-row"><span>Projected month total</span><strong>${formatHours(projectedTotal)}h</strong></div>
      <div class="bulk-preview-row ${diff >= 0 ? 'positive' : 'negative'}"><span>Vs. target (${formatHours(targetTotal)}h)</span><strong>${diff >= 0 ? '+' : ''}${formatHours(diff)}h</strong></div>
    `;
  }

  function persistRemembered() {
    monthData.lastBulkAdjust = { fromDate: normalizedFromDate(), percent: parseFloat(slider.value) };
    saveState();
  }

  slider.addEventListener('input', refreshPreview);
  slider.addEventListener('change', persistRemembered);
  fromInput.addEventListener('change', () => { persistRemembered(); refreshPreview(); });
  refreshPreview();

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const resetBtn = document.createElement('button');
  resetBtn.className = 'ghost-btn';
  resetBtn.style.color = 'var(--ink)';
  resetBtn.style.borderColor = 'var(--border-strong)';
  resetBtn.style.marginRight = 'auto';
  resetBtn.textContent = 'Reset';
  resetBtn.addEventListener('click', () => {
    slider.value = '100';
    fromInput.value = defaultFromDate;
    persistRemembered();
    refreshPreview();
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'ghost-btn';
  cancelBtn.style.color = 'var(--ink)';
  cancelBtn.style.borderColor = 'var(--border-strong)';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', closeModal);
  const applyBtn = document.createElement('button');
  applyBtn.className = 'primary-btn';
  applyBtn.textContent = 'Apply';
  applyBtn.addEventListener('click', () => {
    persistRemembered();
    applyBulkAdjust(normalizedFromDate(), parseFloat(slider.value));
  });
  actions.appendChild(resetBtn);
  actions.appendChild(cancelBtn);
  actions.appendChild(applyBtn);
  card.appendChild(actions);

  mountModal(card);
}

function applyBulkAdjust(fromDateStr, percent) {
  pushUndo(`Effort ${formatPercent(percent)}`);
  const monthKey = getCurrentMonthKey();
  const weeks = buildCalendarWeeks(currentYear, currentMonth);
  const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
  let affectedDays = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateObj = new Date(currentYear, currentMonth, day);
    const dateStr = dateKeyFromDate(dateObj);
    if (dateStr < fromDateStr || isWeekend(dateObj)) continue;
    const weekNum = getWeekNumberForDate(dateObj, weeks);
    let dayHadEligibleResource = false;

    state.resourceList.forEach(resource => {
      if (!isResourceEligibleForBulkAdjust(monthKey, resource, dateStr, weekNum)) return;
      dayHadEligibleResource = true;
      const override = getResourceOverride(monthKey, resource.id);
      const billingType = resolveBillingType(monthKey, resource.id, dateStr, weekNum);
      const base = baseHoursFor(billingType);
      const delta = roundToQuarter(base * (percent - 100) / 100);
      if (delta === 0) delete override.dayAdjustments[dateStr];
      else override.dayAdjustments[dateStr] = delta;
    });

    if (dayHadEligibleResource) affectedDays++;
  }

  saveState();
  closeModal();
  renderAll();
  showToast(`Effort set to ${formatPercent(percent)} for ${affectedDays} working day(s)`, UNDO_TOAST);
}

document.getElementById('bulkAdjustBtn').addEventListener('click', openBulkAdjustModal);

/* =========================================================
   RENDER: LEAVES & HOLIDAYS TAB
   ========================================================= */

let selectedLeaveColor = LEAVE_COLORS[0];

function renderLeaveColorPicker() {
  const wrap = document.getElementById('leaveColorPicker');
  wrap.innerHTML = '';
  LEAVE_COLORS.forEach(color => {
    const swatch = document.createElement('button');
    swatch.type = 'button'; // inside a form, a bare <button> would submit it
    swatch.className = 'color-swatch' + (color === selectedLeaveColor ? ' selected' : '');
    swatch.style.background = color;
    swatch.setAttribute('aria-label', `Tag colour ${color}`);
    swatch.setAttribute('aria-pressed', color === selectedLeaveColor ? 'true' : 'false');
    swatch.addEventListener('click', () => {
      selectedLeaveColor = color;
      renderLeaveColorPicker();
    });
    wrap.appendChild(swatch);
  });
}

function renderLeavesTab() {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);

  const resourceSelect = document.getElementById('leaveResourceSelect');
  const activeResourceList = state.resourceList.filter(r => isResourceActiveInMonth(r, currentYear, currentMonth));
  resourceSelect.innerHTML = activeResourceList.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');

  renderLeaveColorPicker();

  const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
  const defaultDate = dateKeyFromParts(currentYear, currentMonth, 1);
  // Leave dates are deliberately unbounded — a holiday spanning a month end is common, and
  // the range used to be clamped to the viewed month, silently discarding the rest of it.
  document.getElementById('holidayDate').min = defaultDate;
  document.getElementById('holidayDate').max = dateKeyFromParts(currentYear, currentMonth, daysInMonth);

  // Leave list
  const leaveListEl = document.getElementById('leaveList');
  leaveListEl.innerHTML = '';
  const leaveRows = [];
  Object.keys(monthData.leaves).sort().forEach(dateStr => {
    Object.keys(monthData.leaves[dateStr]).forEach(resourceId => {
      const resource = state.resourceList.find(r => r.id === resourceId);
      if (!resource || !isResourceActiveInMonth(resource, currentYear, currentMonth)) return;
      leaveRows.push({ dateStr, resourceId, resourceName: resource.name, entry: monthData.leaves[dateStr][resourceId] });
    });
  });
  document.getElementById('leaveEmptyState').hidden = leaveRows.length > 0;
  leaveRows.forEach(row => {
    const rowEl = document.createElement('div');
    rowEl.className = 'tag-row';
    rowEl.innerHTML = `
      <span class="tag-color-chip" style="background:${safeColor(row.entry.color, LEAVE_COLORS[0])}"></span>
      <span class="tag-date">${row.dateStr.slice(5)}</span>
      <span class="tag-meta"><strong>${escapeHtml(row.resourceName)}</strong><span>${escapeHtml(row.entry.label)}</span></span>
    `;
    const removeBtn = document.createElement('button');
    removeBtn.className = 'danger-btn';
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove ${row.resourceName}'s leave on ${row.dateStr}`);
    removeBtn.addEventListener('click', () => {
      pushUndo(`Remove leave for ${row.resourceName}`);
      delete monthData.leaves[row.dateStr][row.resourceId];
      if (Object.keys(monthData.leaves[row.dateStr]).length === 0) delete monthData.leaves[row.dateStr];
      saveState();
      renderLeavesTab();
      renderCalendarTab();
      renderCalcTab();
    });
    rowEl.appendChild(removeBtn);
    leaveListEl.appendChild(rowEl);
  });

  // Holiday list
  const holidayListEl = document.getElementById('holidayList');
  holidayListEl.innerHTML = '';
  const holidayDates = Object.keys(monthData.holidays).sort();
  document.getElementById('holidayEmptyState').hidden = holidayDates.length > 0;
  holidayDates.forEach(dateStr => {
    const holiday = monthData.holidays[dateStr];
    const rowEl = document.createElement('div');
    rowEl.className = 'tag-row';
    rowEl.innerHTML = `
      <span class="tag-color-chip" style="background:var(--holiday)"></span>
      <span class="tag-date">${dateStr.slice(5)}</span>
      <span class="tag-meta"><strong>${escapeHtml(holiday.label)}</strong></span>
    `;
    const removeBtn = document.createElement('button');
    removeBtn.className = 'danger-btn';
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove holiday ${holiday.label}`);
    removeBtn.addEventListener('click', () => {
      pushUndo(`Remove holiday ${holiday.label}`);
      delete monthData.holidays[dateStr];
      saveState();
      renderLeavesTab();
      renderCalendarTab();
      renderCalcTab();
    });
    rowEl.appendChild(removeBtn);
    holidayListEl.appendChild(rowEl);
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

document.getElementById('addLeaveForm').addEventListener('submit', e => {
  e.preventDefault();
  const resourceId = document.getElementById('leaveResourceSelect').value;
  const startStr = document.getElementById('leaveStartDate').value;
  const endStr = document.getElementById('leaveEndDate').value;
  const label = document.getElementById('leaveLabel').value.trim() || 'Leave';
  if (!resourceId || !startStr || !endStr) return;

  // Noon, not midnight: where DST starts at midnight the cursor used to land on 01:00 and
  // fail the final `cursor <= end` check, dropping the last day of the leave.
  const start = new Date(startStr + 'T12:00:00');
  const end = new Date(endStr + 'T12:00:00');
  if (end < start) { showToast('End date must be on or after start date'); return; }
  if ((end - start) / 86400000 > 366) { showToast('Pick a range of a year or less'); return; }

  pushUndo('Add leave');
  let addedCount = 0;
  let outsideThisMonthCount = 0;
  const cursor = new Date(start);
  while (cursor <= end) {
    if (!isWeekend(cursor)) {
      // A range can cross a month boundary, so each day is written into its own month bucket.
      const monthData = getMonthData(getMonthKey(cursor.getFullYear(), cursor.getMonth()));
      const dateStr = dateKeyFromDate(cursor);
      if (!monthData.leaves[dateStr]) monthData.leaves[dateStr] = {};
      monthData.leaves[dateStr][resourceId] = { label, color: selectedLeaveColor };
      addedCount++;
      if (cursor.getMonth() !== currentMonth || cursor.getFullYear() !== currentYear) outsideThisMonthCount++;
    }
    cursor.setDate(cursor.getDate() + 1);
  }

  saveState();
  e.target.reset();
  renderLeavesTab();
  renderCalendarTab();
  renderCalcTab();
  if (!addedCount) showToast('No working days in that range');
  else if (outsideThisMonthCount) showToast(`Leave added for ${addedCount} working day(s), ${outsideThisMonthCount} in other months`);
  else showToast(`Leave added for ${addedCount} working day(s)`);
});

document.getElementById('addHolidayForm').addEventListener('submit', e => {
  e.preventDefault();
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const dateStr = document.getElementById('holidayDate').value;
  const label = document.getElementById('holidayLabel').value.trim() || 'Holiday';
  if (!dateStr) return;
  pushUndo(`Add holiday ${label}`);
  monthData.holidays[dateStr] = { label };
  saveState();
  e.target.reset();
  renderLeavesTab();
  renderCalendarTab();
  renderCalcTab();
  showToast('Holiday added');
});

/* =========================================================
   RENDER: CALCULATIONS TAB (team dashboard)
   ========================================================= */

let calcPeriod = 'month';                     // 'month' | 'mtd' | 'rest' | 'w<N>'
let peopleSort = { key: 'billable', dir: -1 };
let dayView = 'person';                       // 'person' | 'day'

const ICON_PATHS = {
  sliders: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
  chevUp: '<path d="m18 15-6-6-6 6"/>',
  chevDown: '<path d="m6 9 6 6 6-6"/>',
  chevs: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'
};

function svgIcon(name, cls = 'i') {
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICON_PATHS[name] || ''}</svg>`;
}

/** escapeHtml leaves quotes alone, which is fine for text but not inside an attribute value. */
function escapeAttr(str) {
  return escapeHtml(String(str)).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatAvg(value) {
  return String(Math.round((Number(value) || 0) * 10) / 10);
}

/** Signed hours with a real minus sign, for display only (CSV keeps plain numbers). */
function formatSigned(value) {
  const n = roundToQuarter(value);
  return (n >= 0 ? '+' : '−') + formatHours(Math.abs(n));
}

function sumValues(obj) {
  return roundToQuarter(Object.values(obj || {}).reduce((sum, v) => sum + v, 0));
}

function inRange(dateStr, range) {
  return !range || (dateStr >= range.start && dateStr <= range.end);
}

/* ---- Aggregation ---- */

/** One computeResourceDay result per active resource per in-month day, computed once per render. */
function buildDayMatrix(capacity) {
  const resources = state.resourceList.filter(r => isResourceActiveInMonth(r, currentYear, currentMonth));
  const rows = resources.map(resource => ({
    resource,
    cells: capacity.orderedDates.map(day => {
      const result = computeResourceDay(capacity.monthKey, resource.id, day.dateObj, day.weekNum);
      if (result.status === 'leave') {
        // What the leave cost: the billing day they would otherwise have had. Weekend leave costs nothing.
        result.leaveBase = day.isWeekend ? 0
          : baseHoursFor(resolveBillingType(capacity.monthKey, resource.id, day.dateStr, day.weekNum));
      }
      return result;
    })
  }));
  return { resources, rows, byId: new Map(rows.map(row => [row.resource.id, row])) };
}

function emptyStats() {
  return {
    assignedDays: 0, availableDays: 0, holidayDays: 0, workedDays: 0, fullDays: 0, partialDays: 0,
    leaveDays: 0, leaveHours: 0, unbillableDays: 0, otDays: 0, otHours: 0, weekdayHours: 0,
    billableHours: 0, fineTuneNet: 0, leaveGroups: new Map()
  };
}

/**
 * Per-person rollup over the month, or over `range` ({ start, end } date keys) when given.
 * Day counts are weekdays only — weekends are nobody's leave or available day — and
 * "available" means assigned and not a public holiday.
 */
function summarizeRow(row, capacity, range) {
  const s = emptyStats();
  capacity.orderedDates.forEach((day, i) => {
    if (!inRange(day.dateStr, range)) return;
    const r = row.cells[i];
    s.billableHours += r.hours;
    if (r.status === 'working') s.fineTuneNet += r.adjustment || 0;
    if (day.isWeekend) {
      if (r.status === 'working' && r.hours > 0) { s.otDays++; s.otHours += r.hours; }
      return;
    }
    if (r.status === 'unassigned') return;
    s.assignedDays++;
    if (r.status === 'holiday') { s.holidayDays++; return; }
    s.availableDays++;
    if (r.status === 'unbillable') { s.unbillableDays++; return; }
    if (r.status === 'leave') {
      s.leaveDays++;
      s.leaveHours += r.leaveBase || 0;
      const label = r.label || 'Leave';
      if (!s.leaveGroups.has(label)) s.leaveGroups.set(label, { label, color: safeColor(r.color, LEAVE_COLORS[0]), dates: [] });
      s.leaveGroups.get(label).dates.push(day.dateObj);
      return;
    }
    s.weekdayHours += r.hours;
    if (r.hours > 0) s.workedDays++;
    if (r.billingType === 'full') s.fullDays++;
    else s.partialDays++;
  });
  return finalizeStats(s);
}

function finalizeStats(s) {
  ['leaveHours', 'otHours', 'weekdayHours', 'billableHours', 'fineTuneNet'].forEach(key => { s[key] = roundToQuarter(s[key]); });
  s.maxHours = roundToQuarter(s.availableDays * fullDayHours());
  s.nominalHours = roundToQuarter(s.assignedDays * fullDayHours());
  s.utilization = s.maxHours > 0 ? s.billableHours / s.maxHours : null;
  const daysWorked = s.workedDays + s.otDays;
  s.avgPerDay = daysWorked ? s.billableHours / daysWorked : 0;
  return s;
}

function sumStats(list) {
  const total = emptyStats();
  list.forEach(s => {
    Object.keys(total).forEach(key => { if (typeof total[key] === 'number') total[key] += s[key]; });
  });
  return finalizeStats(total);
}

/** Per-day team view: who's working, who's on leave, and the billing that leave cost. */
function summarizeDays(matrix, capacity) {
  return capacity.orderedDates.map((day, i) => {
    const info = { day, total: day.total, working: 0, onLeave: [], leaveHours: 0 };
    matrix.rows.forEach(row => {
      const r = row.cells[i];
      if (r.status === 'working' && r.hours > 0) info.working++;
      else if (r.status === 'leave') {
        info.onLeave.push({ resource: row.resource, label: r.label || 'Leave', color: safeColor(r.color, LEAVE_COLORS[0]) });
        info.leaveHours += r.leaveBase || 0;
      }
    });
    info.leaveHours = roundToQuarter(info.leaveHours);
    return info;
  });
}

/**
 * Cumulative planned hours against a straight-line target pace that only advances on
 * working days (weekdays that aren't public holidays), plus where "today" sits in it.
 */
function computePace(capacity, targetTotal) {
  const avgTarget = capacity.workingDayCount > 0 ? targetTotal / capacity.workingDayCount : 0;
  const todayStr = dateKeyFromDate(today);
  let cumPlanned = 0;
  let cumTarget = 0;
  const points = capacity.orderedDates.map(day => {
    cumPlanned += day.total;
    if (!day.isWeekend && !day.isHoliday) cumTarget += avgTarget;
    return { day, cumPlanned: roundToQuarter(cumPlanned), cumTarget: roundToQuarter(cumTarget) };
  });
  const first = capacity.orderedDates[0].dateStr;
  const last = capacity.orderedDates[capacity.orderedDates.length - 1].dateStr;
  const status = todayStr < first ? 'future' : (todayStr > last ? 'past' : 'current');

  let toDate = null;
  if (status === 'current') {
    const idx = points.findIndex(p => p.day.dateStr === todayStr);
    const point = points[idx];
    const remainingWorking = capacity.orderedDates
      .filter(d => d.dateStr > todayStr && !d.isWeekend && !d.isHoliday).length;
    toDate = {
      idx,
      planned: point.cumPlanned,
      target: point.cumTarget,
      remainingWorking,
      plannedRest: roundToQuarter(capacity.grandTotal - point.cumPlanned)
    };
  }
  return { avgTarget, points, status, toDate, todayStr };
}

function getPeriodOptions(capacity, pace) {
  const dates = capacity.orderedDates;
  const first = dates[0].dateStr;
  const last = dates[dates.length - 1].dateStr;
  const options = [{ value: 'month', label: 'Whole month', start: first, end: last }];
  if (pace.status === 'current') {
    options.push({ value: 'mtd', label: `Month to date (through ${formatShortDate(today)})`, start: first, end: pace.todayStr });
    if (pace.todayStr < last) {
      const next = new Date(today);
      next.setDate(next.getDate() + 1);
      options.push({ value: 'rest', label: `Rest of month (from ${formatShortDate(next)})`, start: dateKeyFromDate(next), end: last });
    }
  }
  capacity.weeks.forEach((week, idx) => {
    const inMonth = week.filter(d => d.getMonth() === currentMonth);
    if (!inMonth.length) return;
    options.push({
      value: `w${idx + 1}`,
      label: `Week ${idx + 1} · ${formatShortDate(inMonth[0])} – ${formatShortDate(inMonth[inMonth.length - 1])}`,
      start: dateKeyFromDate(inMonth[0]),
      end: dateKeyFromDate(inMonth[inMonth.length - 1])
    });
  });
  return options;
}

/** The date range the People table and day views are showing, for pre-filling the amend dialog. */
function currentPeriodRange() {
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const pace = computePace(capacity, 0);
  return getPeriodOptions(capacity, pace).find(p => p.value === calcPeriod) || null;
}

/* ---- Focus survives re-rendering ----
   The dashboard re-renders from scratch on every change; without this, editing a person's
   target and pressing Tab dumped keyboard focus back to <body>. */

const FOCUS_KEY_ATTRS = ['data-target-id', 'data-sort', 'data-amend', 'data-date', 'data-view', 'data-focus-key'];

/** A selector that finds "the same" control again after its container is re-rendered. */
function focusSelectorFor(el) {
  if (!el || el === document.body || !el.closest || !document.contains(el)) return null;
  if (el.id) return `#${CSS.escape(el.id)}`;
  const attr = FOCUS_KEY_ATTRS.find(a => el.hasAttribute(a));
  if (!attr) return null;
  const container = el.parentElement && el.parentElement.closest('[id]');
  const cls = el.classList[0] ? `.${CSS.escape(el.classList[0])}` : '';
  return `${container ? `#${CSS.escape(container.id)} ` : ''}${cls}[${attr}="${CSS.escape(el.getAttribute(attr))}"]`;
}

function captureFocusKey() {
  return focusSelectorFor(document.activeElement);
}

function restoreFocus(selector) {
  if (!selector || (document.activeElement && document.activeElement !== document.body)) return;
  const el = document.querySelector(selector);
  if (el) el.focus();
}

/* ---- Render ---- */

function renderCalcTab() {
  const focusKey = captureFocusKey();
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  const days = summarizeDays(matrix, capacity);

  const baseInput = document.getElementById('baseTargetInput');
  const additionalInput = document.getElementById('additionalTargetInput');
  // Don't rewrite a field the user is typing in — it used to fight the caret and made the
  // field impossible to clear before entering a new number.
  if (document.activeElement !== baseInput) baseInput.value = monthData.target.baseHours;
  if (document.activeElement !== additionalInput) additionalInput.value = monthData.target.additionalHours;

  const targetTotal = getTargetTotal(monthData);
  const targetRounded = roundTarget(targetTotal);
  document.getElementById('targetTotalReadout').textContent = formatHours(targetTotal);
  document.getElementById('targetRoundingLabel').textContent = `to nearest ${getSettings().targetRoundingStep}h`;
  document.getElementById('targetRoundedReadout').textContent = formatHours(targetRounded);

  const pace = computePace(capacity, targetTotal);
  const monthStats = new Map(matrix.rows.map(row => [row.resource.id, summarizeRow(row, capacity, null)]));
  const team = sumStats(Array.from(monthStats.values()));

  const periods = getPeriodOptions(capacity, pace);
  if (!periods.some(p => p.value === calcPeriod)) calcPeriod = 'month';
  const period = periods.find(p => p.value === calcPeriod);
  const periodSelect = document.getElementById('periodSelect');
  periodSelect.innerHTML = periods.map(p => `<option value="${p.value}">${escapeHtml(p.label)}</option>`).join('');
  periodSelect.value = calcPeriod;

  const ctx = {
    monthKey, monthData, capacity, matrix, days, pace, team, monthStats, targetTotal, targetRounded,
    period, range: calcPeriod === 'month' ? null : period
  };
  renderKpis(ctx);
  renderCapacityBreakdown(ctx);
  renderDailyHoursChart(ctx);
  renderBurnupChart(ctx);
  renderPeopleTable(ctx);
  renderDayViews(ctx);
  renderWeeklyMatrix(ctx);
  restoreFocus(focusKey);
}

function meterHtml(value, goal, label) {
  const width = Math.max(0, Math.min(100, value * 100));
  const goalMark = goal != null ? `<i class="meter-goal" style="left:${Math.min(100, goal * 100)}%"></i>` : '';
  return `<div class="meter${value >= 1 ? ' is-full' : ''}"><span style="width:${width}%"></span>${goalMark}</div>`
    + (label ? `<div class="meter-label">${escapeHtml(label)}</div>` : '');
}

function renderKpis({ monthKey, capacity, matrix, pace, team, monthStats, targetTotal, targetRounded }) {
  const grand = capacity.grandTotal;
  const surplus = roundToQuarter(grand - targetTotal);
  const surplusRounded = roundToQuarter(grand - targetRounded);
  const attain = targetTotal > 0 ? grand / targetTotal : null;
  const goal = getSettings().utilizationGoal;
  const util = team.utilization;
  const peopleOnLeave = Array.from(monthStats.values()).filter(s => s.leaveDays > 0).length;
  const unbillablePeople = matrix.resources.filter(r => getResourceOverride(monthKey, r.id).unbillableMonth).length;
  const avgPerDay = capacity.workingDayCount ? team.weekdayHours / capacity.workingDayCount : 0;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  const cards = [
    {
      label: 'Planned billable hours', value: formatHours(grand), unit: 'h', accent: 'var(--brand)',
      meter: attain, meterLabel: attain == null ? 'No target set' : `${Math.round(attain * 100)}% of target`,
      sub: `Target ${formatHours(targetTotal)}h · rounded ${formatHours(targetRounded)}h`
    },
    {
      label: 'Gap to target', value: formatSigned(surplus), unit: 'h', tone: surplus >= 0 ? 'pos' : 'neg',
      pill: surplus >= 0 ? { text: 'On target', tone: 'pos' } : { text: 'Short', tone: 'neg' },
      sub: `Vs. rounded target: ${formatSigned(surplusRounded)}h`
    },
    {
      label: 'Team utilization', value: util == null ? '—' : String(Math.round(util * 100)), unit: util == null ? '' : '%',
      accent: 'var(--full)', meter: util, meterGoal: goal / 100,
      pill: util == null ? null : (util * 100 >= goal ? { text: `Goal ${goal}% met`, tone: 'pos' } : { text: `Goal ${goal}%`, tone: 'warn' }),
      sub: `${formatHours(team.billableHours)}h of ${formatHours(team.maxHours)}h available`
    },
    {
      label: 'Leave taken', value: String(team.leaveDays), unit: team.leaveDays === 1 ? 'day' : 'days', accent: 'var(--leave)',
      sub: `${formatHours(team.leaveHours)}h of billing lost · ${plural(peopleOnLeave, 'person', 'people')}`
    },
    {
      label: 'Avg team hours / working day', value: formatAvg(avgPerDay), unit: 'h',
      sub: `Target pace ${formatAvg(pace.avgTarget)}h/day over ${plural(capacity.workingDayCount, 'day', 'days')}`
    }
  ];

  if (pace.status === 'current') {
    const t = pace.toDate;
    const diff = roundToQuarter(t.planned - t.target);
    const needPerDay = t.remainingWorking ? Math.max(0, targetTotal - t.planned) / t.remainingWorking : 0;
    const planPerDay = t.remainingWorking ? t.plannedRest / t.remainingWorking : 0;
    cards.push({
      label: `Planned to date · ${formatShortDate(today)}`, value: formatHours(t.planned), unit: 'h',
      pill: { text: `${formatSigned(diff)}h vs pace`, tone: diff >= 0 ? 'pos' : 'neg' },
      sub: t.remainingWorking
        ? `Rest of month needs ${formatAvg(needPerDay)}h/day; planned ${formatAvg(planPerDay)}h/day`
        : 'No working days left this month'
    });
  } else if (pace.status === 'past') {
    cards.push({
      label: 'Month status', value: 'Closed',
      pill: surplus >= 0 ? { text: 'Target met', tone: 'pos' } : { text: 'Target missed', tone: 'neg' },
      sub: `${formatHours(grand)}h planned across the month`
    });
  } else {
    const daysUntil = Math.round((capacity.orderedDates[0].dateObj - today) / 86400000);
    cards.push({
      label: 'Month status', value: 'Upcoming', pill: { text: 'Plan only', tone: 'neutral' },
      sub: `Starts in ${plural(daysUntil, 'day', 'days')}`
    });
  }

  cards.push({
    label: 'Calendar', value: String(capacity.workingDayCount), unit: 'working days',
    sub: `${plural(capacity.holidayCount, 'public holiday', 'public holidays')} · ${formatHours(team.otHours)}h weekend overtime`
  });

  if (hasRates()) {
    let value = 0;
    let unpriced = 0;
    monthStats.forEach((s, id) => {
      const rate = getRate(id);
      if (rate == null) unpriced++;
      else value += s.billableHours * rate;
    });
    cards.push({
      label: 'Billable value', value: formatMoney(value), accent: 'var(--brand-2)',
      sub: grand > 0 ? `Avg ${formatMoney(value / grand)}/h${unpriced ? ` · ${unpriced} without a rate` : ''}` : 'No hours planned'
    });
  } else {
    cards.push({
      label: 'Team', value: String(matrix.resources.length), unit: matrix.resources.length === 1 ? 'person' : 'people',
      sub: `${unbillablePeople} unbillable this month · ${plural(team.unbillableDays, 'unbillable person-day', 'unbillable person-days')}`
    });
  }

  document.getElementById('summaryCards').innerHTML = cards.map(c => `
    <div class="kpi${c.tone ? ' tone-' + c.tone : ''}"${c.accent ? ` style="--kpi-accent:${c.accent}"` : ''}>
      <div class="kpi-label"><span>${escapeHtml(c.label)}</span>${c.pill ? `<span class="pill pill-${c.pill.tone}">${escapeHtml(c.pill.text)}</span>` : ''}</div>
      <div class="kpi-value">${escapeHtml(c.value)}${c.unit ? `<small>${escapeHtml(c.unit)}</small>` : ''}</div>
      ${c.meter != null ? meterHtml(c.meter, c.meterGoal, c.meterLabel) : ''}
      <div class="kpi-sub">${escapeHtml(c.sub)}</div>
    </div>`).join('');
}

/** One stacked bar: every assigned weekday's full-day hours, split by what happened to them. */
function renderCapacityBreakdown({ team }) {
  const full = fullDayHours();
  const holidayHours = roundToQuarter(team.holidayDays * full);
  const unbillableHours = roundToQuarter(team.unbillableDays * full);
  const reduced = roundToQuarter(team.nominalHours - team.weekdayHours - team.leaveHours - holidayHours - unbillableHours);
  const segments = [
    { label: 'Billable (weekdays)', value: team.weekdayHours, bg: 'var(--full)' },
    { label: 'Leave', value: team.leaveHours, bg: 'var(--leave)' },
    { label: 'Public holidays', value: holidayHours, bg: 'var(--holiday)' },
    { label: 'Unbillable', value: unbillableHours, bg: 'repeating-linear-gradient(135deg, var(--ink-faint) 0 3px, var(--surface-sunken) 3px 6px)' },
    { label: 'Partial days & fine-tunes', value: Math.max(0, reduced), bg: 'var(--partial)' }
  ];
  const sum = segments.reduce((a, seg) => a + seg.value, 0);
  const pct = v => (sum > 0 ? Math.round((v / sum) * 1000) / 10 : 0);

  document.getElementById('capacityMeta').textContent = team.assignedDays
    ? `${formatHours(team.nominalHours)}h nominal · ${team.assignedDays} person-days × ${formatHours(full)}h`
    : '';

  const bar = document.getElementById('capacityBar');
  bar.innerHTML = segments.filter(seg => seg.value > 0).map(seg =>
    `<div class="cap-seg" style="flex-grow:${seg.value};background:${seg.bg}" title="${escapeAttr(`${seg.label}: ${formatHours(seg.value)}h (${pct(seg.value)}%)`)}"></div>`).join('');
  bar.setAttribute('aria-label', sum > 0
    ? 'Capacity breakdown: ' + segments.map(seg => `${seg.label} ${formatHours(seg.value)} hours`).join(', ')
    : 'No capacity this month');

  const extras = [];
  if (reduced < 0) extras.push(`<span class="cap-extra">+${formatHours(-reduced)}h from fine-tunes above a full day</span>`);
  if (team.otHours > 0) extras.push(`<span class="cap-extra">+${formatHours(team.otHours)}h weekend overtime</span>`);

  document.getElementById('capacityLegend').innerHTML = sum > 0
    ? segments.map(seg => `
      <span class="cap-legend-item"><i class="swatch" style="background:${seg.bg}"></i>${seg.label}
        <strong>${formatHours(seg.value)}h</strong><span class="muted">${pct(seg.value)}%</span></span>`).join('') + extras.join('')
    : '<span class="muted">No one is assigned this month.</span>';
}

/** Rounds a tick step to 1/2/2.5/5 × 10^n so axis labels stay readable. */
function niceStep(max, ticks = 5) {
  const raw = max / ticks || 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return nice * mag;
}

/** Stacked bars of hours per person per day, leave cost hatched on top, average target line across. */
function renderDailyHoursChart({ capacity, matrix, days, pace }) {
  const container = document.getElementById('dailyHoursChart');
  const legend = document.getElementById('dailyLegend');
  legend.innerHTML = matrix.resources.map(r =>
    `<span><i class="swatch" style="background:${getResourceColor(r.id)}"></i>${escapeHtml(r.name)}</span>`).join('')
    + '<span><i class="swatch swatch-hatch"></i>Leave (lost)</span><span><i class="swatch-line"></i>Target pace / day</span>';
  if (!matrix.rows.length) {
    container.innerHTML = '<p class="chart-empty">No one is assigned this month.</p>';
    return;
  }

  const W = 760, H = 250, padL = 36, padR = 8, padT = 12, padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const peak = Math.max(...days.map(d => d.total + d.leaveHours), pace.avgTarget, fullDayHours());
  const step = niceStep(peak);
  const yMax = Math.ceil(peak / step) * step;
  const y = v => padT + plotH - (v / yMax) * plotH;
  const slot = plotW / days.length;
  const barW = Math.max(2, slot * 0.7);

  let out = `<defs><pattern id="leaveHatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <rect width="5" height="5" style="fill:var(--leave-tint)"/><line x1="0" y1="0" x2="0" y2="5" style="stroke:var(--leave);stroke-width:2.5"/></pattern></defs>`;

  days.forEach((d, i) => {
    if (!d.day.isHoliday && !d.day.isWeekend) return;
    out += `<rect x="${(padL + i * slot).toFixed(1)}" y="${padT}" width="${slot.toFixed(1)}" height="${plotH}" style="fill:var(${d.day.isHoliday ? '--holiday-tint' : '--surface-sunken'})"/>`;
  });
  for (let v = 0; v <= yMax + 1e-9; v += step) {
    out += `<line x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" style="stroke:var(--border)"/>`
      + `<text x="${padL - 6}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end" class="ax">${formatHours(v)}</text>`;
  }

  days.forEach((d, i) => {
    const x = padL + i * slot + (slot - barW) / 2;
    const dateLabel = formatShortDate(d.day.dateObj);
    let stacked = 0;
    matrix.rows.forEach(row => {
      const r = row.cells[i];
      if (r.hours <= 0) return;
      const top = y(stacked + r.hours);
      out += `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${(y(stacked) - top).toFixed(1)}" style="fill:${getResourceColor(row.resource.id)}"><title>${escapeHtml(row.resource.name)} — ${dateLabel}: ${formatHours(r.hours)}h</title></rect>`;
      stacked += r.hours;
    });
    if (d.leaveHours > 0) {
      const top = y(stacked + d.leaveHours);
      const names = d.onLeave.map(l => l.resource.name).join(', ');
      out += `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${(y(stacked) - top).toFixed(1)}" fill="url(#leaveHatch)"><title>${escapeHtml(names)} on leave — ${dateLabel}: ${formatHours(d.leaveHours)}h lost</title></rect>`;
    }
    const isToday = d.day.dateStr === pace.todayStr;
    if (days.length <= 16 || i % 2 === 0 || isToday) {
      const cls = isToday ? 'ax ax-today' : (d.day.isWeekend ? 'ax ax-faint' : 'ax');
      out += `<text x="${(padL + i * slot + slot / 2).toFixed(1)}" y="${H - 10}" text-anchor="middle" class="${cls}">${d.day.dateObj.getDate()}</text>`;
    }
  });

  if (pace.avgTarget > 0) {
    const refY = y(pace.avgTarget).toFixed(1);
    out += `<line x1="${padL}" x2="${W - padR}" y1="${refY}" y2="${refY}" style="stroke:var(--leave);stroke-width:1.5;stroke-dasharray:5 4"/>`
      + `<text x="${W - padR}" y="${(y(pace.avgTarget) - 6).toFixed(1)}" text-anchor="end" class="ax ax-ref">target ${formatAvg(pace.avgTarget)}h/day</text>`;
  }

  const busiest = days.reduce((best, d) => (d.total > best.total ? d : best), days[0]);
  const aria = `Daily planned hours, ${formatMonthLabel(currentYear, currentMonth)}. Busiest day ${formatShortDate(busiest.day.dateObj)} with ${formatHours(busiest.total)} hours. Use the By day table below for every value.`;
  container.innerHTML = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeAttr(aria)}">${out}</svg>`;
}

/** Burn-up: cumulative planned hours vs. the target pace line, with a marker for today. */
function renderBurnupChart({ capacity, pace, targetTotal }) {
  const container = document.getElementById('burnupChart');
  const W = 380, H = 250, padL = 42, padR = 14, padT = 14, padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const points = pace.points;
  const n = points.length;
  const peak = Math.max(capacity.grandTotal, targetTotal, 1);
  const step = niceStep(peak, 4);
  const yMax = Math.ceil((peak * 1.04) / step) * step;
  const x = i => padL + (n > 1 ? i / (n - 1) : 0) * plotW;
  const y = v => padT + plotH - (v / yMax) * plotH;

  let out = '';
  for (let v = 0; v <= yMax + 1e-9; v += step) {
    out += `<line x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" style="stroke:var(--border)"/>`
      + `<text x="${padL - 6}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end" class="ax">${formatHours(v)}</text>`;
  }

  const plannedLine = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.cumPlanned).toFixed(1)}`).join('');
  const targetLine = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.cumTarget).toFixed(1)}`).join('');
  out += `<path d="${plannedLine}L${x(n - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z" style="fill:var(--brand);opacity:0.10"/>`;
  if (targetTotal > 0) out += `<path d="${targetLine}" style="fill:none;stroke:var(--leave);stroke-width:2;stroke-dasharray:6 4"/>`;
  out += `<path d="${plannedLine}" style="fill:none;stroke:var(--brand);stroke-width:2.5;stroke-linejoin:round"/>`;

  if (pace.status === 'current' && pace.toDate) {
    const tx = x(pace.toDate.idx).toFixed(1);
    out += `<line x1="${tx}" x2="${tx}" y1="${padT}" y2="${padT + plotH}" style="stroke:var(--today-accent);stroke-width:1.5;stroke-dasharray:3 3"/>`
      + `<circle cx="${tx}" cy="${y(pace.toDate.planned).toFixed(1)}" r="4" style="fill:var(--today-accent)"/>`
      + `<text x="${tx}" y="${padT + 9}" text-anchor="${pace.toDate.idx > n * 0.8 ? 'end' : 'start'}" dx="${pace.toDate.idx > n * 0.8 ? -5 : 5}" class="ax ax-today">Today</text>`;
  }

  const last = points[n - 1];
  const plannedY = y(last.cumPlanned);
  const targetY = y(last.cumTarget);
  const close = Math.abs(plannedY - targetY) < 16;
  out += `<circle cx="${x(n - 1).toFixed(1)}" cy="${plannedY.toFixed(1)}" r="3.5" style="fill:var(--brand)"/>`
    + `<text x="${(x(n - 1) - 6).toFixed(1)}" y="${(plannedY - 8).toFixed(1)}" text-anchor="end" class="ax ax-strong">${formatHours(last.cumPlanned)}h planned</text>`;
  if (targetTotal > 0) {
    const labelY = close ? (targetY >= plannedY ? targetY + 16 : targetY - 8) : targetY + (targetY > plannedY ? 16 : -8);
    out += `<text x="${(x(n - 1) - 6).toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="end" class="ax ax-ref">${formatHours(targetTotal)}h target</text>`;
  }

  [0, Math.floor((n - 1) / 2), n - 1].forEach(i => {
    out += `<text x="${x(i).toFixed(1)}" y="${H - 10}" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}" class="ax">${formatShortDate(points[i].day.dateObj)}</text>`;
  });

  const aria = `Cumulative planned hours reach ${formatHours(last.cumPlanned)} against a target of ${formatHours(targetTotal)} by month end.`;
  container.innerHTML = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeAttr(aria)}">${out}</svg>`;
}

/* ---- People table ---- */

const PEOPLE_COLUMNS = [
  { key: 'name', label: 'Person', value: s => s.resource.name.toLowerCase() },
  { key: 'worked', label: 'Days worked', num: true, value: s => s.workedDays, title: 'Weekdays with planned hours, out of available weekdays (assigned, excluding public holidays)' },
  { key: 'leave', label: 'Leave', num: true, value: s => s.leaveDays, title: 'Leave days, and the billing hours they cost' },
  { key: 'unbillable', label: 'Unbillable', num: true, value: s => s.unbillableDays, title: 'Weekdays marked unbillable' },
  { key: 'ot', label: 'Wknd OT', num: true, value: s => s.otHours, title: 'Weekend overtime hours' },
  { key: 'billable', label: 'Billable', num: true, value: s => s.billableHours, title: 'Planned billable hours, weekend overtime included' },
  { key: 'avg', label: 'Avg / day', num: true, value: s => s.avgPerDay, title: 'Billable hours per day actually worked' },
  { key: 'util', label: 'Utilization', value: s => (s.utilization == null ? -1 : s.utilization), title: 'Billable hours ÷ (available weekdays × full-day hours). The tick is the utilization goal from Settings.' },
  { key: 'target', label: 'Target', num: true, value: s => (s.target == null ? -1 : s.target), title: 'Person target for the month. With a shorter period selected, variance uses it pro-rated by available days.' },
  { key: 'variance', label: 'Variance', num: true, value: s => (s.variance == null ? -Infinity : s.variance), title: 'Billable hours minus target' },
  { key: 'share', label: 'Share', num: true, value: s => s.share, title: 'Share of the team\'s billable hours in this period' },
  { key: 'value', label: 'Value', num: true, value: s => (s.value == null ? -1 : s.value), ratesOnly: true, title: 'Billable hours × hourly rate (Settings)' },
  { key: 'actions', label: 'Actions', sortable: false }
];

function describeBillingDefault(monthKey, resource) {
  const override = getResourceOverride(monthKey, resource.id);
  let text = override.unbillableMonth ? 'Unbillable this month'
    : override.month === 'partial' ? `Partial ${formatHours(partialDayHours())}h default` : `Full ${formatHours(fullDayHours())}h default`;
  const monthStart = dateKeyFromParts(currentYear, currentMonth, 1);
  const monthEnd = dateKeyFromParts(currentYear, currentMonth, new Date(currentYear, currentMonth + 1, 0).getDate());
  if (resource.startDate && resource.startDate > monthStart) text += ` · from ${formatShortDate(new Date(resource.startDate + 'T00:00:00'))}`;
  if (resource.endDate && resource.endDate < monthEnd) text += ` · until ${formatShortDate(new Date(resource.endDate + 'T00:00:00'))}`;
  return text;
}

function renderPeopleTable({ monthKey, monthData, capacity, matrix, monthStats, range, period, targetTotal }) {
  const table = document.getElementById('peopleTable');
  const targets = getResourceTargets(monthData);
  const showValue = hasRates();
  const goal = getSettings().utilizationGoal;
  const cols = PEOPLE_COLUMNS.filter(c => !c.ratesOnly || showValue);

  const stats = matrix.rows.map(row => {
    const id = row.resource.id;
    const month = monthStats.get(id);
    const s = range ? summarizeRow(row, capacity, range) : Object.assign({}, month);
    const target = typeof targets[id] === 'number' ? targets[id] : null;
    s.resource = row.resource;
    s.target = target;
    // Pro-rated to quarter hours so the variance reads "-34h", not "-34.091h".
    s.periodTarget = target == null ? null
      : (range ? (month.availableDays ? Math.round((target * s.availableDays / month.availableDays) * 4) / 4 : 0) : target);
    s.variance = s.periodTarget == null ? null : roundToQuarter(s.billableHours - s.periodTarget);
    const rate = getRate(id);
    s.value = rate == null ? null : s.billableHours * rate;
    return s;
  });
  const teamBillable = stats.reduce((a, s) => a + s.billableHours, 0);
  stats.forEach(s => { s.share = teamBillable > 0 ? s.billableHours / teamBillable : 0; });

  const sortCol = cols.find(c => c.key === peopleSort.key && c.sortable !== false) || cols[0];
  stats.sort((a, b) => {
    const va = sortCol.value(a);
    const vb = sortCol.value(b);
    const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return (cmp * peopleSort.dir) || a.resource.name.localeCompare(b.resource.name);
  });

  const empty = !stats.length;
  table.hidden = empty;
  document.getElementById('peopleEmptyState').hidden = !empty;

  const allocated = roundToQuarter(Object.keys(targets)
    .filter(id => matrix.byId.has(id)).reduce((a, id) => a + targets[id], 0));
  const allocChip = document.getElementById('targetAllocation');
  const hasTargets = stats.some(s => s.target != null);
  allocChip.textContent = hasTargets ? `Allocated ${formatHours(allocated)} of ${formatHours(targetTotal)}h` : 'No person targets';
  allocChip.classList.toggle('is-off', hasTargets && Math.abs(allocated - targetTotal) >= 0.25);
  allocChip.title = hasTargets && Math.abs(allocated - targetTotal) >= 0.25
    ? `Person targets add up to ${formatHours(allocated)}h; the month target is ${formatHours(targetTotal)}h`
    : '';

  document.getElementById('periodHint').textContent = range
    ? `Showing ${period.label}. Days, leave, utilization and share cover these dates only; variance uses each target pro-rated by available days.`
    : 'Showing the whole month. Pick a week, month to date or rest of month to zoom in. Click a column to sort.';

  if (empty) return;

  table.querySelector('thead').innerHTML = `<tr>${cols.map(c => {
    if (c.sortable === false) return `<th><span class="sr-only">${c.label}</span></th>`;
    const active = sortCol.key === c.key;
    const ariaSort = active ? (peopleSort.dir === 1 ? 'ascending' : 'descending') : 'none';
    const iconName = active ? (peopleSort.dir === 1 ? 'chevUp' : 'chevDown') : 'chevs';
    return `<th class="${c.num ? 'num' : ''}" aria-sort="${ariaSort}"${c.title ? ` title="${escapeAttr(c.title)}"` : ''}>`
      + `<button type="button" class="sort-btn" data-sort="${c.key}">${c.label}${svgIcon(iconName, 'i sort-ind')}</button></th>`;
  }).join('')}</tr>`;

  const dash = '<span class="muted">—</span>';
  const cell = {
    name: s => `<td><div class="person-cell"><span class="resource-dot" style="background:${getResourceColor(s.resource.id)}"></span><div>
        <button type="button" class="link-btn" data-amend="${s.resource.id}" title="Amend ${escapeAttr(s.resource.name)} over a date range">${escapeHtml(s.resource.name)}</button>
        <div class="cell-meta">${escapeHtml(describeBillingDefault(monthKey, s.resource))}</div></div></div></td>`,
    worked: s => `<td class="num"><span class="num-main">${s.workedDays}</span><span class="num-of"> / ${s.availableDays}</span>
        <div class="cell-meta">${s.fullDays} full · ${s.partialDays} partial</div></td>`,
    leave: s => {
      if (!s.leaveDays) return `<td class="num">${dash}</td>`;
      const chips = Array.from(s.leaveGroups.values()).map(g =>
        `<span class="leave-chip" style="--chip:${g.color}" title="${escapeAttr(g.dates.map(formatShortDate).join(', '))}">${escapeHtml(g.label)} ×${g.dates.length}</span>`).join('');
      return `<td class="num"><span class="num-main">${s.leaveDays}d</span><div class="cell-meta">${formatHours(s.leaveHours)}h lost</div><div class="leave-chips">${chips}</div></td>`;
    },
    unbillable: s => `<td class="num">${s.unbillableDays ? `${s.unbillableDays}d` : dash}</td>`,
    ot: s => `<td class="num">${s.otHours ? `${formatHours(s.otHours)}h<div class="cell-meta">${s.otDays} day${s.otDays === 1 ? '' : 's'}</div>` : dash}</td>`,
    billable: s => `<td class="num"><strong class="num-main">${formatHours(s.billableHours)}h</strong>${s.fineTuneNet ? `<div class="cell-meta">${formatSigned(s.fineTuneNet)}h fine-tuned</div>` : ''}</td>`,
    avg: s => `<td class="num">${s.avgPerDay ? `${formatAvg(s.avgPerDay)}h` : dash}</td>`,
    util: s => {
      if (s.utilization == null) return `<td>${dash}</td>`;
      const pctVal = Math.round(s.utilization * 100);
      const cls = pctVal >= goal ? 'high' : (pctVal >= goal - 15 ? '' : 'low');
      return `<td><div class="util"><div class="util-track"><div class="util-fill ${cls}" style="width:${Math.min(100, pctVal)}%"></div><i class="util-goal" style="left:${goal}%"></i></div><span class="util-val">${pctVal}%</span></div></td>`;
    },
    target: s => `<td class="num"><input type="number" class="target-input" data-target-id="${s.resource.id}" min="0" step="0.5"
        value="${s.target == null ? '' : s.target}" placeholder="—" aria-label="Month target hours for ${escapeAttr(s.resource.name)}">
        ${range && s.periodTarget != null ? `<div class="cell-meta">≈${formatHours(s.periodTarget)}h this period</div>` : ''}</td>`,
    variance: s => (s.variance == null ? `<td class="num">${dash}</td>`
      : `<td class="num ${s.variance >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(s.variance)}h</td>`),
    share: s => `<td class="num">${Math.round(s.share * 100)}%</td>`,
    value: s => `<td class="num">${s.value == null ? dash : escapeHtml(formatMoney(s.value))}</td>`,
    actions: s => `<td class="actions-cell"><button type="button" class="soft-btn btn-sm" data-amend="${s.resource.id}" aria-label="Amend ${escapeAttr(s.resource.name)}">${svgIcon('sliders')}<span>Amend</span></button></td>`
  };
  table.querySelector('tbody').innerHTML = stats.map(s => `<tr>${cols.map(c => cell[c.key](s)).join('')}</tr>`).join('');

  const team = sumStats(stats);
  const withTarget = stats.filter(s => s.variance != null);
  const varianceSum = roundToQuarter(withTarget.reduce((a, s) => a + s.variance, 0));
  const valueSum = stats.reduce((a, s) => a + (s.value || 0), 0);
  const foot = {
    name: () => `<td><strong>Team</strong><div class="cell-meta">${stats.length} ${stats.length === 1 ? 'person' : 'people'}</div></td>`,
    worked: () => `<td class="num">${team.workedDays}<span class="num-of"> / ${team.availableDays}</span></td>`,
    leave: () => `<td class="num">${team.leaveDays}d<div class="cell-meta">${formatHours(team.leaveHours)}h lost</div></td>`,
    unbillable: () => `<td class="num">${team.unbillableDays}d</td>`,
    ot: () => `<td class="num">${formatHours(team.otHours)}h</td>`,
    billable: () => `<td class="num">${formatHours(team.billableHours)}h</td>`,
    avg: () => `<td class="num">${team.avgPerDay ? `${formatAvg(team.avgPerDay)}h` : '—'}</td>`,
    util: () => `<td>${team.utilization == null ? '—' : `${Math.round(team.utilization * 100)}%`}</td>`,
    target: () => `<td class="num">${hasTargets ? `${formatHours(allocated)}h` : '—'}</td>`,
    variance: () => `<td class="num">${withTarget.length ? `${formatSigned(varianceSum)}h` : '—'}</td>`,
    share: () => '<td class="num">100%</td>',
    value: () => `<td class="num">${escapeHtml(formatMoney(valueSum))}</td>`,
    actions: () => '<td></td>'
  };
  table.querySelector('tfoot').innerHTML = `<tr>${cols.map(c => foot[c.key]()).join('')}</tr>`;
}

/* ---- Day by day ---- */

function describeCell(r, day) {
  switch (r.status) {
    case 'working': {
      let cls = r.billingType === 'full' ? 'f' : 'p';
      if (day.isWeekend) cls += ' ot';
      if (r.adjustment) cls += ' adj';
      const notes = [`${r.billingType === 'full' ? 'full' : 'partial'} day`];
      if (r.adjustment) notes.push(`fine-tuned ${formatSigned(r.adjustment)}h`);
      if (day.isWeekend) notes.push('weekend overtime');
      return { cls, text: formatHours(r.hours), tip: `${formatHours(r.hours)}h (${notes.join(', ')})` };
    }
    case 'leave':
      return {
        cls: 'lv', text: 'L', style: `--lv:${safeColor(r.color, LEAVE_COLORS[0])}`,
        tip: `On leave: ${r.label || 'Leave'}${r.leaveBase ? ` (${formatHours(r.leaveBase)}h lost)` : ''}`
      };
    case 'holiday': return { cls: 'hol', text: 'H', tip: `Public holiday: ${r.label || 'Holiday'}` };
    case 'weekend': return { cls: 'we', text: '', tip: 'Weekend' };
    case 'unbillable': return { cls: 'ub', text: 'U', tip: 'Unbillable' };
    default: return { cls: 'na', text: '·', tip: 'Not assigned' };
  }
}

function renderDayViews(ctx) {
  document.querySelectorAll('#tab-calc .segmented [data-view]').forEach(btn => {
    btn.setAttribute('aria-pressed', btn.dataset.view === dayView ? 'true' : 'false');
  });
  document.getElementById('dayGridWrap').hidden = dayView !== 'person';
  document.getElementById('dayLedgerWrap').hidden = dayView !== 'day';
  renderDayGrid(ctx);
  renderDayLedger(ctx);
  document.getElementById('dayGridLegend').innerHTML = `
    <span class="legend-item"><i class="lg f">${formatHours(fullDayHours())}</i>Full day</span>
    <span class="legend-item"><i class="lg p">${formatHours(partialDayHours())}</i>Partial day</span>
    <span class="legend-item"><i class="lg f adj">${formatHours(fullDayHours())}</i>Fine-tuned</span>
    <span class="legend-item"><i class="lg lv">L</i>Leave</span>
    <span class="legend-item"><i class="lg hol">H</i>Public holiday</span>
    <span class="legend-item"><i class="lg we"></i>Weekend</span>
    <span class="legend-item"><i class="lg ub">U</i>Unbillable</span>
    <span class="legend-item"><i class="lg na">·</i>Not assigned</span>`;
}

function renderDayGrid({ capacity, matrix, days, range, pace }) {
  const table = document.getElementById('dayGrid');
  const dates = capacity.orderedDates;
  const idx = dates.map((d, i) => i).filter(i => inRange(dates[i].dateStr, range));
  const monthData = getMonthData(capacity.monthKey);
  const longDay = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

  if (!matrix.rows.length) {
    table.querySelector('thead').innerHTML = '';
    table.querySelector('tbody').innerHTML = '<tr><td class="dg-empty">No one is assigned this month.</td></tr>';
    table.querySelector('tfoot').innerHTML = '';
    return;
  }

  table.querySelector('thead').innerHTML = `<tr><th class="dg-name" scope="col">Person</th>${idx.map(i => {
    const d = dates[i];
    const holiday = monthData.holidays[d.dateStr];
    const cls = [d.isHoliday ? 'hol' : (d.isWeekend ? 'we' : ''), d.dateStr === pace.todayStr ? 'dg-today' : ''].join(' ').trim();
    const tip = `${longDay(d.dateObj)}${holiday ? ` — ${holiday.label}` : ''}. Click to edit the day.`;
    return `<th scope="col" class="${cls}"><button type="button" class="dg-day-btn" data-date="${d.dateStr}" title="${escapeAttr(tip)}" aria-label="${escapeAttr(`Edit ${longDay(d.dateObj)}`)}">${d.dateObj.getDate()}<small>${d.dateObj.toLocaleDateString('en-US', { weekday: 'narrow' })}</small></button></th>`;
  }).join('')}<th class="dg-total" scope="col">Total</th></tr>`;

  table.querySelector('tbody').innerHTML = matrix.rows.map(row => {
    let total = 0;
    const cells = idx.map(i => {
      const r = row.cells[i];
      total += r.hours;
      const c = describeCell(r, dates[i]);
      const tip = `${row.resource.name} · ${longDay(dates[i].dateObj)}: ${c.tip}`;
      return `<td class="c ${c.cls}" data-date="${dates[i].dateStr}"${c.style ? ` style="${c.style}"` : ''} title="${escapeAttr(tip)}">${c.text}</td>`;
    }).join('');
    return `<tr><th class="dg-name" scope="row"><span class="resource-dot" style="background:${getResourceColor(row.resource.id)}"></span>`
      + `<button type="button" class="link-btn" data-amend="${row.resource.id}" title="Amend ${escapeAttr(row.resource.name)} over a date range">${escapeHtml(row.resource.name)}</button></th>`
      + `${cells}<td class="dg-total">${formatHours(roundToQuarter(total))}</td></tr>`;
  }).join('');

  const sumOver = fn => roundToQuarter(idx.reduce((a, i) => a + fn(days[i]), 0));
  const footRow = (label, fn, fmt, cls = () => '') => `<tr><th class="dg-name" scope="row">${label}</th>${idx.map(i => {
    const v = fn(days[i]);
    return `<td class="${cls(v, days[i])}">${v ? fmt(v) : ''}</td>`;
  }).join('')}<td class="dg-total">${fmt(sumOver(fn))}</td></tr>`;
  table.querySelector('tfoot').innerHTML =
    footRow('Team hours', d => d.total, formatHours)
    + footRow('Working', d => d.working, String)
    + footRow('On leave', d => d.onLeave.length, String, v => (v ? 'lv-count' : ''))
    + footRow('Leave hours lost', d => d.leaveHours, formatHours, v => (v ? 'lv-count' : ''));
}

function renderDayLedger({ capacity, days, pace, range }) {
  const table = document.getElementById('dayLedger');
  const monthData = getMonthData(capacity.monthKey);
  table.querySelector('thead').innerHTML = `<tr><th>Date</th><th>Type</th><th class="num">Working</th><th>On leave</th>
    <th class="num">Planned</th><th class="num">Leave lost</th><th class="num">Cumulative</th><th class="num">Target pace</th><th class="num">Vs. pace</th></tr>`;
  table.querySelector('tbody').innerHTML = days.map((d, i) => {
    if (!inRange(d.day.dateStr, range)) return '';
    const holiday = monthData.holidays[d.day.dateStr];
    const type = holiday ? `<span class="type-pill hol">Holiday · ${escapeHtml(holiday.label)}</span>`
      : (d.day.isWeekend ? '<span class="type-pill we">Weekend</span>' : '<span class="type-pill wd">Working day</span>');
    const leave = d.onLeave.length
      ? `<div class="leave-chips start">${d.onLeave.map(l => `<span class="leave-chip" style="--chip:${l.color}" title="${escapeAttr(l.label)}">${escapeHtml(l.resource.name)}</span>`).join('')}</div>`
      : '<span class="muted">—</span>';
    const p = pace.points[i];
    const diff = roundToQuarter(p.cumPlanned - p.cumTarget);
    const dim = d.day.isWeekend && !d.total && !d.onLeave.length;
    const isToday = d.day.dateStr === pace.todayStr;
    return `<tr class="${dim ? 'row-dim' : ''}${isToday ? ' row-today' : ''}">
      <td><button type="button" class="link-btn" data-date="${d.day.dateStr}">${d.day.dateObj.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}</button>${isToday ? ' <span class="pill pill-neutral">Today</span>' : ''}</td>
      <td>${type}</td>
      <td class="num">${d.working || '—'}</td>
      <td>${leave}</td>
      <td class="num"><strong>${formatHours(d.total)}h</strong></td>
      <td class="num">${d.leaveHours ? `${formatHours(d.leaveHours)}h` : '—'}</td>
      <td class="num">${formatHours(p.cumPlanned)}h</td>
      <td class="num">${formatHours(p.cumTarget)}h</td>
      <td class="num ${diff >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(diff)}h</td>
    </tr>`;
  }).join('');
}

/* ---- Weekly summary ---- */

function renderWeeklyMatrix({ capacity, matrix, pace }) {
  const table = document.getElementById('matrixTable');
  const dates = capacity.orderedDates;
  const weeks = capacity.weeks.map((week, idx) => {
    const num = idx + 1;
    const indices = dates.map((d, i) => i).filter(i => dates[i].weekNum === num);
    return { num, indices };
  }).filter(w => w.indices.length);

  table.querySelector('thead').innerHTML = `<tr><th>Person</th>${weeks.map(w => {
    const a = dates[w.indices[0]].dateObj;
    const b = dates[w.indices[w.indices.length - 1]].dateObj;
    return `<th class="num">Week ${w.num}<div class="th-sub">${formatShortDate(a)}${a.getTime() === b.getTime() ? '' : ` – ${b.getDate()}`}</div></th>`;
  }).join('')}<th class="num">Total</th></tr>`;

  table.querySelector('tbody').innerHTML = matrix.rows.map(row => {
    let total = 0;
    const cells = weeks.map(w => {
      let hours = 0;
      let leaveDays = 0;
      w.indices.forEach(i => {
        hours += row.cells[i].hours;
        if (row.cells[i].status === 'leave' && !dates[i].isWeekend) leaveDays++;
      });
      total += hours;
      return `<td class="num">${formatHours(roundToQuarter(hours))}${leaveDays ? ` <span class="mini-badge" title="${leaveDays} leave day${leaveDays === 1 ? '' : 's'}">${leaveDays}L</span>` : ''}</td>`;
    }).join('');
    return `<tr><td><span class="resource-dot inline" style="background:${getResourceColor(row.resource.id)}"></span>${escapeHtml(row.resource.name)}</td>${cells}<td class="num"><strong>${formatHours(roundToQuarter(total))}</strong></td></tr>`;
  }).join('') || `<tr><td colspan="${weeks.length + 2}" class="muted">No one is assigned this month.</td></tr>`;

  const weekPace = weeks.map(w => roundToQuarter(w.indices.filter(i => !dates[i].isWeekend && !dates[i].isHoliday).length * pace.avgTarget));
  const weekTotals = weeks.map(w => capacity.weekTotals[w.num] || 0);
  const targetSum = roundToQuarter(weekPace.reduce((a, v) => a + v, 0));
  table.querySelector('tfoot').innerHTML = `
    <tr><td>Team</td>${weekTotals.map(v => `<td class="num">${formatHours(v)}</td>`).join('')}<td class="num">${formatHours(capacity.grandTotal)}</td></tr>
    <tr class="tfoot-sub"><td>Target pace</td>${weekPace.map(v => `<td class="num">${formatHours(v)}</td>`).join('')}<td class="num">${formatHours(targetSum)}</td></tr>
    <tr class="tfoot-sub"><td>Vs. pace</td>${weekTotals.map((v, i) => {
      const diff = roundToQuarter(v - weekPace[i]);
      return `<td class="num ${diff >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(diff)}</td>`;
    }).join('')}<td class="num ${capacity.grandTotal - targetSum >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(capacity.grandTotal - targetSum)}</td></tr>`;
}

/* ---- Calculations tab events ---- */

document.getElementById('baseTargetInput').addEventListener('input', e => {
  getMonthData(getCurrentMonthKey()).target.baseHours = toNonNegativeNumber(e.target.value, 0);
  saveState();
  renderCalcTab();
});
document.getElementById('additionalTargetInput').addEventListener('input', e => {
  getMonthData(getCurrentMonthKey()).target.additionalHours = toNonNegativeNumber(e.target.value, 0);
  saveState();
  renderCalcTab();
});

document.getElementById('periodSelect').addEventListener('change', e => {
  calcPeriod = e.target.value;
  renderCalcTab();
});

document.querySelectorAll('#tab-calc .segmented [data-view]').forEach(btn => {
  btn.addEventListener('click', () => {
    dayView = btn.dataset.view;
    renderCalcTab();
  });
});

document.getElementById('peopleTable').addEventListener('click', e => {
  const sortBtn = e.target.closest('[data-sort]');
  if (sortBtn) {
    const key = sortBtn.dataset.sort;
    if (peopleSort.key === key) peopleSort.dir *= -1;
    else peopleSort = { key, dir: key === 'name' ? 1 : -1 };
    renderCalcTab();
    return;
  }
  const amendBtn = e.target.closest('[data-amend]');
  if (amendBtn) openAmendModal(amendBtn.dataset.amend, currentPeriodRange());
});

document.getElementById('peopleTable').addEventListener('change', e => {
  const input = e.target.closest('[data-target-id]');
  if (!input) return;
  const id = input.dataset.targetId;
  const resource = state.resourceList.find(r => r.id === id);
  const targets = getResourceTargets(getMonthData(getCurrentMonthKey()));
  const raw = input.value.trim();
  const n = Number(raw);
  if (raw !== '' && (!Number.isFinite(n) || n < 0)) {
    input.value = targets[id] == null ? '' : targets[id];
    showToast('A target must be 0 hours or more');
    return;
  }
  pushUndo(`Target for ${resource ? resource.name : 'person'}`);
  if (raw === '') delete targets[id];
  else targets[id] = roundToQuarter(n);
  saveState();
  // Deferred so a Tab press lands on the next field first; renderCalcTab then puts focus back on it.
  setTimeout(renderCalcTab, 0);
});

function onDayTableClick(e) {
  const amendBtn = e.target.closest('[data-amend]');
  if (amendBtn) {
    openAmendModal(amendBtn.dataset.amend, currentPeriodRange());
    return;
  }
  const dated = e.target.closest('[data-date]');
  if (dated) openDayModal(new Date(dated.dataset.date + 'T00:00:00'));
}
document.getElementById('dayGrid').addEventListener('click', onDayTableClick);
document.getElementById('dayLedger').addEventListener('click', onDayTableClick);

/** Shares the month target across people in proportion to the weekdays each can actually bill. */
document.getElementById('splitTargetsBtn').addEventListener('click', () => {
  const monthData = getMonthData(getCurrentMonthKey());
  const targetTotal = getTargetTotal(monthData);
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  const weights = matrix.rows.map(row => {
    const s = summarizeRow(row, capacity, null);
    return { id: row.resource.id, days: Math.max(0, s.availableDays - s.unbillableDays - s.leaveDays) };
  });
  const totalDays = weights.reduce((a, w) => a + w.days, 0);
  if (!targetTotal || !totalDays) {
    showToast(!targetTotal ? 'Set a month target first' : 'No one has billable days this month');
    return;
  }
  pushUndo('Split target');
  const targets = {};
  let assigned = 0;
  weights.forEach(w => {
    targets[w.id] = Math.round((targetTotal * w.days / totalDays) * 4) / 4;
    assigned += targets[w.id];
  });
  // Quarter-hour rounding can leave a few minutes over or under; give them to the biggest share.
  const largest = weights.reduce((best, w) => (w.days > best.days ? w : best), weights[0]);
  targets[largest.id] = roundToQuarter(targets[largest.id] + (targetTotal - assigned));
  monthData.resourceTargets = targets;
  saveState();
  renderCalcTab();
  showToast('Target split by available days', UNDO_TOAST);
});

document.getElementById('matchTargetsBtn').addEventListener('click', () => {
  const monthData = getMonthData(getCurrentMonthKey());
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  if (!matrix.rows.length) { showToast('No one is assigned this month'); return; }
  pushUndo('Lock targets to plan');
  monthData.resourceTargets = {};
  matrix.rows.forEach(row => {
    monthData.resourceTargets[row.resource.id] = summarizeRow(row, capacity, null).billableHours;
  });
  saveState();
  renderCalcTab();
  showToast('Targets locked to the current plan — later changes show as variance', UNDO_TOAST);
});

document.getElementById('clearTargetsBtn').addEventListener('click', () => {
  const monthData = getMonthData(getCurrentMonthKey());
  if (!Object.keys(getResourceTargets(monthData)).length) { showToast('No person targets to clear'); return; }
  pushUndo('Clear person targets');
  monthData.resourceTargets = {};
  saveState();
  renderCalcTab();
  showToast('Person targets cleared', UNDO_TOAST);
});

/* =========================================================
   AMEND A PERSON OVER A DATE RANGE
   ========================================================= */

const AMEND_ACTIONS = [
  { value: 'billing', title: 'Set billing', desc: 'Full or partial day, or back to default' },
  { value: 'effort', title: 'Scale effort', desc: 'Raise or lower hours by a percentage' },
  { value: 'leave', title: 'Mark leave', desc: 'Book leave on each working day' },
  { value: 'clearLeave', title: 'Remove leave', desc: 'Cancel leave in the range' },
  { value: 'reset', title: 'Reset days', desc: 'Clear day overrides and fine-tunes' }
];

/**
 * Applies one amendment to `resourceObj` for every weekday in [fromStr, toStr] of the viewed
 * month, against whatever `state` currently is (the dialog runs it on a throwaway copy to
 * preview). Weekends and public holidays are skipped, like the other bulk tools.
 * Returns how many days actually changed.
 */
function applyAmendment(resourceObj, fromStr, toStr, action, opts) {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const override = getResourceOverride(monthKey, resourceObj.id);
  const weeks = buildCalendarWeeks(currentYear, currentMonth);
  const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
  let affected = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const dateObj = new Date(currentYear, currentMonth, day);
    const dateStr = dateKeyFromDate(dateObj);
    if (dateStr < fromStr || dateStr > toStr || isWeekend(dateObj)) continue;
    if (!isResourceAssigned(resourceObj, dateStr) || monthData.holidays[dateStr]) continue;
    const weekNum = getWeekNumberForDate(dateObj, weeks);
    const unbillable = isResourceUnbillable(monthKey, resourceObj.id, weekNum);
    const leaveEntry = monthData.leaves[dateStr] && monthData.leaves[dateStr][resourceObj.id];

    if (action === 'billing') {
      if (unbillable || leaveEntry) continue;
      const before = override.dayOverrides[dateStr];
      if (opts.billing === 'inherit') delete override.dayOverrides[dateStr];
      else override.dayOverrides[dateStr] = opts.billing;
      if (before !== override.dayOverrides[dateStr]) affected++;
    } else if (action === 'effort') {
      if (!isResourceEligibleForBulkAdjust(monthKey, resourceObj, dateStr, weekNum)) continue;
      const base = baseHoursFor(resolveBillingType(monthKey, resourceObj.id, dateStr, weekNum));
      const delta = roundToQuarter(base * (opts.percent - 100) / 100);
      const before = override.dayAdjustments[dateStr] || 0;
      if (delta === 0) delete override.dayAdjustments[dateStr];
      else override.dayAdjustments[dateStr] = delta;
      if (before !== delta) affected++;
    } else if (action === 'leave') {
      if (unbillable) continue;
      if (leaveEntry && leaveEntry.label === opts.label && leaveEntry.color === opts.color) continue;
      if (!monthData.leaves[dateStr]) monthData.leaves[dateStr] = {};
      monthData.leaves[dateStr][resourceObj.id] = { label: opts.label, color: opts.color };
      delete override.dayOverrides[dateStr]; // leave zeroes the day, same as the day editor does
      delete override.dayAdjustments[dateStr];
      affected++;
    } else if (action === 'clearLeave') {
      if (!leaveEntry) continue;
      delete monthData.leaves[dateStr][resourceObj.id];
      if (!Object.keys(monthData.leaves[dateStr]).length) delete monthData.leaves[dateStr];
      affected++;
    } else if (action === 'reset') {
      if (override.dayOverrides[dateStr] === undefined && override.dayAdjustments[dateStr] === undefined) continue;
      delete override.dayOverrides[dateStr];
      delete override.dayAdjustments[dateStr];
      affected++;
    }
  }
  return affected;
}

/** Runs an amendment on a copy of the state and reports the totals it would produce. */
function simulateAmendment(resourceId, fromStr, toStr, action, opts) {
  const original = state;
  state = JSON.parse(JSON.stringify(original));
  try {
    const resourceObj = state.resourceList.find(r => r.id === resourceId);
    const affected = applyAmendment(resourceObj, fromStr, toStr, action, opts);
    const capacity = computeMonthCapacity(currentYear, currentMonth);
    return { affected, team: capacity.grandTotal, person: sumValues(capacity.resourceWeekTotals[resourceId]) };
  } finally {
    state = original;
  }
}

function openAmendModal(resourceId, presetRange) {
  const resource = state.resourceList.find(r => r.id === resourceId);
  if (!resource) return;
  const monthKey = getCurrentMonthKey();
  const monthLabel = formatMonthLabel(currentYear, currentMonth);
  const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
  const monthStartStr = dateKeyFromParts(currentYear, currentMonth, 1);
  const monthEndStr = dateKeyFromParts(currentYear, currentMonth, daysInMonth);
  const todayStr = dateKeyFromDate(today);
  const targetTotal = getTargetTotal(getMonthData(monthKey));
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const before = { team: capacity.grandTotal, person: sumValues(capacity.resourceWeekTotals[resource.id]) };
  const effort = effortSliderConfig();
  let leaveColor = LEAVE_COLORS[0];

  prepareModal();
  const card = document.createElement('div');
  card.className = 'modal-card modal-card-wide';
  card.setAttribute('aria-labelledby', 'amendTitle');
  card.innerHTML = `
    <div class="amend-head">
      <span class="resource-dot" style="background:${getResourceColor(resource.id)}"></span>
      <div>
        <h3 id="amendTitle"></h3>
        <p class="modal-sub">Change the plan over a date range in ${monthLabel}. Weekends and public holidays are never changed.</p>
      </div>
    </div>
    <fieldset class="amend-block">
      <legend>Date range</legend>
      <div class="form-row">
        <label>From<input type="date" id="amendFrom" min="${monthStartStr}" max="${monthEndStr}"></label>
        <label>To<input type="date" id="amendTo" min="${monthStartStr}" max="${monthEndStr}"></label>
      </div>
      <div class="chip-row" id="amendQuick"></div>
    </fieldset>
    <fieldset class="amend-block">
      <legend>Change</legend>
      <div class="action-grid">
        ${AMEND_ACTIONS.map((a, i) => `<label class="action-card"><input type="radio" name="amendAction" value="${a.value}"${i === 0 ? ' checked' : ''}>
          <span class="action-title">${a.title}</span><span class="action-desc">${a.desc}</span></label>`).join('')}
      </div>
      <div class="action-options">
        <div data-panel="billing">
          <label>Billing for these days
            <select id="amendBilling">
              <option value="full">Full day (${formatHours(fullDayHours())}h)</option>
              <option value="partial">Partial day (${formatHours(partialDayHours())}h)</option>
              <option value="inherit">Back to the month / week default</option>
            </select>
          </label>
        </div>
        <div data-panel="effort" hidden>
          <div class="adjust-wrap master-adjust-wrap">
            <span class="adjust-label">Effort</span>
            <input type="range" id="amendEffort" aria-label="Effort percent">
            <span class="adjust-readout" id="amendEffortReadout"></span>
          </div>
          <p class="option-note" id="amendEffortNote"></p>
        </div>
        <div data-panel="leave" hidden>
          <label>Leave label
            <input type="text" id="amendLeaveLabel" placeholder="e.g. Vacation, Sick leave" maxlength="60">
          </label>
          <div class="field-label">Tag colour</div>
          <div class="color-picker" id="amendLeaveColors"></div>
        </div>
        <div data-panel="clearLeave" hidden><p class="option-note">Removes this person's leave on every day in the range.</p></div>
        <div data-panel="reset" hidden><p class="option-note">Clears day-level billing overrides and fine-tunes, so the month and week defaults apply again. Leave is kept.</p></div>
      </div>
    </fieldset>
    <div class="amend-preview" id="amendPreview" aria-live="polite"></div>
    <div class="modal-actions">
      <button type="button" class="ghost-btn" id="amendCancel">Cancel</button>
      <button type="button" class="primary-btn" id="amendApply">Apply</button>
    </div>`;
  card.querySelector('#amendTitle').textContent = `Amend ${resource.name}`;

  const fromInput = card.querySelector('#amendFrom');
  const toInput = card.querySelector('#amendTo');
  const billingSelect = card.querySelector('#amendBilling');
  const effortSlider = card.querySelector('#amendEffort');
  const effortReadout = card.querySelector('#amendEffortReadout');
  const effortNote = card.querySelector('#amendEffortNote');
  const leaveLabelInput = card.querySelector('#amendLeaveLabel');
  const preview = card.querySelector('#amendPreview');
  const applyBtn = card.querySelector('#amendApply');

  effortSlider.min = String(effort.min);
  effortSlider.max = String(effort.max);
  effortSlider.step = String(effort.step);
  effortSlider.value = '100';

  const startDefault = presetRange && presetRange.start >= monthStartStr ? presetRange.start : monthStartStr;
  const endDefault = presetRange && presetRange.end <= monthEndStr ? presetRange.end : monthEndStr;
  fromInput.value = startDefault;
  toInput.value = endDefault;

  const quick = [{ label: 'Whole month', start: monthStartStr, end: monthEndStr }];
  if (todayStr >= monthStartStr && todayStr <= monthEndStr) quick.push({ label: 'From today', start: todayStr, end: monthEndStr });
  capacity.weeks.forEach((week, idx) => {
    const inMonth = week.filter(d => d.getMonth() === currentMonth);
    if (inMonth.length) quick.push({ label: `Week ${idx + 1}`, start: dateKeyFromDate(inMonth[0]), end: dateKeyFromDate(inMonth[inMonth.length - 1]) });
  });
  const quickWrap = card.querySelector('#amendQuick');
  quick.forEach(q => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip-btn';
    chip.textContent = q.label;
    chip.addEventListener('click', () => {
      fromInput.value = q.start;
      toInput.value = q.end;
      refresh();
    });
    quickWrap.appendChild(chip);
  });

  const colorWrap = card.querySelector('#amendLeaveColors');
  function renderAmendColors() {
    colorWrap.innerHTML = '';
    LEAVE_COLORS.forEach(color => {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'color-swatch' + (color === leaveColor ? ' selected' : '');
      swatch.style.background = color;
      swatch.setAttribute('aria-label', `Tag colour ${color}`);
      swatch.setAttribute('aria-pressed', color === leaveColor ? 'true' : 'false');
      swatch.addEventListener('click', () => { leaveColor = color; renderAmendColors(); refresh(); });
      colorWrap.appendChild(swatch);
    });
  }
  renderAmendColors();

  function selectedAction() {
    return card.querySelector('input[name="amendAction"]:checked').value;
  }

  function normalizedRange() {
    let from = isDateKey(fromInput.value) ? fromInput.value : monthStartStr;
    let to = isDateKey(toInput.value) ? toInput.value : monthEndStr;
    if (from < monthStartStr) from = monthStartStr;
    if (to > monthEndStr) to = monthEndStr;
    if (from > to) [from, to] = [to, from];
    return { from, to };
  }

  function readOpts(action) {
    if (action === 'billing') return { billing: billingSelect.value };
    if (action === 'effort') return { percent: parseFloat(effortSlider.value) };
    if (action === 'leave') return { label: leaveLabelInput.value.trim(), color: leaveColor };
    return {};
  }

  function refresh() {
    const action = selectedAction();
    card.querySelectorAll('[data-panel]').forEach(panel => { panel.hidden = panel.dataset.panel !== action; });
    const percent = parseFloat(effortSlider.value);
    effortReadout.textContent = formatPercent(percent);
    effortNote.textContent = `A full day becomes ${formatHours(Math.max(0, roundToQuarter(fullDayHours() * percent / 100)))}h, a partial day ${formatHours(Math.max(0, roundToQuarter(partialDayHours() * percent / 100)))}h. Replaces any fine-tune on those days.`;

    const { from, to } = normalizedRange();
    const opts = readOpts(action);
    if (action === 'leave' && !opts.label) {
      preview.innerHTML = '<div class="bulk-preview-row"><span>Add a leave label to preview the change.</span></div>';
      applyBtn.disabled = true;
      return;
    }
    const sim = simulateAmendment(resource.id, from, to, action, opts);
    const personDiff = roundToQuarter(sim.person - before.person);
    const vsTarget = roundToQuarter(sim.team - targetTotal);
    const rangeLabel = from === to ? formatShortDate(new Date(from + 'T00:00:00'))
      : `${formatShortDate(new Date(from + 'T00:00:00'))} – ${formatShortDate(new Date(to + 'T00:00:00'))}`;
    preview.innerHTML = `
      <div class="bulk-preview-row"><span>Days changed · ${escapeHtml(rangeLabel)}</span><strong>${sim.affected}</strong></div>
      <div class="bulk-preview-row"><span>${escapeHtml(resource.name)} this month</span><strong>${formatHours(before.person)}h → ${formatHours(sim.person)}h <em class="${personDiff >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(personDiff)}h</em></strong></div>
      <div class="bulk-preview-row"><span>Team total</span><strong>${formatHours(before.team)}h → ${formatHours(sim.team)}h</strong></div>
      <div class="bulk-preview-row ${vsTarget >= 0 ? 'positive' : 'negative'}"><span>Vs. target (${formatHours(targetTotal)}h)</span><strong>${formatSigned(vsTarget)}h</strong></div>`;
    applyBtn.disabled = sim.affected === 0;
    applyBtn.textContent = sim.affected ? `Apply to ${sim.affected} day${sim.affected === 1 ? '' : 's'}` : 'Nothing to change';
  }

  [fromInput, toInput, billingSelect, leaveLabelInput].forEach(el => el.addEventListener('input', refresh));
  [fromInput, toInput].forEach(el => el.addEventListener('change', () => {
    const { from, to } = normalizedRange();
    fromInput.value = from;
    toInput.value = to;
    refresh();
  }));
  effortSlider.addEventListener('input', refresh);
  card.querySelectorAll('input[name="amendAction"]').forEach(radio => radio.addEventListener('change', refresh));
  card.querySelector('#amendCancel').addEventListener('click', closeModal);
  applyBtn.addEventListener('click', () => {
    const action = selectedAction();
    const opts = readOpts(action);
    if (action === 'leave' && !opts.label) { leaveLabelInput.focus(); return; }
    const { from, to } = normalizedRange();
    pushUndo(`Amend ${resource.name}`);
    const affected = applyAmendment(resource, from, to, action, opts);
    saveState();
    closeModal();
    renderAll();
    showToast(`${resource.name}: ${affected} day${affected === 1 ? '' : 's'} updated`, UNDO_TOAST);
  });

  refresh();
  mountModal(card);
}

/* =========================================================
   SETTINGS
   ========================================================= */

function openSettingsModal() {
  const settings = getSettings();
  const monthData = getMonthData(getCurrentMonthKey());
  const monthLabel = formatMonthLabel(currentYear, currentMonth);
  const resources = state.resourceList;

  prepareModal();
  const card = document.createElement('div');
  card.className = 'modal-card modal-card-wide settings-card';
  card.setAttribute('aria-labelledby', 'settingsTitle');
  card.innerHTML = `
    <h3 id="settingsTitle">Settings</h3>
    <p class="modal-sub">Saved with your data and included in exports. Undo reverts a save.</p>
    <form id="settingsForm" class="settings-form" novalidate>
      <fieldset class="settings-group">
        <legend>Target · ${monthLabel}</legend>
        <div class="settings-row">
          <label>Base target hours<input type="number" name="baseHours" min="0" step="1"></label>
          <label>Additional hours<input type="number" name="additionalHours" min="0" step="1"></label>
          <div class="settings-readout" id="setTargetReadout"></div>
        </div>
      </fieldset>
      <fieldset class="settings-group">
        <legend>Defaults for new months</legend>
        <div class="settings-row">
          <label>Base target<input type="number" name="defaultBaseTarget" min="0" step="1"></label>
          <label>Additional<input type="number" name="defaultAdditionalTarget" min="0" step="1"></label>
          <label>Round target to nearest
            <select name="targetRoundingStep">${TARGET_ROUNDING_STEPS.map(v => `<option value="${v}">${v}h</option>`).join('')}</select>
          </label>
        </div>
        <p class="field-help">Used the first time a month is opened. Months you've already opened keep their own target.</p>
      </fieldset>
      <fieldset class="settings-group">
        <legend>Working day</legend>
        <div class="settings-row">
          <label>Full day hours<input type="number" name="fullDayHours" min="0.25" max="24" step="0.25"></label>
          <label>Partial day, % of full<input type="number" name="partialDayPercent" min="5" max="100" step="1"></label>
          <div class="settings-readout" id="setDayReadout"></div>
        </div>
        <div class="settings-row">
          <label>Effort slider minimum %<input type="number" name="effortMin" min="0" max="100" step="1"></label>
          <label>Effort slider maximum %<input type="number" name="effortMax" min="100" max="300" step="1"></label>
          <div class="settings-readout" id="setEffortReadout"></div>
        </div>
        <p class="field-help">Changes every month at once: days are stored as Full or Partial, not as hours. Fine-tunes stay as hours.</p>
      </fieldset>
      <fieldset class="settings-group">
        <legend>Management</legend>
        <div class="settings-row">
          <label>Utilization goal %<input type="number" name="utilizationGoal" min="1" max="100" step="1"></label>
        </div>
        <p class="field-help">Marks people at or above the goal and draws a goal tick on each utilization bar.</p>
      </fieldset>
      <fieldset class="settings-group">
        <legend>Billing rates (optional)</legend>
        <div class="settings-row">
          <label>Currency symbol<input type="text" name="currency" maxlength="4" placeholder="e.g. $ £ € ₹"></label>
          <label>Default hourly rate<input type="number" name="defaultRate" min="0" step="0.01" placeholder="Not set"></label>
        </div>
        <div class="rate-list" id="setRateList"></div>
        <p class="field-help">With a rate set, the dashboard shows billable value per person and for the team. Leave blank to hide money.</p>
      </fieldset>
    </form>
    <div class="modal-actions">
      <button type="button" class="ghost-btn push-left" id="settingsReset">Reset to defaults</button>
      <button type="button" class="ghost-btn" id="settingsCancel">Cancel</button>
      <button type="button" class="primary-btn" id="settingsSave">Save settings</button>
    </div>`;

  const form = card.querySelector('#settingsForm');
  const f = name => form.elements[name];

  const rateList = card.querySelector('#setRateList');
  resources.forEach(resource => {
    const row = document.createElement('label');
    row.className = 'rate-row';
    const name = document.createElement('span');
    name.className = 'rate-name';
    const dot = document.createElement('span');
    dot.className = 'resource-dot';
    dot.style.background = getResourceColor(resource.id);
    name.appendChild(dot);
    name.appendChild(document.createTextNode(resource.name));
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.step = '0.01';
    input.placeholder = 'Default';
    input.dataset.rateId = resource.id;
    input.setAttribute('aria-label', `Hourly rate for ${resource.name}`);
    row.appendChild(name);
    row.appendChild(input);
    rateList.appendChild(row);
  });

  function fill(values, includeMonth) {
    if (includeMonth) {
      f('baseHours').value = monthData.target.baseHours;
      f('additionalHours').value = monthData.target.additionalHours;
    }
    f('defaultBaseTarget').value = values.defaultBaseTarget;
    f('defaultAdditionalTarget').value = values.defaultAdditionalTarget;
    f('targetRoundingStep').value = String(values.targetRoundingStep);
    f('fullDayHours').value = values.fullDayHours;
    f('partialDayPercent').value = values.partialDayPercent;
    f('effortMin').value = values.effortMin;
    f('effortMax').value = values.effortMax;
    f('utilizationGoal').value = values.utilizationGoal;
    f('currency').value = values.currency;
    f('defaultRate').value = values.defaultRate == null ? '' : values.defaultRate;
    rateList.querySelectorAll('[data-rate-id]').forEach(input => {
      const rate = values.rates[input.dataset.rateId];
      input.value = rate == null ? '' : rate;
    });
    updateReadouts();
  }

  function updateReadouts() {
    const base = Number(f('baseHours').value) || 0;
    const extra = Number(f('additionalHours').value) || 0;
    const step = Number(f('targetRoundingStep').value) || 10;
    card.querySelector('#setTargetReadout').textContent = `= ${formatHours(base + extra)}h, rounded ${formatHours(Math.round((base + extra) / step) * step)}h`;
    const full = Number(f('fullDayHours').value) || 0;
    const partialPct = Number(f('partialDayPercent').value) || 0;
    card.querySelector('#setDayReadout').textContent = full > 0 ? `Partial day = ${formatHours(Math.round(full * partialPct / 100 * 1000) / 1000)}h` : '';
    card.querySelector('#setEffortReadout').textContent = full > 0 ? `Steps of ${formatPercent(25 / full)} (0.25h on a full day)` : '';
  }
  form.addEventListener('input', updateReadouts);
  form.addEventListener('change', updateReadouts);

  /** Returns the number, null for an allowed blank, or undefined after flagging the field. */
  function readNumber(name, min, max, allowBlank) {
    const input = f(name);
    const raw = input.value.trim();
    input.setCustomValidity('');
    if (raw === '' && allowBlank) return null;
    const n = Number(raw);
    if (raw === '' || !Number.isFinite(n) || n < min || (max != null && n > max)) {
      input.setCustomValidity(max != null ? `Enter a number from ${min} to ${max}` : `Enter a number of ${min} or more`);
      input.reportValidity();
      return undefined;
    }
    return n;
  }

  card.querySelector('#settingsSave').addEventListener('click', () => {
    const values = {};
    const fields = [
      ['baseHours', 0, null], ['additionalHours', 0, null],
      ['defaultBaseTarget', 0, 100000], ['defaultAdditionalTarget', 0, 100000],
      ['fullDayHours', 0.25, 24], ['partialDayPercent', 5, 100],
      ['effortMin', 0, 100], ['effortMax', 100, 300], ['utilizationGoal', 1, 100]
    ];
    for (const [name, min, max] of fields) {
      const n = readNumber(name, min, max, false);
      if (n === undefined) return;
      values[name] = n;
    }
    const defaultRate = readNumber('defaultRate', 0, 1e6, true);
    if (defaultRate === undefined) return;
    const rates = {};
    for (const input of rateList.querySelectorAll('[data-rate-id]')) {
      input.setCustomValidity('');
      const raw = input.value.trim();
      if (raw === '') continue;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        input.setCustomValidity('Enter a rate of 0 or more, or leave blank for the default');
        input.reportValidity();
        return;
      }
      rates[input.dataset.rateId] = n;
    }

    pushUndo('Change settings');
    monthData.target.baseHours = values.baseHours;
    monthData.target.additionalHours = values.additionalHours;
    state.settings = normalizeSettings({
      fullDayHours: values.fullDayHours,
      partialDayPercent: values.partialDayPercent,
      defaultBaseTarget: values.defaultBaseTarget,
      defaultAdditionalTarget: values.defaultAdditionalTarget,
      targetRoundingStep: Number(f('targetRoundingStep').value),
      utilizationGoal: values.utilizationGoal,
      effortMin: values.effortMin,
      effortMax: values.effortMax,
      currency: f('currency').value,
      defaultRate,
      rates
    });
    saveState();
    closeModal();
    renderAll();
    showToast('Settings saved', UNDO_TOAST);
  });
  card.querySelector('#settingsReset').addEventListener('click', () => fill(DEFAULT_SETTINGS, false));
  card.querySelector('#settingsCancel').addEventListener('click', closeModal);

  fill(settings, true);
  mountModal(card);
}

document.getElementById('settingsBtn').addEventListener('click', openSettingsModal);
document.getElementById('calcSettingsBtn').addEventListener('click', openSettingsModal);

/* =========================================================
   TABS
   ========================================================= */

const TAB_NAMES = ['resources', 'calendar', 'leaves', 'calc'];

function setActiveTab(name) {
  if (!TAB_NAMES.includes(name)) return;
  activeTab = name;
  document.querySelectorAll('.tab-btn').forEach(b => {
    const isActive = b.dataset.tab === name;
    b.classList.toggle('active', isActive);
    b.setAttribute('aria-selected', isActive ? 'true' : 'false');
    b.tabIndex = isActive ? 0 : -1;
  });
  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === 'tab-' + name);
  });
  try { localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, name); } catch (err) { /* storage optional */ }
}

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  // Arrow-key navigation, as expected of a tablist.
  btn.addEventListener('keydown', e => {
    const offset = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : (e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0);
    if (!offset) return;
    e.preventDefault();
    const idx = TAB_NAMES.indexOf(btn.dataset.tab);
    const next = TAB_NAMES[(idx + offset + TAB_NAMES.length) % TAB_NAMES.length];
    setActiveTab(next);
    document.querySelector(`.tab-btn[data-tab="${next}"]`).focus();
  });
});

/* =========================================================
   MONTH NAVIGATION
   ========================================================= */

function setMonth(year, month) {
  currentYear = year;
  currentMonth = month;
  renderAll();
}

document.getElementById('prevMonthBtn').addEventListener('click', () => {
  const d = new Date(currentYear, currentMonth - 1, 1);
  setMonth(d.getFullYear(), d.getMonth());
});
document.getElementById('nextMonthBtn').addEventListener('click', () => {
  const d = new Date(currentYear, currentMonth + 1, 1);
  setMonth(d.getFullYear(), d.getMonth());
});
document.getElementById('todayBtn').addEventListener('click', () => {
  refreshToday();
  setMonth(today.getFullYear(), today.getMonth());
});
document.getElementById('monthPicker').addEventListener('change', e => {
  const [y, m] = e.target.value.split('-').map(Number);
  if (y && m) setMonth(y, m - 1);
});

/* =========================================================
   IMPORT / EXPORT
   ========================================================= */

/** Firefox ignores a click on a detached anchor, and revoking the URL synchronously can
    cancel the download — so attach, click, then clean up on the next tick. */
function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 0);
}

document.getElementById('exportBtn').addEventListener('click', () => {
  downloadFile(`resource-planner-${getCurrentMonthKey()}.json`, serializeState(2), 'application/json');
});

document.getElementById('importBtn').addEventListener('click', () => {
  document.getElementById('importFileInput').click();
});
document.getElementById('importFileInput').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.resourceList) || !parsed.monthDataByKey) {
        throw new Error('Unrecognized file format');
      }
      const normalized = normalizeState(parsed); // discard anything malformed before it reaches the UI
      const monthCount = Object.keys(normalized.monthDataByKey).length;
      if (confirm(`This replaces all current data with the imported file (${normalized.resourceList.length} resource(s), ${monthCount} month(s)). Continue?`)) {
        state = normalized;
        saveState();
        renderAll();
        showToast('Data imported');
      }
    } catch (err) {
      alert('Could not import this file: ' + err.message);
    }
    e.target.value = '';
  };
  reader.onerror = () => {
    alert('Could not read this file.');
    e.target.value = '';
  };
  reader.readAsText(file);
});

/* =========================================================
   MONTH TOOLS: COPY SETUP, CSV EXPORT, CLEAR MONTH
   ========================================================= */

/**
 * Carries the recurring part of a month's setup forward: targets, each resource's
 * month default, and their week-level overrides. Date-specific things (leaves, holidays,
 * per-day overrides and fine-tunes) are intentionally not copied — they don't repeat.
 */
document.getElementById('copyPrevMonthBtn').addEventListener('click', () => {
  const prevDate = new Date(currentYear, currentMonth - 1, 1);
  const prevKey = getMonthKey(prevDate.getFullYear(), prevDate.getMonth());
  const prevLabel = formatMonthLabel(prevDate.getFullYear(), prevDate.getMonth());
  const prevData = state.monthDataByKey[prevKey];

  if (!prevData || isPristineMonth(prevData)) { showToast(`Nothing saved for ${prevLabel} yet`); return; }
  if (!state.resourceList.length) { showToast('Add a resource first'); return; }

  const confirmed = confirm(
    `Copy ${prevLabel}'s setup into ${formatMonthLabel(currentYear, currentMonth)}?\n\n` +
    'Copies: target hours (team and per person), each resource\'s month default and week overrides.\n' +
    'Does not copy: leaves, holidays, or per-day adjustments.\n\n' +
    'Existing billing defaults for this month will be overwritten.'
  );
  if (!confirmed) return;

  pushUndo(`Copy ${prevLabel} setup`);
  const monthData = getMonthData(getCurrentMonthKey());
  const weekCount = buildCalendarWeeks(currentYear, currentMonth).length;
  monthData.target = {
    baseHours: toNonNegativeNumber(prevData.target && prevData.target.baseHours, 480),
    additionalHours: toNonNegativeNumber(prevData.target && prevData.target.additionalHours, 0)
  };

  const prevTargets = prevData.resourceTargets || {};
  monthData.resourceTargets = {};
  state.resourceList.forEach(resource => {
    if (prevTargets[resource.id] != null) monthData.resourceTargets[resource.id] = prevTargets[resource.id];
  });

  let copiedResources = 0;
  state.resourceList.forEach(resource => {
    const source = prevData.resourceOverrides[resource.id];
    if (!source) return;
    const override = getResourceOverride(getCurrentMonthKey(), resource.id);
    override.month = source.month === 'partial' ? 'partial' : 'full';
    override.unbillableMonth = !!source.unbillableMonth;
    override.weekOverrides = {};
    override.unbillableWeeks = {};
    // Months hold a different number of weeks, so only copy weeks this month actually has.
    for (let week = 1; week <= weekCount; week++) {
      if (source.unbillableWeeks && source.unbillableWeeks[week]) override.unbillableWeeks[week] = true;
      else if (source.weekOverrides && source.weekOverrides[week]) override.weekOverrides[week] = source.weekOverrides[week];
    }
    copiedResources++;
  });

  saveState();
  renderAll();
  showToast(`Copied ${prevLabel} setup for ${copiedResources} resource(s)`, UNDO_TOAST);
});

function csvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  // A name like "=HYPERLINK(...)" would run as a formula in Excel; prefix it so it stays text.
  // Plain numbers (including negatives like "-12") are left alone.
  if (/^[=+\-@\t\r]/.test(str) && !/^-?\d+(\.\d+)?$/.test(str)) str = "'" + str;
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/** Per-day, per-resource breakdown plus per-person, weekly and summary sections, for handing to finance. */
function buildMonthCsv() {
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const monthData = getMonthData(capacity.monthKey);
  const matrix = buildDayMatrix(capacity);
  const days = summarizeDays(matrix, capacity);
  const resources = matrix.resources;
  const targetTotal = getTargetTotal(monthData);
  const targets = getResourceTargets(monthData);
  const showValue = hasRates();
  const rows = [];

  rows.push([`Resource Planner — ${formatMonthLabel(currentYear, currentMonth)}`]);
  rows.push([`Full day ${formatHours(fullDayHours())}h, partial day ${formatHours(partialDayHours())}h`]);
  rows.push([]);
  rows.push(['Date', 'Day', 'Week', 'Type', ...resources.map(r => r.name), 'Total', 'Working', 'On leave', 'Leave hours lost', 'Notes']);

  capacity.orderedDates.forEach((day, i) => {
    const holiday = monthData.holidays[day.dateStr];
    const type = holiday ? 'Public holiday' : (day.isWeekend ? 'Weekend' : 'Working day');
    const notes = [];
    if (holiday) notes.push(holiday.label);

    const perResource = matrix.rows.map(row => {
      const result = row.cells[i];
      if (result.status === 'leave') notes.push(`${row.resource.name}: leave (${result.label || 'Leave'})`);
      else if (result.status === 'unbillable') notes.push(`${row.resource.name}: unbillable`);
      else if (result.status === 'unassigned') notes.push(`${row.resource.name}: not assigned`);
      return formatHours(result.hours);
    });

    rows.push([
      day.dateStr,
      day.dateObj.toLocaleDateString('en-US', { weekday: 'short' }),
      day.weekNum,
      type,
      ...perResource,
      formatHours(day.total),
      days[i].working,
      days[i].onLeave.length,
      formatHours(days[i].leaveHours),
      notes.join('; ')
    ]);
  });

  const monthStats = matrix.rows.map(row => summarizeRow(row, capacity, null));
  const team = sumStats(monthStats);
  rows.push(['Total', '', '', '', ...monthStats.map(st => formatHours(st.billableHours)), formatHours(capacity.grandTotal),
    '', team.leaveDays, formatHours(team.leaveHours), '']);

  rows.push([]);
  rows.push(['Per person']);
  rows.push(['Person', 'Available days', 'Days worked', 'Full days', 'Partial days', 'Leave days', 'Leave hours lost',
    'Leave types', 'Unbillable days', 'Weekend OT hours', 'Billable hours', 'Avg hours / day worked', 'Utilization %',
    'Target', 'Variance', ...(showValue ? ['Rate', 'Value'] : [])]);
  monthStats.forEach((st, idx) => {
    const resource = resources[idx];
    const target = typeof targets[resource.id] === 'number' ? targets[resource.id] : null;
    const rate = getRate(resource.id);
    rows.push([
      resource.name, st.availableDays, st.workedDays, st.fullDays, st.partialDays, st.leaveDays, formatHours(st.leaveHours),
      Array.from(st.leaveGroups.values()).map(g => `${g.label} x${g.dates.length}`).join('; '),
      st.unbillableDays, formatHours(st.otHours), formatHours(st.billableHours), formatAvg(st.avgPerDay),
      st.utilization == null ? '' : Math.round(st.utilization * 100),
      target == null ? '' : formatHours(target),
      target == null ? '' : formatHours(roundToQuarter(st.billableHours - target)),
      ...(showValue ? [rate == null ? '' : rate, rate == null ? '' : Math.round(st.billableHours * rate)] : [])
    ]);
  });

  rows.push([]);
  rows.push(['Weekly breakdown']);
  rows.push(['Week', 'Dates', 'Planned hours']);
  capacity.weeks.forEach((week, idx) => {
    const inMonthDays = week.filter(d => d.getMonth() === currentMonth);
    if (!inMonthDays.length) return;
    rows.push([
      `Week ${idx + 1}`,
      `${formatShortDate(inMonthDays[0])} – ${formatShortDate(inMonthDays[inMonthDays.length - 1])}`,
      formatHours(capacity.weekTotals[idx + 1] || 0)
    ]);
  });

  rows.push([]);
  rows.push(['Summary']);
  rows.push(['Planned capacity', formatHours(capacity.grandTotal)]);
  rows.push(['Target (exact)', formatHours(targetTotal)]);
  rows.push([`Target (rounded to ${getSettings().targetRoundingStep})`, formatHours(roundTarget(targetTotal))]);
  rows.push(['Surplus vs. exact target', formatHours(roundToQuarter(capacity.grandTotal - targetTotal))]);
  rows.push(['Team utilization %', team.utilization == null ? '' : Math.round(team.utilization * 100)]);
  rows.push(['Working days', capacity.workingDayCount]);
  rows.push(['Public holidays', capacity.holidayCount]);
  rows.push(['Leave days', team.leaveDays]);
  rows.push(['Leave hours lost', formatHours(team.leaveHours)]);
  rows.push(['Unbillable person-days', team.unbillableDays]);
  rows.push(['Weekend overtime hours', formatHours(team.otHours)]);
  if (showValue) {
    const value = monthStats.reduce((a, st, idx) => {
      const rate = getRate(resources[idx].id);
      return a + (rate == null ? 0 : st.billableHours * rate);
    }, 0);
    rows.push([`Billable value${getSettings().currency ? ` (${getSettings().currency})` : ''}`, Math.round(value)]);
  }

  return rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}

document.getElementById('exportCsvBtn').addEventListener('click', () => {
  // Leading BOM so Excel reads the en-dash and em-dash as UTF-8.
  downloadFile(`resource-planner-${getCurrentMonthKey()}.csv`, '﻿' + buildMonthCsv(), 'text/csv;charset=utf-8');
  showToast('CSV exported');
});

const REPORT_CSS = `
@page { size: A4 landscape; margin: 10mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; padding: 24px; font: 11px/1.45 Inter, sans-serif; color: #171C2C; background: #fff; }
.toolbar { display: flex; justify-content: flex-end; margin-bottom: 12px; }
.toolbar button { font: 600 13px Inter, sans-serif; padding: 8px 16px; border: 0; border-radius: 8px; background: #4A46E8; color: #fff; cursor: pointer; }
@media print { body { padding: 0; } .toolbar { display: none; } }
header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; border-bottom: 3px solid #4A46E8; padding-bottom: 10px; margin-bottom: 14px; }
h1 { font: 700 22px 'Space Grotesk', sans-serif; margin: 0; }
h2 { font: 600 13px 'Space Grotesk', sans-serif; margin: 18px 0 6px; }
.muted { color: #5B6478; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(0, 1fr)); grid-auto-flow: column; gap: 8px; }
.card { border: 1px solid #E1E5EC; border-radius: 8px; padding: 8px 10px; background: #F4F6FA; }
.card .l { font-size: 9px; text-transform: uppercase; letter-spacing: .05em; color: #5B6478; }
.card .v { font: 600 17px 'IBM Plex Mono', monospace; }
.pos { color: #0B8A7C; } .neg { color: #C0294F; }
table { border-collapse: collapse; width: 100%; }
tr { break-inside: avoid; }
th, td { border: 1px solid #E1E5EC; padding: 4px 6px; text-align: left; }
thead th { background: #F4F6FA; color: #5B6478; font-weight: 600; }
.num { text-align: right; font-family: 'IBM Plex Mono', monospace; }
.grid { table-layout: fixed; }
.grid th, .grid td { padding: 3px 0; text-align: center; font: 500 9px 'IBM Plex Mono', monospace; }
.grid .name { text-align: left; padding: 3px 6px; font: 600 10px Inter, sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.grid .we { background: #EEF0F4; color: #8B93A6; }
.grid .hol { background: #E2E5EC; color: #5B6478; font-weight: 700; }
.grid .f { background: #DEF7F1; color: #0B6E63; }
.grid .p { background: #FBECD8; color: #9A5A12; }
.grid .lv { background: #FCE3EA; color: #C0294F; font-weight: 700; }
.grid .ub { color: #8B93A6; }
.grid .tot { background: #ECEBFF; font-weight: 700; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
.legend { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 8px; color: #5B6478; font-size: 10px; }
.legend i { display: inline-block; min-width: 18px; padding: 1px 3px; margin-right: 5px; border-radius: 3px; text-align: center; font: 700 9px 'IBM Plex Mono', monospace; font-style: normal; }
.split { display: grid; grid-template-columns: 1fr 2fr; gap: 16px; }
footer { margin-top: 18px; padding-top: 8px; border-top: 1px solid #E1E5EC; color: #8B93A6; font-size: 9.5px; display: flex; justify-content: space-between; }
`;

/** Printable month report: per-resource daily billing grid, leaves and holidays — saved as PDF via the print dialog. */
function buildMonthReportHtml() {
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const monthData = getMonthData(capacity.monthKey);
  const monthLabel = formatMonthLabel(currentYear, currentMonth);
  const resources = state.resourceList.filter(r => isResourceActiveInMonth(r, currentYear, currentMonth));
  const targetTotal = getTargetTotal(monthData);
  const surplus = roundToQuarter(capacity.grandTotal - targetTotal);
  const longDate = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const matrix = buildDayMatrix(capacity);
  const targets = getResourceTargets(monthData);
  const showValue = hasRates();
  let teamValue = 0;

  const headCells = capacity.orderedDates.map(day => {
    const cls = day.isHoliday ? 'hol' : (day.isWeekend ? 'we' : '');
    const title = day.isHoliday ? ` title="${escapeAttr(monthData.holidays[day.dateStr].label)}"` : '';
    return `<th class="${cls}"${title}>${day.dateObj.getDate()}<br>${day.dateObj.toLocaleDateString('en-US', { weekday: 'narrow' })}</th>`;
  }).join('');

  const leaveGroups = new Map(); // "resourceId|label" -> { resource, label, dates[] }
  const summaryRows = [];
  const gridRows = resources.map(resource => {
    const counts = { full: 0, partial: 0, leave: 0, holiday: 0, unbillable: 0 };
    let total = 0;
    const cells = capacity.orderedDates.map(day => {
      const weekNum = getWeekNumberForDate(day.dateObj, capacity.weeks);
      const result = computeResourceDay(capacity.monthKey, resource.id, day.dateObj, weekNum);
      total += result.hours;
      if (result.status === 'working') {
        counts[result.billingType]++;
        return `<td class="${result.billingType === 'full' ? 'f' : 'p'}">${formatHours(result.hours)}</td>`;
      }
      if (result.status === 'leave') {
        counts.leave++;
        const key = `${resource.id}|${result.label}`;
        if (!leaveGroups.has(key)) leaveGroups.set(key, { resource, label: result.label, dates: [] });
        leaveGroups.get(key).dates.push(day.dateObj);
        return '<td class="lv">L</td>';
      }
      if (result.status === 'holiday') {
        if (!day.isWeekend) counts.holiday++;
        return '<td class="hol">H</td>';
      }
      if (result.status === 'unbillable' && !day.isWeekend) counts.unbillable++;
      if (day.isWeekend) return '<td class="we"></td>';
      return result.status === 'unbillable' ? '<td class="ub">U</td>' : '<td class="ub">–</td>';
    }).join('');

    const assigned = resource.startDate || resource.endDate
      ? `${resource.startDate || '…'} → ${resource.endDate || 'ongoing'}` : 'Ongoing';
    const st = summarizeRow(matrix.byId.get(resource.id), capacity, null);
    const target = typeof targets[resource.id] === 'number' ? targets[resource.id] : null;
    const variance = target == null ? null : roundToQuarter(st.billableHours - target);
    const rate = getRate(resource.id);
    if (rate != null) teamValue += st.billableHours * rate;
    summaryRows.push(`<tr>
      <td><span class="dot" style="background:${getResourceColor(resource.id)}"></span>${escapeHtml(resource.name)}</td>
      <td>${assigned}</td>
      <td class="num">${counts.full}</td><td class="num">${counts.partial}</td>
      <td class="num">${counts.leave}</td><td class="num">${formatHours(st.leaveHours)}</td><td class="num">${counts.holiday}</td><td class="num">${counts.unbillable}</td>
      <td class="num">${formatHours(st.otHours)}</td>
      <td class="num">${st.utilization == null ? '—' : Math.round(st.utilization * 100) + '%'}</td>
      <td class="num"><strong>${formatHours(total)}h</strong></td>
      <td class="num">${target == null ? '—' : formatHours(target)}</td>
      <td class="num ${variance == null ? '' : (variance >= 0 ? 'pos' : 'neg')}">${variance == null ? '—' : (variance >= 0 ? '+' : '') + formatHours(variance)}</td>
      ${showValue ? `<td class="num">${rate == null ? '—' : escapeHtml(formatMoney(st.billableHours * rate))}</td>` : ''}
    </tr>`);
    return `<tr><td class="name">${escapeHtml(resource.name)}</td>${cells}<td class="tot">${formatHours(total)}</td></tr>`;
  }).join('');

  const dayTotalCells = capacity.orderedDates.map(day =>
    `<td class="${day.isHoliday ? 'hol' : (day.isWeekend ? 'we' : 'tot')}">${day.total ? formatHours(day.total) : ''}</td>`).join('');

  const holidayRows = capacity.orderedDates.filter(d => d.isHoliday).map(d =>
    `<tr><td>${longDate(d.dateObj)}</td><td>${escapeHtml(monthData.holidays[d.dateStr].label)}</td></tr>`).join('');

  const leaveRows = Array.from(leaveGroups.values()).map(g =>
    `<tr><td><span class="dot" style="background:${getResourceColor(g.resource.id)}"></span>${escapeHtml(g.resource.name)}</td>
      <td>${escapeHtml(g.label || 'Leave')}</td><td>${g.dates.map(longDate).join(' · ')}</td><td class="num">${g.dates.length}</td></tr>`).join('');

  const cards = [
    ['Billable hours', formatHours(capacity.grandTotal), ''],
    ['Target', formatHours(targetTotal), ''],
    ['Vs. target', (surplus >= 0 ? '+' : '') + formatHours(surplus), surplus >= 0 ? 'pos' : 'neg'],
    ['Working days', capacity.workingDayCount, ''],
    ['Public holidays', capacity.holidayCount, ''],
    ['Leave days', capacity.leaveInstanceCount, ''],
    ...(showValue ? [['Billable value', escapeHtml(formatMoney(teamValue)), '']] : [])
  ].map(([l, v, cls]) => `<div class="card"><div class="l">${l}</div><div class="v ${cls}">${v}</div></div>`).join('');

  const generatedAt = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>Resource billing - ${monthLabel}</title>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500;600&display=swap" rel="stylesheet">
<style>${REPORT_CSS}</style></head><body>
<div class="toolbar"><button type="button" onclick="print()">Print / Save as PDF</button></div>
<header>
  <div><h1>Resource billing — ${monthLabel}</h1><div class="muted">Planned billable hours per resource, per day</div></div>
  <div class="muted">Generated ${generatedAt}</div>
</header>
<div class="cards">${cards}</div>

<h2>Daily billing by resource (hours)</h2>
<table class="grid">
  <colgroup><col style="width:34mm">${capacity.orderedDates.map(() => '<col>').join('')}<col style="width:14mm"></colgroup>
  <thead><tr><th class="name">Resource</th>${headCells}<th class="tot">Total</th></tr></thead>
  <tbody>${gridRows || `<tr><td class="name" colspan="${capacity.orderedDates.length + 2}">No resources assigned this month.</td></tr>`}</tbody>
  <tfoot><tr><td class="name">Daily total</td>${dayTotalCells}<td class="tot">${formatHours(capacity.grandTotal)}</td></tr></tfoot>
</table>
<div class="legend">
  <span><i style="background:#DEF7F1;color:#0B6E63">${formatHours(fullDayHours())}</i>Full day</span>
  <span><i style="background:#FBECD8;color:#9A5A12">${formatHours(partialDayHours())}</i>Partial day</span>
  <span><i style="background:#FCE3EA;color:#C0294F">L</i>Leave</span>
  <span><i style="background:#E2E5EC;color:#5B6478">H</i>Public holiday</span>
  <span><i style="background:#EEF0F4">&nbsp;</i>Weekend</span>
  <span><i style="color:#8B93A6">U</i>Unbillable</span>
  <span><i style="color:#8B93A6">–</i>Not assigned</span>
</div>

<h2>Resource summary</h2>
<table>
  <thead><tr><th>Resource</th><th>Assigned</th><th class="num">Full days</th><th class="num">Partial days</th><th class="num">Leave days</th><th class="num">Leave hrs lost</th><th class="num">Holidays</th><th class="num">Unbillable days</th><th class="num">Wknd OT hrs</th><th class="num">Utilization</th><th class="num">Billable hours</th><th class="num">Target</th><th class="num">Variance</th>${showValue ? '<th class="num">Value</th>' : ''}</tr></thead>
  <tbody>${summaryRows.join('')}</tbody>
</table>

<div class="split">
  <div><h2>Public holidays</h2>
    <table><thead><tr><th>Date</th><th>Holiday</th></tr></thead>
    <tbody>${holidayRows || '<tr><td colspan="2" class="muted">None this month</td></tr>'}</tbody></table></div>
  <div><h2>Leaves</h2>
    <table><thead><tr><th>Resource</th><th>Type</th><th>Dates</th><th class="num">Days</th></tr></thead>
    <tbody>${leaveRows || '<tr><td colspan="4" class="muted">None this month</td></tr>'}</tbody></table></div>
</div>

<footer><span>Resource Planner — ${monthLabel} billing snapshot</span><span>Generated ${generatedAt}</span></footer>
<script>addEventListener('load', () => document.fonts.ready.then(() => setTimeout(print, 200)));</script>
</body></html>`;
}

document.getElementById('exportPdfBtn').addEventListener('click', () => {
  // Opened as its own page so it stays around as a snapshot after the print dialog closes.
  const url = URL.createObjectURL(new Blob([buildMonthReportHtml()], { type: 'text/html' }));
  const win = window.open(url, '_blank');
  if (!win) showToast('Allow pop-ups for this site to export the PDF');
  else {
    win.opener = null; // the report never needs to reach back into the app's state
    showToast('Choose "Save as PDF" in the print dialog');
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});

document.getElementById('clearMonthBtn').addEventListener('click', () => {
  const monthKey = getCurrentMonthKey();
  const label = formatMonthLabel(currentYear, currentMonth);
  const confirmed = confirm(
    `Clear all data for ${label}?\n\n` +
    'Removes every billing override, fine-tune, leave and holiday for this month. ' +
    'The month\'s targets, your resources and other months are kept.'
  );
  if (!confirmed) return;
  pushUndo(`Clear ${label}`);
  // Keep the targets: the old version deleted the whole month, so they silently fell back to defaults.
  const previous = getMonthData(monthKey);
  delete state.monthDataByKey[monthKey];
  const fresh = getMonthData(monthKey);
  fresh.target = { ...previous.target };
  fresh.resourceTargets = { ...getResourceTargets(previous) };
  saveState();
  renderAll();
  showToast(`${label} cleared`, UNDO_TOAST);
});

/* =========================================================
   INIT
   ========================================================= */

const THEME_STORAGE_KEY = 'capacityLedgerTheme';

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const btn = document.getElementById('themeToggleBtn');
  btn.innerHTML = svgIcon(theme === 'dark' ? 'sun' : 'moon');
  btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch (err) { /* storage blocked: fall back to system */ }
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(saved === 'dark' || saved === 'light' ? saved : (prefersDark ? 'dark' : 'light'));
}

document.getElementById('themeToggleBtn').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch (err) { /* preference just won't persist */ }
});

document.getElementById('undoBtn').addEventListener('click', undoLast);

// Ctrl/⌘+Z undoes the last amendment — but never steals the browser's own undo inside a field.
document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
  if (!document.getElementById('modalRoot').hidden || !undoStack.length) return;
  if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
  e.preventDefault();
  undoLast();
});

function init() {
  initTheme();
  currentYear = today.getFullYear();
  currentMonth = today.getMonth();
  let savedTab = null;
  try { savedTab = localStorage.getItem(ACTIVE_TAB_STORAGE_KEY); } catch (err) { /* storage optional */ }
  setActiveTab(savedTab || 'resources');
  renderAll();
  renderUndoButton();
}

// Left open overnight, the "today" highlight and the bulk-adjust default date would go stale.
// The dashboard's pace and "to date" figures depend on today as well, so re-render everything.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && refreshToday()) renderAll();
});

init();
