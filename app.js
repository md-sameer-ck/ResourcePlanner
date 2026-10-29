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
  return { resourceList: [], monthDataByKey: {} };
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

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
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
      if (seenIds.has(id)) return;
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

  return normalized;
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
    leaves: {},
    holidays: {}
  };

  const overrides = raw.resourceOverrides && typeof raw.resourceOverrides === 'object' ? raw.resourceOverrides : {};
  Object.keys(overrides).forEach(resourceId => {
    const o = overrides[resourceId];
    if (!o || typeof o !== 'object') return;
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
      if (!entry || typeof entry !== 'object') return;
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
    state.monthDataByKey[monthKey] = {
      target: { baseHours: 480, additionalHours: 0 },
      resourceOverrides: {},
      leaves: {},
      holidays: {}
    };
  }
  return state.monthDataByKey[monthKey];
}

function getResourceOverride(monthKey, resourceId) {
  const monthData = getMonthData(monthKey);
  if (!monthData.resourceOverrides[resourceId]) {
    monthData.resourceOverrides[resourceId] = {
      month: 'full', weekOverrides: {}, dayOverrides: {}, dayAdjustments: {},
      unbillableMonth: false, unbillableWeeks: {}
    };
  }
  const override = monthData.resourceOverrides[resourceId];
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
    const baseHours = weekendOverride === 'full' ? 8 : 4;
    const adjustment = override.dayAdjustments[dateStr] || 0;
    const hours = Math.max(0, roundToQuarter(baseHours + adjustment));
    return { status: 'working', hours, billingType: weekendOverride, baseHours, adjustment };
  }

  const billingType = resolveBillingType(monthKey, resourceId, dateStr, weekNum);
  const baseHours = billingType === 'full' ? 8 : 4;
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
    orderedDates.push({ dateObj, dateStr, total: roundToQuarter(dayTotal), isWeekend: isWeekendDay, isHoliday: isHolidayDay });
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

function renderAll() {
  refreshToday();
  renderMonthLabels();
  renderResourcesTab();
  renderCalendarTab();
  renderLeavesTab();
  renderCalcTab();
}

function showToast(message) {
  const root = document.getElementById('toastRoot');
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  root.appendChild(toast);
  setTimeout(() => toast.remove(), 2600);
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
    nameInput.addEventListener('change', () => {
      resource.name = nameInput.value.trim() || resource.name;
      saveState();
      renderAll();
    });
    top.appendChild(nameInput);

    const monthSelect = document.createElement('select');
    monthSelect.className = 'month-default-select';
    monthSelect.innerHTML = `
      <option value="full">Full day (8h) default</option>
      <option value="partial">Partial day (4h) default</option>
      <option value="unbillable">Unbillable this month</option>
    `;
    monthSelect.value = override.unbillableMonth ? 'unbillable' : override.month;
    monthSelect.addEventListener('change', () => {
      if (monthSelect.value === 'unbillable') {
        override.unbillableMonth = true;
      } else {
        override.unbillableMonth = false;
        override.month = monthSelect.value;
      }
      saveState();
      renderCalendarTab();
      renderCalcTab();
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
    removeBtn.addEventListener('click', () => {
      if (confirm(`Remove ${resource.name} from this project? This clears their data for all months.`)) {
        state.resourceList = state.resourceList.filter(r => r.id !== resource.id);
        Object.values(state.monthDataByKey).forEach(md => {
          delete md.resourceOverrides[resource.id];
          Object.values(md.leaves).forEach(dayLeaves => delete dayLeaves[resource.id]);
        });
        saveState();
        renderAll();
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
    startInput.addEventListener('change', () => {
      resource.startDate = startInput.value || null;
      if (resource.startDate) {
        resetAssignedMonthsToFull(resource);
        monthSelect.value = override.unbillableMonth ? 'unbillable' : override.month;
      }
      saveState();
      renderCalendarTab();
      renderCalcTab();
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
    endInput.addEventListener('change', () => {
      endInput.setCustomValidity('');
      if (startInput.value && endInput.value && endInput.value < startInput.value) {
        endInput.setCustomValidity('End date must be on or after the start date');
        endInput.reportValidity();
        return;
      }
      resource.endDate = endInput.value || null;
      saveState();
      renderCalendarTab();
      renderCalcTab();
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
      sel.innerHTML = `
        <option value="">Inherit month</option>
        <option value="full">Full (8h)</option>
        <option value="partial">Partial (4h)</option>
        <option value="unbillable">Unbillable</option>
      `;
      sel.value = override.unbillableWeeks[weekNum] ? 'unbillable' : (override.weekOverrides[weekNum] || '');
      sel.addEventListener('change', () => {
        if (sel.value === 'unbillable') {
          override.unbillableWeeks[weekNum] = true;
          delete override.weekOverrides[weekNum];
        } else {
          delete override.unbillableWeeks[weekNum];
          if (sel.value) override.weekOverrides[weekNum] = sel.value;
          else delete override.weekOverrides[weekNum];
        }
        saveState();
        renderCalendarTab();
        renderCalcTab();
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

  const maxPossibleHours = Math.max(state.resourceList.length * 8, 1);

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
  masterSlider.min = '50';
  masterSlider.max = '150';
  masterSlider.step = '3.125';
  masterSlider.value = '100';
  const masterReadout = document.createElement('span');
  masterReadout.className = 'adjust-readout';
  masterReadout.textContent = '100%';
  masterSlider.addEventListener('input', () => {
    const percent = parseFloat(masterSlider.value);
    masterReadout.textContent = percent.toFixed(3).replace(/\.?0+$/, '') + '%';
    rowControls.forEach(({ isUnbillable, isRowInactive, adjustSlider, refreshAdjustUI, getEffectiveBillingType }) => {
      if (isUnbillable || isRowInactive()) return;
      const base = getEffectiveBillingType() === 'full' ? 8 : 4;
      const delta = roundToQuarter(base * (percent - 100) / 100);
      adjustSlider.value = String(Math.min(4, Math.max(-4, delta))); // stay inside the slider's own range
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
        <option value="full">Full day (8h)</option>
        <option value="partial">Partial day (4h)</option>
      `;
      statusSelect.value = existingDayOverride || 'weekend';
    } else {
      statusSelect.innerHTML = `
        <option value="inherit">Inherit (${resolveBillingType(monthKey, resource.id, dateStr, weekNum) === 'full' ? 'Full' : 'Partial'})</option>
        <option value="full">Full day (8h)</option>
        <option value="partial">Partial day (4h)</option>
      `;
      statusSelect.value = existingDayOverride || 'inherit';
    }
    row.appendChild(statusSelect);

    const extraWrap = document.createElement('div');
    extraWrap.className = 'resource-day-extra';
    extraWrap.hidden = !leaveToggle.checked;
    const leaveLabelInput = document.createElement('input');
    leaveLabelInput.type = 'text';
    leaveLabelInput.placeholder = 'Leave label (required, e.g. Sick leave)';
    leaveLabelInput.required = true;
    leaveLabelInput.value = leaveEntry ? leaveEntry.label : '';
    const leaveColorInput = document.createElement('input');
    leaveColorInput.type = 'color';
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
    adjustSlider.min = '-4';
    adjustSlider.max = '4';

    const adjustReadout = document.createElement('span');
    adjustReadout.className = 'adjust-readout';

    function currentEffectiveBillingType() {
      if (statusSelect.value === 'full') return 'full';
      if (statusSelect.value === 'partial') return 'partial';
      return resolveBillingType(monthKey, resource.id, dateStr, weekNum);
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
      const base = billingType === 'full' ? 8 : 4;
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
    adjustSlider.value = String(result.status === 'working' ? (result.adjustment || 0) : 0);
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
  renderCalendarTab();
  renderLeavesTab();
  renderCalcTab();
  showToast('Day updated');
}

/* =========================================================
   MODAL PLUMBING
   ========================================================= */

const FOCUSABLE_SELECTOR = 'button, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
let lastFocusedBeforeModal = null;

/** Clears any open modal and remembers what to hand focus back to on close. */
function prepareModal() {
  lastFocusedBeforeModal = document.activeElement;
  const modalRoot = document.getElementById('modalRoot');
  modalRoot.innerHTML = '';
  modalRoot.hidden = false;
  return modalRoot;
}

function mountModal(card) {
  const modalRoot = document.getElementById('modalRoot');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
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
  lastFocusedBeforeModal = null;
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
      const base = billingType === 'full' ? 8 : 4;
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
    <p class="modal-sub">Scale every resource's daily hours from a chosen date through month end, in 3.125% (0.25h) steps, to close the gap to your target.</p>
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
  slider.min = '50';
  slider.max = '150';
  slider.step = '3.125';
  slider.value = String(remembered.percent || 100);
  const sliderReadout = document.createElement('span');
  sliderReadout.className = 'adjust-readout';
  sliderReadout.textContent = (remembered.percent || 100) + '%';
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
    sliderReadout.textContent = percent.toFixed(3).replace(/\.?0+$/, '') + '%';

    const fromDateStr = normalizedFromDate();
    const fromDateLabel = formatShortDate(new Date(fromDateStr + 'T00:00:00'));
    const fullHoursNew = Math.max(0, roundToQuarter(8 * (1 + (percent - 100) / 100)));
    const partialHoursNew = Math.max(0, roundToQuarter(4 * (1 + (percent - 100) / 100)));

    const tiles = [
      { label: 'Full day', value: '8h', sub: isAdjusted ? `Until ${fromDateLabel}` : 'Applies all month' },
      { label: 'Partial day', value: '4h', sub: isAdjusted ? `Until ${fromDateLabel}` : 'Applies all month' }
    ];
    if (isAdjusted) {
      tiles.push({ label: 'Full day (new)', value: `${fullHoursNew}h`, sub: `From ${fromDateLabel}` });
      tiles.push({ label: 'Partial day (new)', value: `${partialHoursNew}h`, sub: `From ${fromDateLabel}` });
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
      const base = billingType === 'full' ? 8 : 4;
      const delta = roundToQuarter(base * (percent - 100) / 100);
      if (delta === 0) delete override.dayAdjustments[dateStr];
      else override.dayAdjustments[dateStr] = delta;
    });

    if (dayHadEligibleResource) affectedDays++;
  }

  saveState();
  closeModal();
  renderCalendarTab();
  renderCalcTab();
  showToast(`Effort set to ${percent}% for ${affectedDays} working day(s)`);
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
    removeBtn.addEventListener('click', () => {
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
    removeBtn.addEventListener('click', () => {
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

  const start = new Date(startStr + 'T00:00:00');
  const end = new Date(endStr + 'T00:00:00');
  if (end < start) { showToast('End date must be on or after start date'); return; }
  if ((end - start) / 86400000 > 366) { showToast('Pick a range of a year or less'); return; }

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
  monthData.holidays[dateStr] = { label };
  saveState();
  e.target.reset();
  renderLeavesTab();
  renderCalendarTab();
  renderCalcTab();
  showToast('Holiday added');
});

/* =========================================================
   RENDER: CALCULATIONS TAB
   ========================================================= */

function renderCalcTab() {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const capacity = computeMonthCapacity(currentYear, currentMonth);

  const baseInput = document.getElementById('baseTargetInput');
  const additionalInput = document.getElementById('additionalTargetInput');
  // Don't rewrite a field the user is typing in — it used to fight the caret and made the
  // field impossible to clear before entering a new number.
  if (document.activeElement !== baseInput) baseInput.value = monthData.target.baseHours;
  if (document.activeElement !== additionalInput) additionalInput.value = monthData.target.additionalHours;

  const targetTotal = roundToQuarter(Number(monthData.target.baseHours || 0) + Number(monthData.target.additionalHours || 0));
  const targetRounded = Math.round(targetTotal / 10) * 10;
  document.getElementById('targetTotalReadout').textContent = formatHours(targetTotal);
  document.getElementById('targetRoundedReadout').textContent = formatHours(targetRounded);

  const surplusActual = roundToQuarter(capacity.grandTotal - targetTotal);
  const surplusRounded = roundToQuarter(capacity.grandTotal - targetRounded);

  const summaryCards = document.getElementById('summaryCards');
  summaryCards.innerHTML = '';
  const cards = [
    { label: 'Planned capacity', value: formatHours(capacity.grandTotal), cls: '' },
    { label: 'Target (exact)', value: formatHours(targetTotal), cls: '' },
    { label: 'Surplus vs. exact target', value: (surplusActual >= 0 ? '+' : '') + formatHours(surplusActual), cls: surplusActual >= 0 ? 'positive' : 'negative' },
    { label: 'Surplus vs. rounded target', value: (surplusRounded >= 0 ? '+' : '') + formatHours(surplusRounded), cls: surplusRounded >= 0 ? 'positive' : 'negative' },
    { label: 'Working days', value: capacity.workingDayCount, cls: '' },
    { label: 'Public holidays', value: capacity.holidayCount, cls: '' },
    { label: 'Leave instances', value: capacity.leaveInstanceCount, cls: '' },
    { label: 'Unbillable instances', value: capacity.unbillableInstanceCount, cls: '' }
  ];
  cards.forEach(c => {
    const card = document.createElement('div');
    card.className = 'summary-card ' + c.cls;
    card.innerHTML = `<div class="label">${c.label}</div><div class="value">${c.value}</div>`;
    summaryCards.appendChild(card);
  });
  // Column count is left to the stylesheet's auto-fit grid; the old inline override was
  // computed from window.innerWidth at render time and never reflowed on resize.

  renderDailyHoursChart(capacity, targetTotal);
  renderCompositionChart(capacity);

  // Weekly table
  const weeklyBody = document.querySelector('#weeklyTable tbody');
  const weeklyFoot = document.querySelector('#weeklyTable tfoot');
  weeklyBody.innerHTML = '';
  capacity.weeks.forEach((week, idx) => {
    const weekNum = idx + 1;
    const inMonthDays = week.filter(d => d.getMonth() === currentMonth);
    if (inMonthDays.length === 0) return;
    const rangeLabel = `${formatShortDate(inMonthDays[0])} – ${formatShortDate(inMonthDays[inMonthDays.length - 1])}`;
    const total = capacity.weekTotals[weekNum] || 0;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>Week ${weekNum}</td><td>${rangeLabel}</td><td class="num">${formatHours(total)}</td>`;
    weeklyBody.appendChild(tr);
  });
  weeklyFoot.innerHTML = `<tr><td colspan="2">Grand total</td><td class="num">${formatHours(capacity.grandTotal)}</td></tr>`;

  // Matrix table
  const matrixHead = document.querySelector('#matrixTable thead tr');
  const matrixBody = document.querySelector('#matrixTable tbody');
  const matrixFoot = document.querySelector('#matrixTable tfoot');
  const weekNumbers = Object.keys(capacity.weekTotals).map(Number).sort((a, b) => a - b);

  matrixHead.innerHTML = '<th>Resource</th>' + weekNumbers.map(w => `<th class="num">Week ${w}</th>`).join('') + '<th class="num">Total</th>';
  matrixBody.innerHTML = '';
  state.resourceList.forEach(resource => {
    if (!isResourceActiveInMonth(resource, currentYear, currentMonth)) return;
    let resourceTotal = 0;
    const cells = weekNumbers.map(w => {
      const val = (capacity.resourceWeekTotals[resource.id] || {})[w] || 0;
      resourceTotal += val;
      return `<td class="num">${formatHours(val)}</td>`;
    }).join('');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${escapeHtml(resource.name)}</td>${cells}<td class="num"><strong>${formatHours(resourceTotal)}</strong></td>`;
    matrixBody.appendChild(tr);
  });
  const footCells = weekNumbers.map(w => `<td class="num">${formatHours(capacity.weekTotals[w] || 0)}</td>`).join('');
  matrixFoot.innerHTML = `<tr><td>All resources</td>${footCells}<td class="num">${formatHours(capacity.grandTotal)}</td></tr>`;
}

/** Bar chart of planned hours per day, with a dashed reference line for the average daily target. */
function renderDailyHoursChart(capacity, targetTotal) {
  const container = document.getElementById('dailyHoursChart');
  const dayList = capacity.orderedDates;
  if (!dayList.length) { container.innerHTML = '<p class="chart-empty">No data yet.</p>'; return; }

  const maxHours = Math.max(...dayList.map(d => d.total), 8);
  const width = 760, height = 230, padLeft = 8, padRight = 8, padTop = 14, padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const slot = plotW / dayList.length;
  const barWidth = Math.max(2, slot - 3);
  const avgTarget = capacity.workingDayCount > 0 ? targetTotal / capacity.workingDayCount : 0;

  let bars = '';
  dayList.forEach((d, i) => {
    const x = padLeft + i * slot;
    let yCursor = padTop + plotH;
    const weekNum = getWeekNumberForDate(d.dateObj, capacity.weeks);

    state.resourceList.forEach(resource => {
      const result = computeResourceDay(capacity.monthKey, resource.id, d.dateObj, weekNum);
      if (result.hours <= 0) return;
      const segH = maxHours > 0 ? (result.hours / maxHours) * plotH : 0;
      yCursor -= segH;
      bars += `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${segH.toFixed(1)}" fill="${getResourceColor(resource.id)}"><title>${escapeHtml(resource.name)} — ${formatShortDate(d.dateObj)}: ${formatHours(result.hours)}h</title></rect>`;
    });
  });

  let refLine = '';
  if (avgTarget > 0 && avgTarget <= maxHours) {
    const refY = padTop + (plotH - (avgTarget / maxHours) * plotH);
    refLine = `<line x1="${padLeft}" y1="${refY.toFixed(1)}" x2="${width - padRight}" y2="${refY.toFixed(1)}" stroke="var(--leave)" stroke-width="1.5" stroke-dasharray="5,4" />
      <text x="${width - padRight}" y="${(refY - 6).toFixed(1)}" text-anchor="end" font-size="10.5" fill="var(--leave)" font-family="var(--font-mono)">avg/day target ${avgTarget.toFixed(1)}h</text>`;
  }

  const labelEvery = Math.max(1, Math.ceil(dayList.length / 8));
  let labels = '';
  dayList.forEach((d, i) => {
    if (i % labelEvery === 0) {
      const x = padLeft + i * slot + barWidth / 2;
      labels += `<text x="${x.toFixed(1)}" y="${height - 8}" text-anchor="middle" font-size="10" fill="var(--ink-faint)" font-family="var(--font-mono)">${d.dateObj.getDate()}</text>`;
    }
  });

  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">${bars}${refLine}${labels}</svg>`;
}

/** Horizontal bar breakdown of working days vs. holidays vs. leave instances for the month. */
function renderCompositionChart(capacity) {
  const container = document.getElementById('compositionChart');
  const items = [
    { label: 'Working days', value: capacity.workingDayCount, color: 'var(--full)' },
    { label: 'Holidays', value: capacity.holidayCount, color: 'var(--holiday)' },
    { label: 'Leave instances', value: capacity.leaveInstanceCount, color: 'var(--leave)' },
    { label: 'Unbillable instances', value: capacity.unbillableInstanceCount, color: 'var(--ink-faint)' }
  ];
  const maxVal = Math.max(...items.map(i => i.value), 1);
  const width = 320, rowHeight = 48, height = items.length * rowHeight + 8;
  const labelColumnWidth = 34;
  const barMaxWidth = width - labelColumnWidth;

  let rows = '';
  items.forEach((item, i) => {
    const barWidth = Math.max((item.value / maxVal) * barMaxWidth, item.value > 0 ? 4 : 0);
    const y = 8 + i * rowHeight;
    rows += `
      <text x="0" y="${y + 12}" font-size="12" fill="var(--ink-soft)" font-family="Inter, sans-serif">${item.label}</text>
      <rect x="0" y="${y + 18}" width="${barMaxWidth}" height="11" rx="5.5" fill="var(--surface-sunken)" />
      <rect x="0" y="${y + 18}" width="${barWidth.toFixed(1)}" height="11" rx="5.5" fill="${item.color}" />
      <text x="${width}" y="${y + 27}" text-anchor="end" font-size="13" font-weight="700" font-family="var(--font-mono)" fill="var(--ink)">${item.value}</text>
    `;
  });

  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">${rows}</svg>`;
}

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
  downloadFile(`resource-planner-${getCurrentMonthKey()}.json`, JSON.stringify(state, null, 2), 'application/json');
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

  if (!prevData) { showToast(`Nothing saved for ${prevLabel} yet`); return; }
  if (!state.resourceList.length) { showToast('Add a resource first'); return; }

  const confirmed = confirm(
    `Copy ${prevLabel}'s setup into ${formatMonthLabel(currentYear, currentMonth)}?\n\n` +
    'Copies: target hours, each resource\'s month default and week overrides.\n' +
    'Does not copy: leaves, holidays, or per-day adjustments.\n\n' +
    'Existing billing defaults for this month will be overwritten.'
  );
  if (!confirmed) return;

  const monthData = getMonthData(getCurrentMonthKey());
  const weekCount = buildCalendarWeeks(currentYear, currentMonth).length;
  monthData.target = {
    baseHours: toNonNegativeNumber(prevData.target && prevData.target.baseHours, 480),
    additionalHours: toNonNegativeNumber(prevData.target && prevData.target.additionalHours, 0)
  };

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
  showToast(`Copied ${prevLabel} setup for ${copiedResources} resource(s)`);
});

function csvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

/** Per-day, per-resource breakdown plus weekly and summary sections, for handing to finance. */
function buildMonthCsv() {
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const monthData = getMonthData(capacity.monthKey);
  const resources = state.resourceList.filter(r => isResourceActiveInMonth(r, currentYear, currentMonth));
  const targetTotal = roundToQuarter(Number(monthData.target.baseHours || 0) + Number(monthData.target.additionalHours || 0));
  const rows = [];

  rows.push([`Resource Planner — ${formatMonthLabel(currentYear, currentMonth)}`]);
  rows.push([]);
  rows.push(['Date', 'Day', 'Week', 'Type', ...resources.map(r => r.name), 'Total', 'Notes']);

  capacity.orderedDates.forEach(day => {
    const weekNum = getWeekNumberForDate(day.dateObj, capacity.weeks);
    const holiday = monthData.holidays[day.dateStr];
    const type = holiday ? 'Public holiday' : (day.isWeekend ? 'Weekend' : 'Working day');
    const notes = [];
    if (holiday) notes.push(holiday.label);

    const perResource = resources.map(resource => {
      const result = computeResourceDay(capacity.monthKey, resource.id, day.dateObj, weekNum);
      if (result.status === 'leave') notes.push(`${resource.name}: leave (${result.label || 'Leave'})`);
      else if (result.status === 'unbillable') notes.push(`${resource.name}: unbillable`);
      else if (result.status === 'unassigned') notes.push(`${resource.name}: not assigned`);
      return formatHours(result.hours);
    });

    rows.push([
      day.dateStr,
      day.dateObj.toLocaleDateString('en-US', { weekday: 'short' }),
      weekNum,
      type,
      ...perResource,
      formatHours(day.total),
      notes.join('; ')
    ]);
  });

  const resourceTotals = resources.map(resource =>
    formatHours(Object.values(capacity.resourceWeekTotals[resource.id] || {}).reduce((sum, v) => sum + v, 0)));
  rows.push(['Total', '', '', '', ...resourceTotals, formatHours(capacity.grandTotal), '']);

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
  rows.push(['Target (rounded to 10)', formatHours(Math.round(targetTotal / 10) * 10)]);
  rows.push(['Surplus vs. exact target', formatHours(roundToQuarter(capacity.grandTotal - targetTotal))]);
  rows.push(['Working days', capacity.workingDayCount]);
  rows.push(['Public holidays', capacity.holidayCount]);
  rows.push(['Leave instances', capacity.leaveInstanceCount]);
  rows.push(['Unbillable instances', capacity.unbillableInstanceCount]);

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
.cards { display: grid; grid-template-columns: repeat(6, 1fr); gap: 8px; }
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
  const targetTotal = roundToQuarter(Number(monthData.target.baseHours || 0) + Number(monthData.target.additionalHours || 0));
  const surplus = roundToQuarter(capacity.grandTotal - targetTotal);
  const longDate = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

  const headCells = capacity.orderedDates.map(day => {
    const cls = day.isHoliday ? 'hol' : (day.isWeekend ? 'we' : '');
    const title = day.isHoliday ? ` title="${escapeHtml(monthData.holidays[day.dateStr].label)}"` : '';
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
    summaryRows.push(`<tr>
      <td><span class="dot" style="background:${getResourceColor(resource.id)}"></span>${escapeHtml(resource.name)}</td>
      <td>${assigned}</td>
      <td class="num">${counts.full}</td><td class="num">${counts.partial}</td>
      <td class="num">${counts.leave}</td><td class="num">${counts.holiday}</td><td class="num">${counts.unbillable}</td>
      <td class="num"><strong>${formatHours(total)}h</strong></td>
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
    ['Leave days', capacity.leaveInstanceCount, '']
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
  <span><i style="background:#DEF7F1;color:#0B6E63">8</i>Full day</span>
  <span><i style="background:#FBECD8;color:#9A5A12">4</i>Partial day</span>
  <span><i style="background:#FCE3EA;color:#C0294F">L</i>Leave</span>
  <span><i style="background:#E2E5EC;color:#5B6478">H</i>Public holiday</span>
  <span><i style="background:#EEF0F4">&nbsp;</i>Weekend</span>
  <span><i style="color:#8B93A6">U</i>Unbillable</span>
  <span><i style="color:#8B93A6">–</i>Not assigned</span>
</div>

<h2>Resource summary</h2>
<table>
  <thead><tr><th>Resource</th><th>Assigned</th><th class="num">Full days</th><th class="num">Partial days</th><th class="num">Leave days</th><th class="num">Holidays</th><th class="num">Unbillable days</th><th class="num">Billable hours</th></tr></thead>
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
  else showToast('Choose "Save as PDF" in the print dialog');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});

document.getElementById('clearMonthBtn').addEventListener('click', () => {
  const monthKey = getCurrentMonthKey();
  const label = formatMonthLabel(currentYear, currentMonth);
  const confirmed = confirm(
    `Clear all data for ${label}?\n\n` +
    'Removes every billing override, fine-tune, leave and holiday for this month. ' +
    'Your resources and other months are kept.'
  );
  if (!confirmed) return;
  delete state.monthDataByKey[monthKey];
  saveState();
  renderAll();
  showToast(`${label} cleared`);
});

/* =========================================================
   INIT
   ========================================================= */

const THEME_STORAGE_KEY = 'capacityLedgerTheme';

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.getElementById('themeToggleBtn').textContent = theme === 'dark' ? '☀️' : '🌙';
}

function initTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(saved || (prefersDark ? 'dark' : 'light'));
}

document.getElementById('themeToggleBtn').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  localStorage.setItem(THEME_STORAGE_KEY, next);
});

function init() {
  initTheme();
  currentYear = today.getFullYear();
  currentMonth = today.getMonth();
  let savedTab = null;
  try { savedTab = localStorage.getItem(ACTIVE_TAB_STORAGE_KEY); } catch (err) { /* storage optional */ }
  setActiveTab(savedTab || 'resources');
  renderAll();
}

// Left open overnight, the "today" highlight and the bulk-adjust default date would go stale.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && refreshToday()) renderCalendarTab();
});

init();
