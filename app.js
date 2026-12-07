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

/** Team-wide preferences, edited from the Settings dialog and saved with the data. */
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
  if (monthData.lastBulkAdjust || monthData.locked) return false;
  const hasKeys = obj => !!obj && Object.keys(obj).length > 0;
  if (hasKeys(monthData.leaves) || hasKeys(monthData.holidays) || hasKeys(monthData.resourceTargets)) return false;
  return Object.values(monthData.resourceOverrides).every(o =>
    o.month !== 'partial' && !o.unbillableMonth && !hasKeys(o.weekOverrides) && !hasKeys(o.dayOverrides)
    && !hasKeys(o.dayAdjustments) && !hasKeys(o.unbillableWeeks));
}

function serializeState(space, source = state) {
  const monthDataByKey = {};
  Object.keys(source.monthDataByKey).forEach(key => {
    if (!isPristineMonth(source.monthDataByKey[key])) monthDataByKey[key] = source.monthDataByKey[key];
  });
  return JSON.stringify({ ...source, monthDataByKey }, null, space);
}

function saveState() {
  // View only: the change stays on screen for this visit and is gone after a refresh.
  if (!editMode) { noteViewerChange(); return; }
  writeLocal();
  scheduleCloudPush();
}

function noteViewerChange() {
  if (viewerDirty) return;
  viewerDirty = true;
  renderBanner();
}

function writeLocal() {
  try {
    localStorage.setItem(STORAGE_KEY, serializeState());
  } catch (err) {
    // Quota exceeded, or storage blocked (private mode / disabled cookies).
    console.error('Failed to save data.', err);
    if (!storageWarningShown) {
      storageWarningShown = true;
      showToast('Could not save to this browser — changes still go to the cloud.');
    }
  }
}

/* ---- Cloud sync ----
   Anyone can open the plan and look around. Until the team passcode is entered (the key
   button; the server checks it, it is never in this source) the app is view only: changes
   show on screen but are never saved, here or in the cloud, and a refresh resets them.
   In edit mode every change is saved in this browser at once, then sent to the team database
   (Turso, through netlify/functions/state.mjs on the same site) a moment later. Each save names
   the cloud revision it was based on; if someone else saved in between, the function refuses
   it and the user picks which copy to keep, so neither is lost silently. */

const CLOUD_STORAGE_KEY = 'capacityLedgerCloud';
const PASSCODE_STORAGE_KEY = 'capacityLedgerPasscode';
// The function runs on Netlify. A copy served from GitHub Pages (static only) calls it there;
// the function allows that one origin.
const CLOUD_URL = location.hostname.endsWith('github.io')
  ? 'https://ckresourceplanner.netlify.app/api/state'
  : '/api/state';
const CLOUD_PUSH_DELAY = 1500;

/** revision: the cloud copy this browser last matched; pending: changes the cloud doesn't have yet. */
const cloud = loadCloud();
let passcode = loadPasscode();
let cloudStatus = 'synced';
let cloudTimer = null;
let cloudBusy = false;
let cloudAgain = false;
let cloudEdits = 0; // bumped by every local save; a push only clears `pending` if nothing changed meanwhile
let editMode = false;   // true once the server accepts the passcode (or the site has none)
let viewerDirty = false; // view only, and something was changed on screen
let modeChecked = false; // the server has answered once (avoids a "view only" flash for a remembered passcode)

function loadCloud() {
  try {
    const saved = JSON.parse(localStorage.getItem(CLOUD_STORAGE_KEY));
    if (saved && typeof saved === 'object') {
      return { revision: Number.isInteger(saved.revision) ? saved.revision : 0, pending: !!saved.pending };
    }
  } catch (err) { /* first visit */ }
  // First visit: anything already in this browser counts as unsent until it matches the cloud.
  return { revision: 0, pending: hasLocalData() };
}

function loadPasscode() {
  try {
    return localStorage.getItem(PASSCODE_STORAGE_KEY) || sessionStorage.getItem(PASSCODE_STORAGE_KEY) || '';
  } catch (err) {
    return '';
  }
}

/** Kept for this tab only, unless the person ticks "Remember on this device". */
function storePasscode(value, remember) {
  passcode = value;
  try {
    localStorage.removeItem(PASSCODE_STORAGE_KEY);
    sessionStorage.removeItem(PASSCODE_STORAGE_KEY);
    if (value) (remember ? localStorage : sessionStorage).setItem(PASSCODE_STORAGE_KEY, value);
  } catch (err) { /* asked again next visit */ }
}

function storeCloud() {
  try { localStorage.setItem(CLOUD_STORAGE_KEY, JSON.stringify(cloud)); } catch (err) { /* sync still works for this session */ }
}

/** synced | saving | offline | conflict. Sync runs quietly; only trouble is shown. */
function setCloudStatus(status) {
  if (status === 'offline' && cloudStatus !== 'offline') {
    showToast("Can't reach the cloud. Changes are kept here and sent when it's back.");
  }
  cloudStatus = status;
}

async function cloudFetch(method, body, keepalive = false) {
  const res = await fetch(CLOUD_URL, {
    method,
    keepalive,
    cache: 'no-store',
    headers: { ...(passcode ? { Authorization: `Bearer ${passcode}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function scheduleCloudPush() {
  cloudEdits++;
  cloud.pending = true;
  storeCloud();
  setCloudStatus('saving');
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(pushToCloud, CLOUD_PUSH_DELAY);
}

async function pushToCloud(keepalive = false) {
  clearTimeout(cloudTimer);
  cloudTimer = null;
  if (!cloud.pending) return;
  if (cloudBusy) { cloudAgain = true; return; }
  cloudBusy = true;
  const sent = cloudEdits;
  try {
    const res = await cloudFetch('PUT', { baseRevision: cloud.revision, state: JSON.parse(serializeState()) }, keepalive);
    if (res.status === 200) {
      cloud.revision = res.data.revision;
      if (cloudEdits === sent) cloud.pending = false;
      storeCloud();
      setCloudStatus(cloud.pending ? 'saving' : 'synced');
    } else {
      handleCloudFailure(res.status);
    }
  } catch (err) {
    setCloudStatus('offline');
  } finally {
    cloudBusy = false;
  }
  if (cloudAgain) {
    cloudAgain = false;
    pushToCloud();
  } else if (cloudStatus === 'conflict') {
    pullFromCloud();
  }
}

function handleCloudFailure(status) {
  if (status === 409) setCloudStatus('conflict');
  else if (status === 401) {
    // The passcode was changed while editing. Unsent changes stay in this browser and go up
    // once the new passcode is entered.
    storePasscode('', false);
    setEditMode(false);
    setCloudStatus('synced');
    showPasscodeDialog('The passcode has changed. Enter the new one to save your changes.');
  } else setCloudStatus('offline');
}

function setEditMode(on) {
  editMode = on;
  const btn = document.getElementById('editKeyBtn');
  btn.classList.toggle('is-editing', on);
  btn.setAttribute('aria-pressed', String(on));
  btn.querySelector('span').textContent = on ? 'Editing' : 'Edit';
  btn.title = on ? 'Editing: changes are saved for everyone. Click to go back to view only on this device.'
    : 'View only. Enter the passcode to make changes that are saved.';
  renderBanner();
}

function showPasscodeDialog(message) {
  if (!document.getElementById('modalRoot').hidden) closeModal();
  document.getElementById('app').inert = true;
  document.getElementById('lockScreen').hidden = false;
  const error = document.getElementById('lockError');
  error.textContent = message || '';
  error.hidden = !message;
  document.getElementById('lockInput').focus();
}

function hidePasscodeDialog() {
  document.getElementById('lockScreen').hidden = true;
  document.getElementById('app').inert = false;
  document.getElementById('editKeyBtn').focus();
}

/** Brings this browser up to date. Waits while a dialog is open so it never swaps data mid-edit,
    and leaves a view-only visitor's on-screen changes alone until they refresh. */
async function pullFromCloud() {
  if (cloudBusy || !document.getElementById('modalRoot').hidden || (!editMode && viewerDirty)) return;
  let res;
  try {
    res = await cloudFetch('GET');
  } catch (err) {
    setCloudStatus('offline');
    return;
  }
  if (res.status === 401 && passcode) {
    // A remembered passcode that no longer works: carry on as a viewer.
    storePasscode('', false);
    showToast('The passcode has changed. You can view the plan; enter the new passcode to edit.');
    pullFromCloud();
    return;
  }
  if (res.status !== 200) { handleCloudFailure(res.status); return; }
  modeChecked = true;
  if (res.data.canEdit !== editMode || !editMode) setEditMode(!!res.data.canEdit);
  if (editMode) reconcileWithCloud(res.data);
  else showCloudCopy(res.data);
}

/** View only: show the cloud copy without touching anything this browser has saved. */
function showCloudCopy(remote) {
  setCloudStatus('synced');
  if (!remote.state || sameData(remote.state)) return;
  state = normalizeState(remote.state);
  undoStack.length = 0;
  renderAll();
  renderUndoButton();
}

/** Passcode accepted: drop any view-only changes and pick up this browser's saved copy, which may hold unsent edits. */
function startEditing(remote) {
  setEditMode(true);
  if (viewerDirty) undoStack.length = 0;
  viewerDirty = false;
  state = loadState();
  renderAll();
  renderUndoButton();
  reconcileWithCloud(remote);
}

function reconcileWithCloud(remote) {
  if (remote.revision === cloud.revision || !remote.state) {
    // Nothing new in the cloud (or it is still empty): send ours if there is anything to send.
    cloud.revision = remote.revision;
    storeCloud();
    if (cloud.pending) pushToCloud();
    else setCloudStatus('synced');
  } else if (!cloud.pending || sameData(remote.state)) {
    applyCloudCopy(remote);
  } else {
    openCloudChoice(remote);
  }
}

/** `undoLabel` keeps the replaced copy on the undo stack (an explicit choice); otherwise undo history
    is dropped, since undoing to a snapshot from before the update would quietly overwrite it. */
function applyCloudCopy(remote, undoLabel) {
  const changed = !sameData(remote.state);
  const replacedSomething = hasLocalData(); // a first visit just loads the plan, nothing to announce
  if (changed && undoLabel) pushUndo(undoLabel);
  else if (changed) undoStack.length = 0;
  state = normalizeState(remote.state);
  cloud.revision = remote.revision;
  cloud.pending = false;
  storeCloud();
  writeLocal();
  setCloudStatus('synced');
  if (!changed) return;
  renderAll();
  renderUndoButton();
  if (undoLabel) showToast('Loaded the cloud copy', UNDO_TOAST);
  else if (replacedSomething) showToast('Updated with the latest changes from the cloud');
}

/** JSON with sorted keys, where an empty object counts as absent: the database keeps no empty rows. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter(k => !(value[k] && typeof value[k] === 'object' && !Array.isArray(value[k]) && !Object.keys(value[k]).length))
      .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameData(remoteState) {
  return canonicalJson(JSON.parse(serializeState())) === canonicalJson(JSON.parse(serializeState(undefined, normalizeState(remoteState))));
}

function hasLocalData() {
  return state.resourceList.length > 0 || Object.keys(JSON.parse(serializeState()).monthDataByKey).length > 0;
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
        endDate: isDateKey(r.endDate) ? r.endDate : null,
        dayHours: typeof r.dayHours === 'number' && r.dayHours > 0 && r.dayHours <= 24 ? r.dayHours : null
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
  if (raw.locked) result.locked = true;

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

/** A person's own full day (their contract, e.g. 6h) when set, else the team default from Settings. */
function fullDayHours(resourceId) {
  const resource = resourceId ? state.resourceList.find(r => r.id === resourceId) : null;
  return resource && resource.dayHours > 0 ? resource.dayHours : getSettings().fullDayHours;
}

function partialDayHours(resourceId) {
  return Math.round(fullDayHours(resourceId) * getSettings().partialDayPercent / 100 * 1000) / 1000;
}

/** Hours a Full or Partial billing day is worth, per the Settings dialog (8h / 4h by default). */
function baseHoursFor(billingType, resourceId) {
  return billingType === 'full' ? fullDayHours(resourceId) : partialDayHours(resourceId);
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
    const baseHours = baseHoursFor(weekendOverride, resourceId);
    const adjustment = override.dayAdjustments[dateStr] || 0;
    const hours = Math.max(0, roundToQuarter(baseHours + adjustment));
    return { status: 'working', hours, billingType: weekendOverride, baseHours, adjustment };
  }

  const billingType = resolveBillingType(monthKey, resourceId, dateStr, weekNum);
  const baseHours = baseHoursFor(billingType, resourceId);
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

/** For display of derived figures like pace: nearest 15 minutes, so "-9.909h" reads "-10h". */
function toQuarterHour(value) {
  return Math.round(value * 4) / 4;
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
  renderBanner();
  applyLockState();
  restoreFocus(focusKey);
  pendingFocusSelector = null;
}

/* ---- Closed months: a month marked closed is read-only until it is reopened ---- */

function isMonthLocked(monthKey = getCurrentMonthKey()) {
  return !!(state.monthDataByKey[monthKey] && state.monthDataByKey[monthKey].locked);
}

/** False, with a toast saying why, when the month in view is closed. Guards every editing dialog. */
function canEdit(monthKey = getCurrentMonthKey()) {
  if (!isMonthLocked(monthKey)) return true;
  showToast(`${formatMonthLabel(Number(monthKey.slice(0, 4)), Number(monthKey.slice(5)) - 1)} is closed. Reopen it to make changes.`);
  return false;
}

// Controls that change the month's plan. Navigation, filters, views, exports and Help stay usable.
const LOCKABLE = [
  '#addResourceForm input', '#addResourceForm button', '#addLeaveForm input', '#addLeaveForm select', '#addLeaveForm button',
  '#addHolidayForm input', '#addHolidayForm button', '#leaveQuick button', '#leaveColorPicker button',
  '.resource-card input', '.resource-card select', '.resource-card button', '#copyPrevMonthBtn', '#bulkAdjustBtn',
  '#clearMonthBtn', '#splitTargetsBtn', '#matchTargetsBtn', '#clearTargetsBtn', '#peopleTable input',
  '#leaveList button', '#holidayList button'
].join(', ');

function applyLockState() {
  const locked = isMonthLocked();
  document.body.classList.toggle('month-locked', locked);
  const btn = document.getElementById('lockMonthBtn');
  btn.querySelector('span').textContent = locked ? 'Reopen month' : 'Close month';
  btn.title = locked ? 'Allow changes to this month again' : 'Mark this month final: nothing in it can be changed until it is reopened';
  document.querySelectorAll(LOCKABLE).forEach(el => {
    if (locked && !el.disabled) { el.disabled = true; el.dataset.lockedOff = '1'; }
    else if (!locked && el.dataset.lockedOff) { el.disabled = false; delete el.dataset.lockedOff; }
  });
}

function toggleMonthLock() {
  const monthKey = getCurrentMonthKey();
  const label = formatMonthLabel(currentYear, currentMonth);
  const locking = !isMonthLocked(monthKey);
  if (locking && !confirm(`Close ${label}?\n\nNo one can change its billing, leave, holidays or targets until it is reopened. Reports and views still work.`)) return;
  pushUndo(locking ? `Close ${label}` : `Reopen ${label}`);
  const monthData = getMonthData(monthKey);
  if (locking) monthData.locked = true;
  else delete monthData.locked;
  saveState();
  renderAll();
  showToast(locking ? `${label} closed` : `${label} reopened`, UNDO_TOAST);
}

/** Banners above every tab: view only, a closed month, or a welcome for an empty plan. */
function renderBanner() {
  const el = document.getElementById('pageBanner');
  const label = formatMonthLabel(currentYear, currentMonth);
  const items = [];
  if (!editMode && (modeChecked || !passcode)) {
    items.push(viewerDirty
      ? `<div class="page-banner is-warn">${svgIcon('key')}<div><strong>Not saved.</strong> You're viewing, so your changes only show here and a refresh resets them. Enter the passcode to edit for real.</div>
        <button type="button" class="soft-btn btn-sm" data-edit-key>Enter passcode</button></div>`
      : `<div class="page-banner">${svgIcon('key')}<div><strong>View only.</strong> Look around and try things: nothing is saved. Enter the passcode to make changes for everyone.</div>
        <button type="button" class="soft-btn btn-sm" data-edit-key>Enter passcode</button></div>`);
  }
  if (isMonthLocked()) {
    items.push(`<div class="page-banner is-locked">${svgIcon('lock')}<div><strong>${label} is closed.</strong> Its figures are final, so editing is off. Views and reports still work.</div>
      <button type="button" class="soft-btn btn-sm" data-toggle-lock>Reopen month</button></div>`);
  } else if (editMode && !state.resourceList.length) {
    items.push(`<div class="page-banner">${svgIcon('flag')}<div><strong>New here?</strong> Set the month's target, add your people, then add holidays and leave. Help walks through it in five steps.</div>
      <button type="button" class="soft-btn btn-sm" data-goto="help">Open Help</button>
      <button type="button" class="soft-btn btn-sm" data-open-settings>Settings</button></div>`);
  }
  el.innerHTML = items.join('');
  el.hidden = !items.length;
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
   SHARED VIEW HELPERS (Resources, Calendar, Leaves)
   ========================================================= */

function pluralize(n, one, many) {
  return `${n} ${n === 1 ? one : (many || one + 's')}`;
}

/** One KPI tile — the same markup the Calculations dashboard uses. */
function kpiHtml(c) {
  return `
    <div class="kpi${c.tone ? ' tone-' + c.tone : ''}"${c.accent ? ` style="--kpi-accent:${c.accent}"` : ''}>
      <div class="kpi-label"><span>${escapeHtml(c.label)}</span>${c.pill ? `<span class="pill pill-${c.pill.tone}">${escapeHtml(c.pill.text)}</span>` : ''}</div>
      <div class="kpi-value">${escapeHtml(c.value)}${c.unit ? `<small>${escapeHtml(c.unit)}</small>` : ''}</div>
      ${c.meter != null ? meterHtml(c.meter, c.meterGoal, c.meterLabel) : ''}
      <div class="kpi-sub">${escapeHtml(c.sub)}</div>
      ${c.action || ''}
    </div>`;
}

function initialsFor(name) {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : words[0].slice(0, 2);
  return letters.toUpperCase();
}

/** White or near-black text, whichever has more contrast on `hex` (WCAG relative luminance). */
function readableInk(hex) {
  const c = safeColor(hex, RESOURCE_COLORS[0]);
  const channel = i => {
    const v = parseInt(c.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  const onWhite = 1.05 / (lum + 0.05);
  const onDark = (lum + 0.05) / 0.0619; // #171C2C
  return onWhite >= onDark ? '#FFFFFF' : '#171C2C';
}

function avatarHtml(resource, cls = 'avatar-sm') {
  const color = getResourceColor(resource.id);
  return `<span class="${cls}" style="background:${color};color:${readableInk(color)}" aria-hidden="true">${escapeHtml(initialsFor(resource.name))}</span>`;
}

/** Noon, so stepping a day at a time never trips over a DST change at midnight. */
function dateFromKey(dateStr) {
  return new Date(dateStr + 'T12:00:00');
}

function addDays(dateStr, n) {
  const d = dateFromKey(dateStr);
  d.setDate(d.getDate() + n);
  return dateKeyFromDate(d);
}

function shortDay(dateStr) {
  return dateFromKey(dateStr).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

function formatRange(startStr, endStr) {
  return startStr === endStr ? shortDay(startStr) : `${shortDay(startStr)} – ${shortDay(endStr)}`;
}

const weeksByMonth = new Map();

/** Week-of-month for any date, not just the month on screen. Calendar weeks never change, so they're cached. */
function weekNumFor(dateObj) {
  const key = getMonthKey(dateObj.getFullYear(), dateObj.getMonth());
  if (!weeksByMonth.has(key)) weeksByMonth.set(key, buildCalendarWeeks(dateObj.getFullYear(), dateObj.getMonth()));
  return getWeekNumberForDate(dateObj, weeksByMonth.get(key));
}

/* These read saved months directly, so looking ahead or back never creates month data. */
function holidayOn(dateStr) {
  const md = state.monthDataByKey[dateStr.slice(0, 7)];
  return (md && md.holidays[dateStr]) || null;
}

function leaveOn(dateStr, resourceId) {
  const md = state.monthDataByKey[dateStr.slice(0, 7)];
  return (md && md.leaves[dateStr] && md.leaves[dateStr][resourceId]) || null;
}

function isWorkingDate(dateStr) {
  return !isWeekend(dateFromKey(dateStr)) && !holidayOn(dateStr);
}

/**
 * A person's base billing on a weekday (no fine-tunes), the way the dashboard prices leave.
 * `ignoreLeave` answers "what does leave here cost", `ignoreHoliday` "what does a holiday here cost".
 */
function baseBillingOn(resource, dateStr, opts = {}) {
  const dateObj = dateFromKey(dateStr);
  if (isWeekend(dateObj) || !isResourceAssigned(resource, dateStr)) return 0;
  if (!opts.ignoreHoliday && holidayOn(dateStr)) return 0;
  if (!opts.ignoreLeave && leaveOn(dateStr, resource.id)) return 0;
  const monthKey = dateStr.slice(0, 7);
  const weekNum = weekNumFor(dateObj);
  if (isResourceUnbillable(monthKey, resource.id, weekNum)) return 0;
  return baseHoursFor(resolveBillingType(monthKey, resource.id, dateStr, weekNum), resource.id);
}

function holidayCost(dateStr) {
  return roundToQuarter(state.resourceList.reduce((sum, r) => sum + baseBillingOn(r, dateStr, { ignoreHoliday: true }), 0));
}

/**
 * Leave the way people talk about it: runs of days with the same person, type and colour.
 * A run carries on over weekends and public holidays, so Fri + Mon reads as one entry.
 */
function collectLeaveRanges(startStr, endStr) {
  const ranges = [];
  const open = new Map();
  for (let dateStr = startStr; dateStr <= endStr; dateStr = addDays(dateStr, 1)) {
    const md = state.monthDataByKey[dateStr.slice(0, 7)];
    const entries = (md && md.leaves[dateStr]) || {};
    const seen = new Set();
    Object.keys(entries).forEach(resourceId => {
      const resource = state.resourceList.find(r => r.id === resourceId);
      if (!resource) return;
      const entry = entries[resourceId];
      const label = entry.label || 'Leave';
      const color = safeColor(entry.color, LEAVE_COLORS[0]);
      const key = `${resourceId}|${label}|${color}`;
      seen.add(key);
      let range = open.get(key);
      if (!range) {
        range = { resource, label, color, start: dateStr, end: dateStr, dates: [] };
        open.set(key, range);
        ranges.push(range);
      }
      range.end = dateStr;
      range.dates.push(dateStr);
    });
    if (isWorkingDate(dateStr)) open.forEach((range, key) => { if (!seen.has(key)) open.delete(key); });
  }
  ranges.forEach(range => {
    range.workingDays = range.dates.filter(isWorkingDate).length;
    range.hours = roundToQuarter(range.dates.reduce((sum, d) => sum + baseBillingOn(range.resource, d, { ignoreLeave: true }), 0));
  });
  return ranges.sort((a, b) => a.start.localeCompare(b.start) || a.resource.name.localeCompare(b.resource.name));
}

/** First working day after a leave run that the person isn't also away. */
function backOn(range) {
  let d = addDays(range.end, 1);
  for (let i = 0; i < 90 && (!isWorkingDate(d) || leaveOn(d, range.resource.id)); i++) d = addDays(d, 1);
  return d;
}

function removeLeaveRange(range) {
  pushUndo(`Remove ${range.resource.name}'s ${range.label}`);
  range.dates.forEach(dateStr => {
    const md = state.monthDataByKey[dateStr.slice(0, 7)];
    if (!md || !md.leaves[dateStr]) return;
    delete md.leaves[dateStr][range.resource.id];
    if (!Object.keys(md.leaves[dateStr]).length) delete md.leaves[dateStr];
  });
  saveState();
  renderAll();
  showToast(`Removed ${range.resource.name}'s ${range.label} (${pluralize(range.dates.length, 'day')})`, UNDO_TOAST);
}

/* =========================================================
   RENDER: RESOURCES TAB
   ========================================================= */

let resourceFilter = '';
let resourceSort = 'order'; // 'order' | 'name' | 'hours' | 'util' | 'leave'

function renderResourcesTab() {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  const stats = new Map(matrix.rows.map(row => [row.resource.id, summarizeRow(row, capacity, null)]));
  const team = sumStats(Array.from(stats.values()));
  const dates = capacity.orderedDates;
  const ctx = {
    monthKey, monthData, capacity, matrix, stats, team,
    targets: getResourceTargets(monthData),
    goal: getSettings().utilizationGoal,
    monthStartStr: dates[0].dateStr,
    monthEndStr: dates[dates.length - 1].dateStr,
    todayStr: dateKeyFromDate(today)
  };

  const hasPeople = state.resourceList.length > 0;
  document.getElementById('resourceEmptyState').hidden = hasPeople;

  const query = resourceFilter.trim().toLowerCase();
  let people = state.resourceList.filter(r => !query || r.name.toLowerCase().includes(query));
  // People not on the project this month always sort last: they have nothing to rank on.
  const activeFirst = (a, b) => Number(!stats.has(a.id)) - Number(!stats.has(b.id));
  const stat = (r, key, fallback) => (stats.has(r.id) && stats.get(r.id)[key] != null ? stats.get(r.id)[key] : fallback);
  const sorters = {
    name: (a, b) => a.name.localeCompare(b.name),
    hours: (a, b) => activeFirst(a, b) || stat(b, 'billableHours', 0) - stat(a, 'billableHours', 0),
    util: (a, b) => activeFirst(a, b) || stat(a, 'utilization', Infinity) - stat(b, 'utilization', Infinity),
    leave: (a, b) => activeFirst(a, b) || stat(b, 'leaveDays', 0) - stat(a, 'leaveDays', 0)
  };
  if (sorters[resourceSort]) people = people.slice().sort((a, b) => sorters[resourceSort](a, b) || a.name.localeCompare(b.name));

  const filterEmpty = document.getElementById('resourceFilterEmpty');
  filterEmpty.hidden = !(query && hasPeople && !people.length);
  filterEmpty.textContent = `No one matches "${resourceFilter.trim()}".`;

  const listEl = document.getElementById('resourceList');
  listEl.innerHTML = '';
  people.forEach(resource => listEl.appendChild(buildResourceCard(resource, ctx)));
  applyLockState();
}

function resourceBadges(resource, override, active, ctx) {
  const fmt = dateStr => formatShortDate(dateFromKey(dateStr));
  if (!active) {
    if (resource.startDate && resource.startDate > ctx.monthEndStr) return [{ text: `Starts ${fmt(resource.startDate)}`, tone: 'neutral' }];
    if (resource.endDate && resource.endDate < ctx.monthStartStr) return [{ text: `Ended ${fmt(resource.endDate)}`, tone: 'neutral' }];
    return [{ text: 'Not assigned', tone: 'neutral' }];
  }
  // A status first, so the cards can be scanned: against the person's target when one is set,
  // else against the utilization goal. Then only what's out of the ordinary.
  const badges = [];
  const s = ctx.stats.get(resource.id);
  const target = ctx.targets[resource.id];
  if (typeof target === 'number') {
    const v = toQuarterHour(s.billableHours - target);
    badges.push(v >= 0 ? { text: 'On target', tone: 'pos' } : { text: `${formatSigned(v)}h vs target`, tone: 'neg' });
  } else if (s && s.utilization != null) {
    const pct = Math.round(s.utilization * 100);
    badges.push(pct >= ctx.goal ? { text: 'On track', tone: 'pos' } : { text: `Under goal · ${pct}%`, tone: 'warn' });
  }
  if (override.unbillableMonth) badges.push({ text: 'Unbillable this month', tone: 'warn' });
  const unbillableWeeks = Object.keys(override.unbillableWeeks).length;
  if (!override.unbillableMonth && unbillableWeeks) badges.push({ text: `${pluralize(unbillableWeeks, 'week')} unbillable`, tone: 'warn' });
  if (resource.startDate && resource.startDate > ctx.monthStartStr) {
    badges.push({ text: `${resource.startDate > ctx.todayStr ? 'Joins' : 'Joined'} ${fmt(resource.startDate)}`, tone: 'neutral' });
  }
  if (resource.endDate && resource.endDate < ctx.monthEndStr) {
    badges.push({ text: `${resource.endDate >= ctx.todayStr ? 'Rolls off' : 'Rolled off'} ${fmt(resource.endDate)}`, tone: 'neutral' });
  }
  const todayInMonth = ctx.todayStr >= ctx.monthStartStr && ctx.todayStr <= ctx.monthEndStr;
  if (todayInMonth && isWorkingDate(ctx.todayStr) && leaveOn(ctx.todayStr, resource.id)) badges.push({ text: 'On leave today', tone: 'neg' });
  else {
    // Leave later this week (through Sunday), so a manager sees it coming.
    const sunday = addDays(ctx.todayStr, 6 - ((today.getDay() + 6) % 7));
    for (let d = addDays(ctx.todayStr, 1); d <= sunday; d = addDays(d, 1)) {
      if (isWorkingDate(d) && leaveOn(d, resource.id)) { badges.push({ text: `Leave ${shortDay(d).split(',')[0]}`, tone: 'neutral' }); break; }
    }
  }
  return badges;
}

function resourceStatsHtml(resource, s, ctx) {
  const id = resource.id;
  const target = typeof ctx.targets[id] === 'number' ? ctx.targets[id] : null;
  const variance = target == null ? null : roundToQuarter(s.billableHours - target);
  const pctVal = s.utilization == null ? null : Math.round(s.utilization * 100);
  const utilCls = pctVal == null ? '' : (pctVal >= ctx.goal ? 'high' : (pctVal >= ctx.goal - 15 ? '' : 'low'));
  const leaveChips = Array.from(s.leaveGroups.values()).map(g =>
    `<span class="leave-chip" style="--chip:${g.color}" title="${escapeAttr(g.dates.map(formatShortDate).join(', '))}">${escapeHtml(g.label)} ×${g.dates.length}</span>`).join('');
  const tiles = [
    {
      label: 'Planned', value: `${formatHours(s.billableHours)}h`,
      sub: `of ${formatHours(s.maxHours)}h allocated${s.otHours ? ` · ${formatHours(s.otHours)}h weekend` : ''}`
    },
    {
      label: 'Days worked', value: `${s.workedDays}<span class="num-of"> / ${s.availableDays}</span>`, raw: true,
      sub: `${s.fullDays} full · ${s.partialDays} partial${s.unbillableDays ? ` · ${s.unbillableDays} unbillable` : ''}`
    },
    {
      label: 'Leave', value: s.leaveDays ? `${s.leaveDays}d` : '0',
      sub: s.leaveDays ? `${formatHours(s.leaveHours)}h of billing lost` : 'None booked',
      extra: leaveChips ? `<div class="leave-chips start">${leaveChips}</div>` : ''
    },
    {
      label: 'Utilization', value: pctVal == null ? '—' : `${pctVal}%`,
      extra: pctVal == null ? '' : `<div class="util-track"><div class="util-fill ${utilCls}" style="width:${Math.min(100, pctVal)}%"></div><i class="util-goal" style="left:${ctx.goal}%"></i></div>`,
      sub: `Goal ${ctx.goal}%`
    },
    {
      label: 'Target', value: target == null ? '—' : `${formatHours(target)}h`,
      sub: variance == null ? 'Set one in Calculations' : `<span class="${variance >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(variance)}h</span> plan vs target`,
      rawSub: variance != null
    }
  ];
  const rate = getRate(id);
  if (hasRates()) {
    tiles.push({
      label: 'Value', value: rate == null ? '—' : formatMoney(s.billableHours * rate),
      sub: rate == null ? 'No rate set' : `${formatMoney(rate)} per hour`
    });
  }
  return `<div class="rc-stats">${tiles.map(t => `
    <div class="rc-stat">
      <span class="rc-stat-label">${t.label}</span>
      <span class="rc-stat-value">${t.raw ? t.value : escapeHtml(t.value)}</span>
      ${t.extra || ''}
      <span class="rc-stat-sub">${t.rawSub ? t.sub : escapeHtml(t.sub)}</span>
    </div>`).join('')}</div>`;
}

function resourceStripHtml(resource, row, s, ctx) {
  const summary = `${resource.name} in ${formatMonthLabel(currentYear, currentMonth)}: ${pluralize(s.workedDays, 'working day')}, `
    + `${pluralize(s.leaveDays, 'leave day')}, ${pluralize(s.holidayDays, 'holiday')}, ${pluralize(s.unbillableDays, 'unbillable day')}.`;
  const cells = ctx.capacity.orderedDates.map((day, i) => {
    const c = describeCell(row.cells[i], day);
    const tip = `${shortDay(day.dateStr)}: ${c.tip}. Click to edit the day.`;
    return `<span class="rc-day ${c.cls}${day.dateStr === ctx.todayStr ? ' is-today' : ''}" data-strip-date="${day.dateStr}"`
      + `${c.style ? ` style="${c.style}"` : ''} title="${escapeAttr(tip)}"><small>${day.dateObj.getDate()}</small><b>${c.text}</b></span>`;
  }).join('');
  return `<div class="rc-strip-wrap"><div class="rc-strip" role="img" aria-label="${escapeAttr(summary)}">${cells}</div></div>`;
}

function buildResourceCard(resource, ctx) {
  const { monthKey, capacity, matrix, stats } = ctx;
  const override = getResourceOverride(monthKey, resource.id);
  const row = matrix.byId.get(resource.id);
  const active = !!row;
  const s = active ? stats.get(resource.id) : null;
  const monthLabel = formatMonthLabel(currentYear, currentMonth);
  const color = getResourceColor(resource.id);

  const card = document.createElement('article');
  card.className = 'resource-card' + (active ? '' : ' is-inactive');
  card.setAttribute('aria-label', resource.name);

  /* ---- Head: avatar, name, badges, actions ---- */
  const head = document.createElement('div');
  head.className = 'rc-head';

  const avatar = document.createElement('label');
  avatar.className = 'rc-avatar';
  avatar.style.background = color;
  avatar.style.color = readableInk(color);
  avatar.title = 'Change colour';
  const initials = document.createElement('span');
  initials.setAttribute('aria-hidden', 'true');
  initials.textContent = initialsFor(resource.name);
  avatar.appendChild(initials);
  const colorInput = document.createElement('input');
  colorInput.type = 'color';
  colorInput.className = 'rc-color-input';
  colorInput.value = color;
  colorInput.setAttribute('aria-label', `${resource.name} colour`);
  colorInput.dataset.focusKey = `color-${resource.id}`;
  colorInput.addEventListener('input', () => {
    resource.color = colorInput.value;
    avatar.style.background = colorInput.value;
    avatar.style.color = readableInk(colorInput.value);
    saveState();
    // Not this tab: rebuilding the card would close the colour picker mid-drag.
    renderCalendarTab();
    renderLeavesTab();
    renderCalcTab();
  });
  avatar.appendChild(colorInput);
  head.appendChild(avatar);

  const title = document.createElement('div');
  title.className = 'rc-title';
  const nameRow = document.createElement('div');
  nameRow.className = 'rc-name-row';
  const nameInput = document.createElement('input');
  nameInput.className = 'resource-name-input';
  nameInput.value = resource.name;
  nameInput.maxLength = 60;
  nameInput.setAttribute('aria-label', 'Resource name');
  nameInput.dataset.focusKey = `name-${resource.id}`;
  nameInput.addEventListener('change', () => {
    const name = nameInput.value.trim();
    if (!name || name === resource.name) { nameInput.value = resource.name; return; }
    pushUndo(`Rename ${resource.name}`);
    resource.name = name;
    saveState();
    renderAll();
  });
  nameRow.appendChild(nameInput);
  const badges = document.createElement('div');
  badges.className = 'rc-badges';
  badges.innerHTML = resourceBadges(resource, override, active, ctx)
    .map(b => `<span class="pill pill-${b.tone}">${escapeHtml(b.text)}</span>`).join('');
  nameRow.appendChild(badges);
  title.appendChild(nameRow);
  const sub = document.createElement('div');
  sub.className = 'rc-sub';
  sub.textContent = active ? describeBillingDefault(monthKey, resource) : `Not on the project in ${monthLabel}`;
  title.appendChild(sub);
  head.appendChild(title);

  const actions = document.createElement('div');
  actions.className = 'rc-actions';

  const monthSelect = document.createElement('select');
  monthSelect.className = 'month-default-select';
  monthSelect.innerHTML = `
    <option value="full">Full days (${formatHours(fullDayHours(resource.id))}h)</option>
    <option value="partial">Partial days (${formatHours(partialDayHours(resource.id))}h)</option>
    <option value="unbillable">Unbillable this month</option>
  `;
  monthSelect.value = override.unbillableMonth ? 'unbillable' : override.month;
  monthSelect.disabled = !active;
  monthSelect.title = `Default billing for ${monthLabel}`;
  monthSelect.setAttribute('aria-label', `${resource.name} billing default for ${monthLabel}`);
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
    renderAll();
  });
  actions.appendChild(monthSelect);

  const amendBtn = document.createElement('button');
  amendBtn.type = 'button';
  amendBtn.className = 'soft-btn btn-sm';
  amendBtn.innerHTML = `${svgIcon('sliders')}<span>Amend</span>`;
  amendBtn.title = 'Change billing, effort or leave over a date range';
  amendBtn.setAttribute('aria-label', `Amend ${resource.name}`);
  amendBtn.dataset.focusKey = `amend-${resource.id}`;
  amendBtn.disabled = !active;
  amendBtn.addEventListener('click', () => openAmendModal(resource.id, null));
  actions.appendChild(amendBtn);

  const leaveBtn = document.createElement('button');
  leaveBtn.type = 'button';
  leaveBtn.className = 'soft-btn btn-sm';
  leaveBtn.innerHTML = `${svgIcon('calendarX')}<span>Leave</span>`;
  leaveBtn.title = `Book leave for ${resource.name}`;
  leaveBtn.setAttribute('aria-label', `Book leave for ${resource.name}`);
  leaveBtn.dataset.focusKey = `leave-${resource.id}`;
  leaveBtn.disabled = !active;
  leaveBtn.addEventListener('click', () => openAmendModal(resource.id, null, 'leave'));
  actions.appendChild(leaveBtn);

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'icon-action danger';
  removeBtn.innerHTML = svgIcon('trash');
  removeBtn.title = `Remove ${resource.name} from the project`;
  removeBtn.setAttribute('aria-label', `Remove ${resource.name}`);
  removeBtn.addEventListener('click', () => {
    if (!confirm(`Remove ${resource.name} from this project? This clears their data for all months.`)) return;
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
  });
  actions.appendChild(removeBtn);
  head.appendChild(actions);
  card.appendChild(head);

  /* ---- Body: month stats and the day strip ---- */
  if (active) {
    const body = document.createElement('div');
    body.className = 'rc-body';
    body.innerHTML = resourceStatsHtml(resource, s, ctx) + resourceStripHtml(resource, row, s, ctx);
    card.appendChild(body);
  } else {
    const note = document.createElement('p');
    note.className = 'rc-note';
    note.textContent = `Not assigned in ${monthLabel}. Change the dates below to bring ${resource.name} onto this month.`;
    card.appendChild(note);
  }

  /* ---- Plan: assignment dates and week-by-week billing ---- */
  const plan = document.createElement('div');
  plan.className = 'rc-plan';

  const assignRow = document.createElement('div');
  assignRow.className = 'resource-assign-row';
  const assignLabel = document.createElement('span');
  assignLabel.className = 'assign-label';
  assignLabel.textContent = 'On project';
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
    if (resource.startDate) resetAssignedMonthsToFull(resource);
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
  assignHint.textContent = 'Blank means open-ended';
  assignRow.appendChild(assignHint);

  // Their own full day, for someone on a shorter contract (e.g. 6h). Blank uses the Settings default.
  const hoursLabel = document.createElement('label');
  hoursLabel.className = 'day-hours-field';
  hoursLabel.textContent = 'Full day';
  const hoursInput = document.createElement('input');
  hoursInput.type = 'number';
  hoursInput.min = '0.25';
  hoursInput.max = '24';
  hoursInput.step = '0.25';
  hoursInput.placeholder = formatHours(getSettings().fullDayHours);
  hoursInput.value = resource.dayHours || '';
  hoursInput.title = `${resource.name}'s full day in hours. Blank uses the team default (${formatHours(getSettings().fullDayHours)}h); a partial day is ${getSettings().partialDayPercent}% of it.`;
  hoursInput.setAttribute('aria-label', `${resource.name} full day hours`);
  hoursInput.dataset.focusKey = `hours-${resource.id}`;
  hoursInput.addEventListener('change', () => {
    hoursInput.setCustomValidity('');
    const raw = hoursInput.value.trim();
    const value = raw === '' ? null : Number(raw);
    if (value !== null && !(value >= 0.25 && value <= 24)) {
      hoursInput.setCustomValidity('Enter hours from 0.25 to 24, or leave blank for the default');
      hoursInput.reportValidity();
      return;
    }
    pushUndo(`${resource.name} day hours`);
    resource.dayHours = value === getSettings().fullDayHours ? null : value;
    saveState();
    renderAll();
  });
  hoursLabel.appendChild(hoursInput);
  hoursLabel.appendChild(document.createTextNode('h'));
  assignRow.appendChild(hoursLabel);
  plan.appendChild(assignRow);

  if (active) {
    const weekRow = document.createElement('div');
    weekRow.className = 'resource-week-row';
    capacity.weeks.forEach((week, idx) => {
      const weekNum = idx + 1;
      const inMonth = week.filter(d => d.getMonth() === currentMonth);
      if (!inMonth.length) return;

      const wrap = document.createElement('div');
      wrap.className = 'week-toggle';
      const assignedThisWeek = isResourceAssignedDuringRange(resource, dateKeyFromDate(week[0]), dateKeyFromDate(week[6]));
      if (!assignedThisWeek) wrap.classList.add('is-inactive-period');

      const first = inMonth[0];
      const last = inMonth[inMonth.length - 1];
      const label = document.createElement('span');
      label.className = 'week-name';
      label.textContent = `Week ${weekNum} · ${first.getDate()}${first.getTime() === last.getTime() ? '' : `–${last.getDate()}`}`;
      wrap.appendChild(label);

      const sel = document.createElement('select');
      sel.disabled = !assignedThisWeek;
      sel.setAttribute('aria-label', `${resource.name} billing for week ${weekNum}`);
      sel.dataset.focusKey = `week-${resource.id}-${weekNum}`;
      sel.innerHTML = `
        <option value="">Month default</option>
        <option value="full">Full (${formatHours(fullDayHours(resource.id))}h)</option>
        <option value="partial">Partial (${formatHours(partialDayHours(resource.id))}h)</option>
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

      const hours = document.createElement('span');
      hours.className = 'week-hours';
      hours.textContent = `${formatHours(roundToQuarter(capacity.resourceWeekTotals[resource.id][weekNum] || 0))}h`;
      wrap.appendChild(hours);

      weekRow.appendChild(wrap);
    });
    plan.appendChild(weekRow);
  }
  card.appendChild(plan);
  return card;
}

document.getElementById('resourceList').addEventListener('click', e => {
  const day = e.target.closest('[data-strip-date]');
  if (day) openDayModal(new Date(day.dataset.stripDate + 'T00:00:00'));
});

document.getElementById('resourceSearch').addEventListener('input', e => {
  resourceFilter = e.target.value;
  renderResourcesTab();
});

document.getElementById('resourceSort').addEventListener('change', e => {
  resourceSort = e.target.value;
  renderResourcesTab();
});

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
  pushUndo(`Add ${name}`);
  state.resourceList.push({
    id: 'res_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
    name,
    color: nextResourceColor(), // pinned at creation, so removing a resource can't reshuffle everyone's colour
    startDate: null,
    endDate: null,
    dayHours: null
  });
  saveState();
  input.value = '';
  // A filter that hides the new person would look like the add failed.
  resourceFilter = '';
  document.getElementById('resourceSearch').value = '';
  renderAll();
  showToast(`${name} added on full days`, UNDO_TOAST);
});

/* =========================================================
   RENDER: CALENDAR TAB
   ========================================================= */

let calendarPerson = 'team';     // 'team' or a resource id
let calendarFocusDate = null;    // the day cell that stays in the tab order

function renderCalendarTab() {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  const days = summarizeDays(matrix, capacity);
  const targetTotal = getTargetTotal(monthData);
  const pace = computePace(capacity, targetTotal);
  const full = fullDayHours();
  const dates = capacity.orderedDates;
  const firstStr = dates[0].dateStr;
  const lastStr = dates[dates.length - 1].dateStr;

  const select = document.getElementById('calendarPersonSelect');
  if (calendarPerson !== 'team' && !matrix.byId.has(calendarPerson)) calendarPerson = 'team';
  select.innerHTML = '<option value="team">Whole team</option>'
    + matrix.resources.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
  select.value = calendarPerson;
  const personRow = calendarPerson === 'team' ? null : matrix.byId.get(calendarPerson);

  renderCalendarLegend(personRow);

  const tabDate = calendarFocusDate && calendarFocusDate >= firstStr && calendarFocusDate <= lastStr
    ? calendarFocusDate
    : (pace.todayStr >= firstStr && pace.todayStr <= lastStr ? pace.todayStr : firstStr);

  const grid = document.getElementById('calendarGrid');
  grid.innerHTML = '';
  grid.classList.toggle('is-person', !!personRow);

  ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Week'].forEach(label => {
    const el = document.createElement('div');
    el.className = 'cal-weekday-label' + (label === 'Week' ? ' cal-week-head' : '');
    el.textContent = label;
    grid.appendChild(el);
  });

  const indexByDate = new Map(dates.map((d, i) => [d.dateStr, i]));
  const longDay = d => d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  capacity.weeks.forEach((week, wi) => {
    week.forEach(dateObj => {
      const cell = document.createElement('div');
      cell.className = 'cal-cell';
      if (dateObj.getMonth() !== currentMonth) {
        cell.classList.add('outside');
        cell.setAttribute('aria-hidden', 'true');
        cell.innerHTML = `<div class="cal-top"><span class="cal-date">${dateObj.getDate()}</span></div>`;
        grid.appendChild(cell);
        return;
      }

      const dateStr = dateKeyFromDate(dateObj);
      const i = indexByDate.get(dateStr);
      const day = dates[i];
      const info = days[i];
      const holiday = monthData.holidays[dateStr];
      const isToday = dateStr === pace.todayStr;
      if (isToday) cell.classList.add('today');
      if (day.isWeekend) cell.classList.add('weekend');
      if (holiday) cell.classList.add('is-holiday');

      const top = `<div class="cal-top"><span class="cal-date">${dateObj.getDate()}</span>${isToday ? '<span class="cal-today-pill">Today</span>' : ''}</div>`;
      const tag = holiday ? `<div class="cal-tag cal-tag-holiday">${escapeHtml(holiday.label)}</div>`
        : (day.isWeekend ? '<div class="cal-tag">Weekend</div>' : '');
      let body = '';
      let barPct = 0;
      let goalPct = null;
      let under = false;
      let ariaDetail = '';

      if (personRow) {
        const r = personRow.cells[i];
        const c = describeCell(r, day);
        cell.classList.add('ps', ...c.cls.split(' ').map(x => 'ps-' + x));
        if (c.style) cell.style.cssText = c.style;
        let main = '';
        let meta = '';
        if (r.status === 'working') {
          main = `${formatHours(r.hours)}<small>h</small>`;
          meta = `${r.billingType === 'full' ? 'Full' : 'Partial'} day${r.adjustment ? ` · ${formatSigned(r.adjustment)}h` : ''}${day.isWeekend ? ' · overtime' : ''}`;
        } else if (r.status === 'leave') {
          main = '<span class="cal-status">Leave</span>';
          meta = `${escapeHtml(r.label || 'Leave')}${r.leaveBase ? ` · ${formatHours(r.leaveBase)}h lost` : ''}`;
        } else if (r.status === 'unbillable') {
          main = '<span class="cal-status">Unbillable</span>';
        } else if (r.status === 'unassigned') {
          main = '<span class="cal-status">Not assigned</span>';
        }
        body = `<div class="cal-foot"><div class="cal-hours">${main}</div>${meta ? `<div class="cal-meta">${meta}</div>` : ''}</div>`;
        const dayCap = r.alloc || full; // vs. their own billing day; weekends vs. a full day
        barPct = dayCap ? (r.hours / dayCap) * 100 : 0;
        ariaDetail = c.tip;
      } else {
        // Capacity is each person's own billing day: 8 + 8 + 4 + 4 with two people on partial days.
        let available = 0;
        let capHours = 0;
        matrix.rows.forEach(row => {
          const c = row.cells[i];
          if (!day.isWeekend && (c.status === 'working' || c.status === 'leave')) { available++; capHours += c.alloc || 0; }
        });
        capHours = roundToQuarter(capHours);
        const shown = info.onLeave.slice(0, 2).map(l =>
          `<span class="cal-chip" style="--chip:${l.color}" title="${escapeAttr(`${l.resource.name}: ${l.label}`)}">${escapeHtml(l.resource.name.split(/\s+/)[0])}</span>`).join('');
        const more = info.onLeave.length > 2 ? `<span class="cal-chip cal-more" title="${escapeAttr(info.onLeave.slice(2).map(l => l.resource.name).join(', '))}">+${info.onLeave.length - 2}</span>` : '';
        const chips = info.onLeave.length ? `<div class="cal-chips" aria-hidden="true">${shown}${more}</div>` : '';
        let meta = '';
        if (holiday) meta = 'No billing';
        else if (day.isWeekend) meta = day.total ? 'Weekend overtime' : '';
        else if (available) meta = `${info.working} of ${available} in`;
        else meta = 'No one assigned';
        const showHours = !(day.isWeekend && !day.total) && !holiday;
        body = `${chips}<div class="cal-foot">${showHours ? `<div class="cal-hours">${formatHours(day.total)}${capHours ? `<small>/ ${formatHours(capHours)}h</small>` : '<small>h</small>'}</div>` : ''}${meta ? `<div class="cal-meta">${meta}</div>` : ''}</div>`;
        if (capHours) barPct = (day.total / capHours) * 100;
        else if (day.total) barPct = 100;
        if (!day.isWeekend && !holiday && pace.avgTarget > 0 && capHours) {
          goalPct = Math.min(100, (pace.avgTarget / capHours) * 100);
          under = day.total + 0.001 < pace.avgTarget;
        }
        ariaDetail = `${formatHours(day.total)} hours planned${capHours ? ` of ${formatHours(capHours)}` : ''}`
          + `${info.onLeave.length ? `; on leave: ${info.onLeave.map(l => l.resource.name).join(', ')}` : ''}`
          + `${goalPct != null ? (under ? '; below target pace' : '; at or above target pace') : ''}`;
      }

      const bar = `<div class="cal-bar-track" aria-hidden="true"><div class="cal-bar-fill${under ? ' is-under' : ''}" style="width:${Math.min(100, Math.max(0, barPct))}%"></div>`
        + `${goalPct != null ? `<i class="cal-bar-goal" style="left:${goalPct}%"></i>` : ''}</div>`;
      cell.innerHTML = top + tag + body + bar;

      const tooltipLines = matrix.rows.map(row => `${row.resource.name}: ${describeCell(row.cells[i], day).tip}`);
      cell.title = `${formatShortDate(dateObj)}${holiday ? ' — ' + holiday.label : ''}\n${tooltipLines.join('\n')}`;

      // Keyboard: one cell sits in the tab order; arrow keys move between days (see the grid's keydown).
      cell.tabIndex = dateStr === tabDate ? 0 : -1;
      cell.dataset.date = dateStr;
      cell.setAttribute('role', 'button');
      cell.setAttribute('aria-label', `${longDay(dateObj)}${isToday ? ', today' : ''}${holiday ? `, public holiday: ${holiday.label}` : ''}. ${ariaDetail}`);
      grid.appendChild(cell);
    });

    grid.appendChild(buildCalendarWeekCell(wi + 1, { capacity, days, pace, personRow }));
  });
}

function buildCalendarWeekCell(weekNum, { capacity, days, pace, personRow }) {
  const dates = capacity.orderedDates;
  const idx = dates.map((d, i) => i).filter(i => dates[i].weekNum === weekNum);
  const cell = document.createElement('div');
  cell.className = 'cal-week';
  let hours = 0;
  let leaveDays = 0;
  idx.forEach(i => {
    if (personRow) {
      hours += personRow.cells[i].hours;
      if (personRow.cells[i].status === 'leave' && !dates[i].isWeekend) leaveDays++;
    } else {
      hours += dates[i].total;
      if (!dates[i].isWeekend) leaveDays += days[i].onLeave.length;
    }
  });
  hours = roundToQuarter(hours);
  let paceLine = '';
  if (!personRow && pace.avgTarget > 0) {
    const weekPace = idx.filter(i => !dates[i].isWeekend && !dates[i].isHoliday).length * pace.avgTarget;
    const diff = toQuarterHour(hours - weekPace); // "-10h", not "-9.909h"
    paceLine = `<div class="cal-meta ${diff >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(diff)}h vs pace</div>`;
  }
  cell.innerHTML = `<div class="cal-week-label">W${weekNum}</div>
    <div class="cal-hours">${formatHours(hours)}<small>h</small></div>
    ${paceLine}
    ${leaveDays ? `<div class="cal-meta">${pluralize(leaveDays, personRow ? 'day' : 'person-day')} on leave</div>` : ''}`;
  cell.setAttribute('aria-label', `Week ${weekNum}: ${formatHours(hours)} hours${leaveDays ? `, ${leaveDays} leave days` : ''}`);
  return cell;
}

function renderCalendarLegend(personRow) {
  const el = document.getElementById('calendarLegend');
  if (personRow) {
    el.innerHTML = `
      <span class="legend-item"><i class="lg f">${formatHours(fullDayHours())}</i>Full day</span>
      <span class="legend-item"><i class="lg p">${formatHours(partialDayHours())}</i>Partial day</span>
      <span class="legend-item"><i class="lg lv">L</i>Leave</span>
      <span class="legend-item"><i class="lg hol">H</i>Public holiday</span>
      <span class="legend-item"><i class="lg ub">U</i>Unbillable</span>
      <span class="legend-item"><i class="lg we"></i>Weekend</span>
      <span class="legend-item"><i class="lg-bar"><b style="width:70%"></b></i>Bar: hours vs. their billing day</span>`;
    return;
  }
  el.innerHTML = `
    <span class="legend-item"><i class="lg-bar"><b style="width:80%"></b><em style="left:60%"></em></i>Planned vs. capacity · tick = target pace</span>
    <span class="legend-item"><i class="lg-bar"><b class="is-under" style="width:40%"></b><em style="left:60%"></em></i>Below pace</span>
    <span class="legend-item"><span class="cal-chip" style="--chip:var(--leave)">Name</span>On leave</span>
    <span class="legend-item"><i class="dot dot-holiday"></i>Public holiday</span>
    <span class="legend-item"><i class="dot dot-weekend"></i>Weekend</span>`;
}

function focusCalendarCell(cell) {
  document.querySelectorAll('#calendarGrid .cal-cell[tabindex="0"]').forEach(c => { c.tabIndex = -1; });
  cell.tabIndex = 0;
  cell.focus();
}

(function wireCalendarGrid() {
  const grid = document.getElementById('calendarGrid');
  grid.addEventListener('click', e => {
    const cell = e.target.closest('.cal-cell[data-date]');
    if (cell) openDayModal(new Date(cell.dataset.date + 'T00:00:00'));
  });
  grid.addEventListener('focusin', e => {
    const cell = e.target.closest('.cal-cell[data-date]');
    if (cell) calendarFocusDate = cell.dataset.date;
  });
  grid.addEventListener('keydown', e => {
    const cell = e.target.closest('.cal-cell[data-date]');
    if (!cell) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDayModal(new Date(cell.dataset.date + 'T00:00:00'));
      return;
    }
    const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    let target = null;
    if (steps[e.key]) {
      target = addDays(cell.dataset.date, steps[e.key]);
    } else if (e.key === 'Home' || e.key === 'End') {
      const dow = (dateFromKey(cell.dataset.date).getDay() + 6) % 7; // Monday = 0
      target = addDays(cell.dataset.date, e.key === 'Home' ? -dow : 6 - dow);
      const cells = grid.querySelectorAll('.cal-cell[data-date]');
      const first = cells[0].dataset.date;
      const last = cells[cells.length - 1].dataset.date;
      if (target < first) target = first;
      if (target > last) target = last;
    }
    if (!target) return;
    e.preventDefault();
    const next = grid.querySelector(`.cal-cell[data-date="${target}"]`);
    if (next) focusCalendarCell(next);
  });
  document.getElementById('calendarPersonSelect').addEventListener('change', e => {
    calendarPerson = e.target.value;
    renderCalendarTab();
  });
})();

/* =========================================================
   DAY MODAL
   ========================================================= */

function openDayModal(dateObj) {
  if (!canEdit()) return;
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
    <p class="day-total" aria-live="polite"></p>
  `;
  const dayTotalEl = card.querySelector('.day-total');
  const totalBefore = roundToQuarter(state.resourceList.reduce((sum, r) => sum + computeResourceDay(monthKey, r.id, dateObj, weekNum).hours, 0));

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
    rowControls.forEach(({ resource, isUnbillable, isRowInactive, adjustSlider, refreshAdjustUI, getEffectiveBillingType }) => {
      if (isUnbillable || isRowInactive()) return;
      const base = baseHoursFor(getEffectiveBillingType(), resource.id);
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
        <option value="full">Full day (${formatHours(fullDayHours(resource.id))}h)</option>
        <option value="partial">Partial day (${formatHours(partialDayHours(resource.id))}h)</option>
      `;
      statusSelect.value = existingDayOverride || 'weekend';
    } else {
      statusSelect.innerHTML = `
        <option value="inherit">Inherit (${resolveInheritedBillingType(monthKey, resource.id, weekNum) === 'full' ? 'Full' : 'Partial'})</option>
        <option value="full">Full day (${formatHours(fullDayHours(resource.id))}h)</option>
        <option value="partial">Partial day (${formatHours(partialDayHours(resource.id))}h)</option>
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
    leaveLabelInput.placeholder = 'Type (optional), e.g. Sick leave';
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
      const base = baseHoursFor(billingType, resource.id);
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

  // What the day will add up to if saved, next to what it is now.
  function updateDayTotal() {
    const total = holidayCheckbox.checked ? 0 : roundToQuarter(rowControls.reduce((sum, rc) => {
      if (rc.isUnbillable || rc.isRowInactive()) return sum;
      const base = baseHoursFor(rc.getEffectiveBillingType(), rc.resource.id);
      return sum + Math.max(0, roundToQuarter(base + (parseFloat(rc.adjustSlider.value) || 0)));
    }, 0));
    const diff = roundToQuarter(total - totalBefore);
    dayTotalEl.innerHTML = `Team total <strong>${formatHours(total)}h</strong>`
      + (diff ? ` <span class="${diff > 0 ? 'pos-text' : 'neg-text'}">${formatSigned(diff)}h</span> <span class="muted">from ${formatHours(totalBefore)}h</span>` : '');
  }
  card.addEventListener('input', updateDayTotal);
  card.addEventListener('change', updateDayTotal);
  updateDayTotal();

  mountModal(card);
}

function saveDayModal({ monthKey, dateStr, holidayCheckbox, holidayLabelInput, rowControls }) {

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
      const base = baseHoursFor(billingType, resource.id);
      const delta = base * (percent - 100) / 100;
      total += Math.max(0, roundToQuarter(base + delta));
    });
  }
  return roundToQuarter(total);
}

function openBulkAdjustModal() {
  if (!canEdit()) return;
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
    <p class="modal-sub">Scale everyone's daily hours by the same % from a chosen date through month end, to close the gap to the target. Each person keeps their own Full or Partial day.</p>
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
  tileGrid.className = 'effort-wrap';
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

    // Each person's day, now and from the chosen date: the same % for everyone keeps it fair.
    const weeks = buildCalendarWeeks(currentYear, currentMonth);
    const peopleRows = state.resourceList.filter(r => isResourceActiveInMonth(r, currentYear, currentMonth)).map(resource => {
      const kinds = new Set();
      for (let d = fromDateStr; d <= monthEndStr; d = addDays(d, 1)) {
        const dateObj = dateFromKey(d);
        const weekNum = getWeekNumberForDate(dateObj, weeks);
        if (!isWeekend(dateObj) && isResourceEligibleForBulkAdjust(monthKey, resource, d, weekNum)) kinds.add(resolveBillingType(monthKey, resource.id, d, weekNum));
      }
      const cells = [...kinds].sort().map(type => {
        const base = baseHoursFor(type, resource.id);
        const next = Math.max(0, roundToQuarter(base * percent / 100));
        return `${type === 'full' ? 'Full' : 'Partial'} ${formatHours(base)}h${isAdjusted ? ` → <strong>${formatHours(next)}h</strong>` : ''}`;
      });
      return `<tr><td><span class="resource-dot" style="background:${getResourceColor(resource.id)}"></span>${escapeHtml(resource.name)}</td>`
        + `<td>${cells.join(' · ') || '<span class="muted">No working days left</span>'}</td></tr>`;
    });
    tileGrid.innerHTML = `<table class="data-table effort-table"><thead><tr><th>Person</th><th>Hours a day from ${escapeHtml(fromDateLabel)}</th></tr></thead>
      <tbody>${peopleRows.join('') || '<tr><td colspan="2" class="muted">No one is assigned this month.</td></tr>'}</tbody></table>`;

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
      const base = baseHoursFor(billingType, resource.id);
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
      wrap.querySelector('[aria-pressed="true"]').focus();
    });
    wrap.appendChild(swatch);
  });
}

function renderLeavesTab() {
  const monthKey = getCurrentMonthKey();
  const monthData = getMonthData(monthKey);
  const monthLabel = formatMonthLabel(currentYear, currentMonth);
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  const days = summarizeDays(matrix, capacity);
  const stats = new Map(matrix.rows.map(row => [row.resource.id, summarizeRow(row, capacity, null)]));
  const team = sumStats(Array.from(stats.values()));
  const dates = capacity.orderedDates;
  const monthStartStr = dates[0].dateStr;
  const monthEndStr = dates[dates.length - 1].dateStr;
  const todayStr = dateKeyFromDate(today);

  document.getElementById('leaveListMonth').textContent = monthLabel;
  document.getElementById('holidayListMonth').textContent = monthLabel;

  // Booking form: only people on the project this month, and keep whoever was picked.
  const resourceSelect = document.getElementById('leaveResourceSelect');
  const previous = resourceSelect.value;
  resourceSelect.innerHTML = matrix.resources.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
  if (matrix.byId.has(previous)) resourceSelect.value = previous;
  const noPeople = !matrix.resources.length;
  resourceSelect.disabled = noPeople;
  document.getElementById('addLeaveBtn').disabled = noPeople;
  renderLeaveColorPicker();

  const holidayInput = document.getElementById('holidayDate');
  holidayInput.min = monthStartStr;
  holidayInput.max = monthEndStr;

  renderLeavePreview();
  renderHolidayPreview();

  // A window around the month, so leave that crosses the month end is listed whole.
  const ranges = collectLeaveRanges(addDays(monthStartStr, -31), addDays(monthEndStr, 31))
    .filter(r => r.end >= monthStartStr && r.start <= monthEndStr);

  renderLeaveSummary({ team, stats, days, matrix, monthData });
  renderWhosOut(todayStr);
  renderLeaveGrid({ capacity, todayStr });
  renderLeaveList(ranges);
  renderHolidayList(monthData);
  applyLockState();
}

function renderLeaveSummary({ team, stats, days, matrix, monthData }) {
  const peopleWithLeave = Array.from(stats.values()).filter(s => s.leaveDays > 0).length;
  let peak = 0;
  let peakDays = [];
  days.forEach(d => {
    if (d.day.isWeekend || d.day.isHoliday) return;
    const n = d.onLeave.length;
    if (n > peak) { peak = n; peakDays = [d.day]; } else if (n && n === peak) peakDays.push(d.day);
  });
  const teamSize = matrix.resources.length;
  const holidayDates = Object.keys(monthData.holidays).sort();
  const holidayHours = roundToQuarter(holidayDates.reduce((sum, d) => sum + holidayCost(d), 0));
  const weekendHolidays = holidayDates.filter(d => isWeekend(dateFromKey(d))).length;

  const cards = [
    {
      label: 'Leave this month', value: String(team.leaveDays), unit: team.leaveDays === 1 ? 'day' : 'days', accent: 'var(--leave)',
      sub: team.leaveDays ? `${formatHours(team.leaveHours)}h of billing lost · ${pluralize(peopleWithLeave, 'person', 'people')}` : 'No leave booked'
    },
    {
      label: 'Peak absence', value: String(peak), unit: peak === 1 ? 'person out' : 'people out', accent: 'var(--partial)',
      pill: peak && teamSize ? { text: `${Math.round((peak / teamSize) * 100)}% of team`, tone: peak / teamSize >= 0.3 ? 'warn' : 'neutral' } : null,
      sub: peak
        ? `${formatShortDate(peakDays[0].dateObj)}${peakDays.length > 1 ? ` and ${pluralize(peakDays.length - 1, 'other day')}` : ''}`
        : 'No leave on working days'
    },
    {
      label: 'Public holidays', value: String(holidayDates.length), unit: holidayDates.length === 1 ? 'day' : 'days', accent: 'var(--holiday)',
      sub: holidayDates.length
        ? `${formatHours(holidayHours)}h of team billing${weekendHolidays ? ` · ${weekendHolidays} on a weekend` : ''}`
        : 'None tagged'
    }
  ];
  document.getElementById('leaveSummary').innerHTML = cards.map(kpiHtml).join('');
}

/** Today and the next two weeks, whatever month is on screen: who's away, when they're back. */
function renderWhosOut(todayStr) {
  const horizon = addDays(todayStr, 14);
  const ranges = collectLeaveRanges(addDays(todayStr, -45), addDays(horizon, 45));
  const now = ranges.filter(r => r.start <= todayStr && r.end >= todayStr && isResourceAssigned(r.resource, todayStr));
  const soon = ranges.filter(r => r.start > todayStr && r.start <= horizon);
  const holidays = [];
  for (let d = todayStr; d <= horizon; d = addDays(d, 1)) {
    const h = holidayOn(d);
    if (h) holidays.push({ date: d, label: h.label });
  }

  const leaveRow = r => `<li class="out-row">${avatarHtml(r.resource)}<div class="out-main">
      <div class="out-name"><strong>${escapeHtml(r.resource.name)}</strong><span class="leave-chip" style="--chip:${r.color}">${escapeHtml(r.label)}</span></div>
      <div class="cell-meta">${escapeHtml(formatRange(r.start, r.end))} · ${pluralize(r.workingDays, 'working day')} · back ${escapeHtml(shortDay(backOn(r)))}</div>
    </div></li>`;
  const holidayRow = h => `<li class="out-row"><span class="avatar-sm avatar-holiday" aria-hidden="true">${svgIcon('flag')}</span><div class="out-main">
      <div class="out-name"><strong>${escapeHtml(h.label)}</strong><span class="pill pill-neutral">Public holiday</span></div>
      <div class="cell-meta">${escapeHtml(shortDay(h.date))}${isWeekend(dateFromKey(h.date)) ? ' · weekend' : ` · ${formatHours(holidayCost(h.date))}h of team billing`}</div>
    </div></li>`;

  const todayItems = [
    ...holidays.filter(h => h.date === todayStr).map(holidayRow),
    ...now.map(leaveRow)
  ];
  const upcoming = [
    ...soon.map(r => ({ date: r.start, html: leaveRow(r) })),
    ...holidays.filter(h => h.date > todayStr).map(h => ({ date: h.date, html: holidayRow(h) }))
  ].sort((a, b) => a.date.localeCompare(b.date));

  document.getElementById('whosOutMeta').textContent = `Today · ${shortDay(todayStr)}`;
  document.getElementById('whosOut').innerHTML = `
    <div class="out-section">
      <h4>Out today</h4>
      ${todayItems.length ? `<ul class="out-list">${todayItems.join('')}</ul>`
        : `<p class="out-empty">${isWorkingDate(todayStr) ? 'Everyone is in today.' : 'Not a working day.'}</p>`}
    </div>
    <div class="out-section">
      <h4>Next 14 days</h4>
      ${upcoming.length ? `<ul class="out-list">${upcoming.map(u => u.html).join('')}</ul>`
        : '<p class="out-empty">No leave or holidays coming up.</p>'}
    </div>`;
}

let leaveGridSpan = 'weeks'; // 'weeks' (this week and next, from today) | 'month' (the month in view)

/** Days for the leave calendar: this week and next (Mon–Sun ×2, may cross a month end), or the month in view. */
function leaveGridDays(capacity) {
  if (leaveGridSpan === 'month') return capacity.orderedDates;
  const todayStr = dateKeyFromDate(today);
  const monday = addDays(todayStr, -((today.getDay() + 6) % 7));
  return Array.from({ length: 14 }, (_, i) => {
    const dateStr = addDays(monday, i);
    const dateObj = dateFromKey(dateStr);
    return { dateObj, dateStr, weekNum: weekNumFor(dateObj), isWeekend: isWeekend(dateObj), isHoliday: !!holidayOn(dateStr) };
  });
}

function renderLeaveGrid({ capacity, todayStr }) {
  const table = document.getElementById('leaveGrid');
  const dates = leaveGridDays(capacity);
  const first = dates[0].dateStr;
  const last = dates[dates.length - 1].dateStr;
  document.querySelectorAll('[data-leave-span]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.leaveSpan === leaveGridSpan)));
  document.getElementById('leaveGridMeta').textContent = `· ${formatRange(first, last)}`;

  const rows = state.resourceList
    .filter(r => isResourceAssignedDuringRange(r, first, last))
    .map(resource => ({ resource, cells: dates.map(day => cellFor(resource, day)) }));
  if (!rows.length) {
    table.querySelector('thead').innerHTML = '';
    table.querySelector('tbody').innerHTML = '<tr><td class="dg-empty">No one is assigned on these days.</td></tr>';
    table.querySelector('tfoot').innerHTML = '';
    return;
  }

  table.querySelector('thead').innerHTML = `<tr><th class="dg-name" scope="col">Person</th>${dates.map(d => {
    const holiday = holidayOn(d.dateStr);
    const cls = [d.isHoliday ? 'hol' : (d.isWeekend ? 'we' : ''), d.dateStr === todayStr ? 'dg-today' : ''].join(' ').trim();
    const label = shortDay(d.dateStr);
    return `<th scope="col" class="${cls}"><button type="button" class="dg-day-btn" data-date="${d.dateStr}"`
      + ` title="${escapeAttr(`${label}${holiday ? ` — ${holiday.label}` : ''}. Click to edit the day.`)}" aria-label="${escapeAttr(`Edit ${label}`)}">`
      + `${d.dateObj.getDate()}<small>${d.dateObj.toLocaleDateString('en-US', { weekday: 'narrow' })}</small></button></th>`;
  }).join('')}<th class="dg-total" scope="col">Leave</th></tr>`;

  let teamDays = 0;
  table.querySelector('tbody').innerHTML = rows.map(row => {
    let leaveDays = 0;
    let leaveHours = 0;
    const cells = dates.map((day, i) => {
      const r = row.cells[i];
      const tipBase = `${row.resource.name} · ${shortDay(day.dateStr)}`;
      if (r.status === 'leave') {
        if (!day.isWeekend) { leaveDays++; leaveHours += r.leaveBase || 0; }
        const label = r.label || 'Leave';
        return `<td class="c lv" style="--lv:${safeColor(r.color, LEAVE_COLORS[0])}" data-date="${day.dateStr}"`
          + ` title="${escapeAttr(`${tipBase}: ${label}${r.leaveBase ? ` (${formatHours(r.leaveBase)}h lost)` : ''}`)}">${escapeHtml(label.charAt(0).toUpperCase())}</td>`;
      }
      const c = describeCell(r, day);
      const cls = r.status === 'working' ? (day.isWeekend ? c.cls : '') : c.cls;
      const text = r.status === 'working' ? (day.isWeekend ? c.text : '') : (r.status === 'holiday' ? '' : c.text);
      return `<td class="c ${cls}" data-date="${day.dateStr}" title="${escapeAttr(`${tipBase}: ${c.tip}`)}">${text}</td>`;
    }).join('');
    teamDays += leaveDays;
    const total = leaveDays ? `${leaveDays}d<small> · ${formatHours(roundToQuarter(leaveHours))}h</small>` : '—';
    return `<tr><th class="dg-name" scope="row"><span class="resource-dot" style="background:${getResourceColor(row.resource.id)}"></span>${escapeHtml(row.resource.name)}</th>`
      + `${cells}<td class="dg-total">${total}</td></tr>`;
  }).join('');

  table.querySelector('tfoot').innerHTML = `<tr><th class="dg-name" scope="row">People out</th>${dates.map((d, i) => {
    const n = rows.filter(row => row.cells[i].status === 'leave').length;
    return `<td class="${n ? 'lv-count' : ''}">${n || ''}</td>`;
  }).join('')}<td class="dg-total">${teamDays}d</td></tr>`;
}

document.querySelectorAll('[data-leave-span]').forEach(btn => btn.addEventListener('click', () => {
  leaveGridSpan = btn.dataset.leaveSpan;
  renderLeavesTab();
}));

function renderLeaveList(ranges) {
  const listEl = document.getElementById('leaveList');
  listEl.innerHTML = '';
  document.getElementById('leaveEmptyState').hidden = ranges.length > 0;
  ranges.forEach(range => {
    const rowEl = document.createElement('div');
    rowEl.className = 'tag-row';
    rowEl.innerHTML = `
      ${avatarHtml(range.resource)}
      <span class="tag-meta">
        <span class="tag-title"><strong>${escapeHtml(range.resource.name)}</strong><span class="leave-chip" style="--chip:${range.color}">${escapeHtml(range.label)}</span></span>
        <span>${escapeHtml(formatRange(range.start, range.end))}</span>
      </span>
      <span class="tag-figures"><strong>${pluralize(range.workingDays, 'day')}</strong><span>${formatHours(range.hours)}h lost</span></span>`;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'icon-action danger';
    removeBtn.innerHTML = svgIcon('trash');
    removeBtn.title = 'Remove this leave';
    removeBtn.setAttribute('aria-label', `Remove ${range.resource.name}'s ${range.label}, ${formatRange(range.start, range.end)}`);
    removeBtn.addEventListener('click', () => removeLeaveRange(range));
    rowEl.appendChild(removeBtn);
    listEl.appendChild(rowEl);
  });
}

function renderHolidayList(monthData) {
  const listEl = document.getElementById('holidayList');
  listEl.innerHTML = '';
  const holidayDates = Object.keys(monthData.holidays).sort();
  document.getElementById('holidayEmptyState').hidden = holidayDates.length > 0;
  holidayDates.forEach(dateStr => {
    const holiday = monthData.holidays[dateStr];
    const weekend = isWeekend(dateFromKey(dateStr));
    const rowEl = document.createElement('div');
    rowEl.className = 'tag-row';
    rowEl.innerHTML = `
      <span class="avatar-sm avatar-holiday" aria-hidden="true">${svgIcon('flag')}</span>
      <span class="tag-meta"><strong>${escapeHtml(holiday.label)}</strong><span>${escapeHtml(shortDay(dateStr))}</span></span>
      <span class="tag-figures">${weekend ? '<span>Weekend</span><span>no effect</span>' : `<strong>${formatHours(holidayCost(dateStr))}h</strong><span>team billing</span>`}</span>`;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'icon-action danger';
    removeBtn.innerHTML = svgIcon('trash');
    removeBtn.title = 'Remove this holiday';
    removeBtn.setAttribute('aria-label', `Remove holiday ${holiday.label}, ${shortDay(dateStr)}`);
    removeBtn.addEventListener('click', () => {
      pushUndo(`Remove holiday ${holiday.label}`);
      delete monthData.holidays[dateStr];
      saveState();
      renderAll();
      showToast(`${holiday.label} removed`, UNDO_TOAST);
    });
    rowEl.appendChild(removeBtn);
    listEl.appendChild(rowEl);
  });
}

/** Live "what this costs" line under the leave form, plus the inline date check. */
function renderLeavePreview() {
  const el = document.getElementById('leavePreview');
  const errorEl = document.getElementById('leaveDateError');
  const startInput = document.getElementById('leaveStartDate');
  const endInput = document.getElementById('leaveEndDate');
  const resource = state.resourceList.find(r => r.id === document.getElementById('leaveResourceSelect').value);
  const s = startInput.value;
  const e = endInput.value;
  endInput.min = isDateKey(s) ? s : '';
  errorEl.hidden = true;
  endInput.removeAttribute('aria-invalid');

  const showError = message => {
    errorEl.textContent = message;
    errorEl.hidden = false;
    endInput.setAttribute('aria-invalid', 'true');
    el.innerHTML = '';
  };
  if (isDateKey(s) && isDateKey(e) && e < s) { showError('The end date is before the start date.'); return; }
  if (isDateKey(s) && isDateKey(e) && (dateFromKey(e) - dateFromKey(s)) / 86400000 > 366) { showError('Pick a range of a year or less.'); return; }
  if (!resource || !isDateKey(s) || !isDateKey(e)) {
    el.innerHTML = '<span class="muted">Pick a person and dates to see what the leave costs.</span>';
    return;
  }

  const monthKey = getCurrentMonthKey();
  let working = 0;
  let already = 0;
  let holidays = 0;
  let elsewhere = 0;
  let hours = 0;
  for (let d = s; d <= e; d = addDays(d, 1)) {
    if (isWeekend(dateFromKey(d))) continue;
    if (holidayOn(d)) { holidays++; continue; }
    working++;
    if (d.slice(0, 7) !== monthKey) elsewhere++;
    if (leaveOn(d, resource.id)) already++;
    else hours += baseBillingOn(resource, d, { ignoreLeave: true });
  }
  const notes = [];
  if (holidays) notes.push(`${pluralize(holidays, 'public holiday')} in the range`);
  if (already) notes.push(`${already} already on leave`);
  if (elsewhere) notes.push(`${elsewhere} in another month`);
  el.innerHTML = working
    ? `<strong>${pluralize(working, 'working day')}</strong> off · <strong>${formatHours(roundToQuarter(hours))}h</strong> of ${escapeHtml(resource.name)}'s billing`
      + (notes.length ? `<div class="muted">${escapeHtml(notes.join(' · '))}</div>` : '')
    : '<span class="muted">No working days in that range: weekends and holidays are skipped.</span>';
}

function renderHolidayPreview() {
  const el = document.getElementById('holidayPreview');
  const d = document.getElementById('holidayDate').value;
  if (!isDateKey(d)) {
    el.innerHTML = '<span class="muted">Pick a date to see what the holiday costs.</span>';
    return;
  }
  const existing = holidayOn(d);
  let html = isWeekend(dateFromKey(d))
    ? `${escapeHtml(shortDay(d))} is a weekend, so billing doesn't change.`
    : `${escapeHtml(shortDay(d))} · <strong>${formatHours(holidayCost(d))}h</strong> of team billing off`;
  if (existing) html += `<div class="muted">Already tagged "${escapeHtml(existing.label)}". Adding renames it.</div>`;
  el.innerHTML = html;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

(function wireLeavesTab() {
  const startInput = document.getElementById('leaveStartDate');
  const endInput = document.getElementById('leaveEndDate');

  /* Quick ranges are relative to today, whatever month is on screen. */
  const weekdayIndex = dateStr => (dateFromKey(dateStr).getDay() + 6) % 7; // Monday = 0
  const nextWorkingDay = from => {
    let d = addDays(from, 1);
    for (let i = 0; i < 30 && !isWorkingDate(d); i++) d = addDays(d, 1);
    return d;
  };
  const quick = [
    { label: 'Today', range: t => [t, t] },
    { label: 'Next working day', range: t => { const d = nextWorkingDay(t); return [d, d]; } },
    {
      label: 'Rest of this week', range: t => {
        const dow = weekdayIndex(t);
        if (dow >= 5) { const monday = addDays(t, 7 - dow); return [monday, addDays(monday, 4)]; }
        return [t, addDays(t, 4 - dow)];
      }
    },
    { label: 'Next week', range: t => { const monday = addDays(t, 7 - weekdayIndex(t)); return [monday, addDays(monday, 4)]; } }
  ];
  const quickWrap = document.getElementById('leaveQuick');
  quick.forEach(q => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip-btn';
    chip.textContent = q.label;
    chip.addEventListener('click', () => {
      refreshToday();
      const [s, e] = q.range(dateKeyFromDate(today));
      startInput.value = s;
      endInput.value = e;
      renderLeavePreview();
    });
    quickWrap.appendChild(chip);
  });

  startInput.addEventListener('change', () => {
    // A one-day leave is the common case: fill the end in rather than make people type it twice.
    if (isDateKey(startInput.value) && (!isDateKey(endInput.value) || endInput.value < startInput.value)) endInput.value = startInput.value;
    renderLeavePreview();
  });
  endInput.addEventListener('change', renderLeavePreview);
  document.getElementById('leaveResourceSelect').addEventListener('change', renderLeavePreview);
  document.getElementById('holidayDate').addEventListener('change', renderHolidayPreview);
  document.getElementById('holidayDate').addEventListener('input', renderHolidayPreview);
  document.getElementById('leaveGrid').addEventListener('click', onDayTableClick);
})();

document.getElementById('addLeaveForm').addEventListener('submit', e => {
  e.preventDefault();
  const resourceId = document.getElementById('leaveResourceSelect').value;
  const resource = state.resourceList.find(r => r.id === resourceId);
  const startStr = document.getElementById('leaveStartDate').value;
  const endStr = document.getElementById('leaveEndDate').value;
  const label = document.getElementById('leaveLabel').value.trim() || 'Leave';
  if (!resource || !isDateKey(startStr) || !isDateKey(endStr)) return;
  if (endStr < startStr || (dateFromKey(endStr) - dateFromKey(startStr)) / 86400000 > 366) {
    renderLeavePreview();
    document.getElementById('leaveEndDate').focus();
    return;
  }

  // Every weekday gets the entry — a range can cross months, so each day goes into its own
  // month. Holidays get it too (they win anyway), so removing the holiday later keeps the leave.
  const weekdays = [];
  for (let d = startStr; d <= endStr; d = addDays(d, 1)) {
    if (!isWeekend(dateFromKey(d))) weekdays.push(d);
  }
  if (!weekdays.length) { showToast('No working days in that range'); return; }
  const closed = [...new Set(weekdays.map(d => d.slice(0, 7)))].find(key => isMonthLocked(key));
  if (closed && !canEdit(closed)) return;

  pushUndo(`Book leave for ${resource.name}`);
  const thisMonth = getCurrentMonthKey();
  let working = 0;
  let elsewhere = 0;
  weekdays.forEach(d => {
    const monthData = getMonthData(d.slice(0, 7));
    if (!monthData.leaves[d]) monthData.leaves[d] = {};
    monthData.leaves[d][resourceId] = { label, color: selectedLeaveColor };
    if (!monthData.holidays[d]) {
      working++;
      if (d.slice(0, 7) !== thisMonth) elsewhere++;
    }
  });

  saveState();
  e.target.reset();
  document.getElementById('leaveResourceSelect').value = resourceId; // ready for the next booking
  renderAll();
  showToast(`${resource.name}: ${label} booked for ${pluralize(working, 'working day')}${elsewhere ? ` (${elsewhere} in another month)` : ''}`, UNDO_TOAST);
});

document.getElementById('addHolidayForm').addEventListener('submit', e => {
  e.preventDefault();
  const dateStr = document.getElementById('holidayDate').value;
  const label = document.getElementById('holidayLabel').value.trim() || 'Holiday';
  if (!isDateKey(dateStr) || !canEdit(dateStr.slice(0, 7))) return;
  pushUndo(`Add holiday ${label}`);
  getMonthData(dateStr.slice(0, 7)).holidays[dateStr] = { label };
  saveState();
  e.target.reset();
  renderAll();
  showToast(`${label} added`, UNDO_TOAST);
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
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  calendarX: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/><path d="m14 14-4 4"/><path d="m10 14 4 4"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  key: '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>'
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
    cells: capacity.orderedDates.map(day => cellFor(resource, day, capacity.monthKey))
  }));
  return { resources, rows, byId: new Map(rows.map(row => [row.resource.id, row])) };
}

/**
 * One person's day, plus `alloc`: the hours their billing type (Full or Partial) books them
 * for on a weekday, before leave, holidays and fine-tunes. A partial-billed person is
 * allocated a partial day, so billing it in full is 100% utilization: they may be on
 * another project for the rest. Leave costs that allocation (`leaveBase`).
 */
function cellFor(resource, day, monthKey = day.dateStr.slice(0, 7)) {
  const result = computeResourceDay(monthKey, resource.id, day.dateObj, day.weekNum);
  if (!day.isWeekend && result.status !== 'unassigned') {
    result.alloc = result.status === 'working' ? result.baseHours
      : baseHoursFor(resolveBillingType(monthKey, resource.id, day.dateStr, day.weekNum), resource.id);
  }
  if (result.status === 'leave') result.leaveBase = result.alloc || 0; // weekend leave costs nothing
  return result;
}

function emptyStats() {
  return {
    assignedDays: 0, availableDays: 0, holidayDays: 0, workedDays: 0, fullDays: 0, partialDays: 0,
    leaveDays: 0, leaveHours: 0, unbillableDays: 0, otDays: 0, otHours: 0, weekdayHours: 0,
    allocHours: 0, holidayHours: 0, unbillableHours: 0,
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
    if (r.status === 'holiday') { s.holidayDays++; s.holidayHours += r.alloc || 0; return; }
    s.availableDays++;
    s.allocHours += r.alloc || 0;
    if (r.status === 'unbillable') { s.unbillableDays++; s.unbillableHours += r.alloc || 0; return; }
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
  ['leaveHours', 'otHours', 'weekdayHours', 'billableHours', 'fineTuneNet', 'allocHours', 'holidayHours', 'unbillableHours']
    .forEach(key => { s[key] = roundToQuarter(s[key]); });
  // Utilization is measured against each person's own allocation (Full or Partial days),
  // so the goal means the same for everyone: 90% of 100h is 90h, of a 50h partial month 45h.
  s.maxHours = s.allocHours;
  s.nominalHours = roundToQuarter(s.allocHours + s.holidayHours);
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

  const targetTotal = getTargetTotal(monthData);
  const targetRounded = roundTarget(targetTotal);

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
  applyLockState();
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
  const attain = targetTotal > 0 ? grand / targetTotal : null;
  const goal = getSettings().utilizationGoal;
  const util = team.utilization;
  const unbillablePeople = matrix.resources.filter(r => getResourceOverride(monthKey, r.id).unbillableMonth).length;
  const avgPerDay = capacity.workingDayCount ? team.weekdayHours / capacity.workingDayCount : 0;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const rounding = targetRounded !== targetTotal ? ` · rounds to ${formatHours(targetRounded)}h` : '';

  // Each figure has one home: leave lives on the Leaves tab (and in the capacity bar below),
  // per-person figures on the Resources cards.
  const cards = [
    {
      label: 'Planned vs target', value: formatHours(grand), unit: 'h', accent: 'var(--brand)',
      pill: targetTotal > 0 ? { text: surplus === 0 ? 'On target' : `${formatSigned(surplus)}h ${surplus > 0 ? 'over' : 'short'}`, tone: surplus >= 0 ? 'pos' : 'neg' } : null,
      meter: attain, meterLabel: attain == null ? 'No target set' : `${Math.round(attain * 100)}% of the ${formatHours(targetTotal)}h target${rounding}`,
      sub: `Base ${formatHours(getMonthData(monthKey).target.baseHours)}h + additional ${formatHours(getMonthData(monthKey).target.additionalHours)}h`,
      action: '<button type="button" class="link-btn kpi-action" data-open-settings>Edit target</button>'
    },
    {
      label: 'Team utilization', value: util == null ? '—' : String(Math.round(util * 100)), unit: util == null ? '' : '%',
      accent: 'var(--full)', meter: util, meterGoal: goal / 100,
      pill: util == null ? null : (util * 100 >= goal ? { text: `Goal ${goal}% met`, tone: 'pos' } : { text: `Goal ${goal}%`, tone: 'warn' }),
      sub: `${formatHours(team.billableHours)}h of ${formatHours(team.maxHours)}h allocated${team.leaveHours ? ` · ${formatHours(team.leaveHours)}h on leave` : ''}`
    }
  ];

  const paceLine = `Avg ${formatAvg(avgPerDay)}h/day vs target pace ${formatAvg(pace.avgTarget)}h/day`;
  if (pace.status === 'current') {
    const t = pace.toDate;
    const diff = toQuarterHour(t.planned - t.target); // "-1h", not "-1.091h"
    const needPerDay = t.remainingWorking ? Math.max(0, targetTotal - t.planned) / t.remainingWorking : 0;
    const planPerDay = t.remainingWorking ? t.plannedRest / t.remainingWorking : 0;
    cards.push({
      label: `Pace · to ${formatShortDate(today)}`, value: formatHours(t.planned), unit: 'h',
      pill: { text: `${formatSigned(diff)}h vs pace`, tone: diff >= 0 ? 'pos' : 'neg' },
      sub: t.remainingWorking
        ? `Rest of month needs ${formatAvg(needPerDay)}h/day; planned ${formatAvg(planPerDay)}h/day`
        : 'No working days left this month'
    });
  } else if (pace.status === 'past') {
    cards.push({
      label: 'Month status', value: 'Closed',
      pill: surplus >= 0 ? { text: 'Target met', tone: 'pos' } : { text: 'Target missed', tone: 'neg' },
      sub: paceLine
    });
  } else {
    const daysUntil = Math.round((capacity.orderedDates[0].dateObj - today) / 86400000);
    cards.push({
      label: 'Month status', value: 'Upcoming', pill: { text: `Starts in ${plural(daysUntil, 'day', 'days')}`, tone: 'neutral' },
      sub: paceLine
    });
  }

  const extras = [
    plural(capacity.workingDayCount, 'working day', 'working days'),
    plural(capacity.holidayCount, 'public holiday', 'public holidays')
  ];
  if (unbillablePeople) extras.push(`${unbillablePeople} unbillable`);
  if (team.otHours) extras.push(`${formatHours(team.otHours)}h weekend`);
  cards.push({
    label: 'Team & calendar', value: String(matrix.resources.length), unit: matrix.resources.length === 1 ? 'person' : 'people',
    sub: extras.join(' · ')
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
  }

  document.getElementById('summaryCards').innerHTML = cards.map(kpiHtml).join('');
}

/** One stacked bar: every assigned weekday's allocated hours (Full or Partial), split by what happened to them. */
function renderCapacityBreakdown({ team }) {
  const holidayHours = team.holidayHours;
  const unbillableHours = team.unbillableHours;
  const reduced = roundToQuarter(team.nominalHours - team.weekdayHours - team.leaveHours - holidayHours - unbillableHours);
  const segments = [
    { label: 'Billable (weekdays)', value: team.weekdayHours, bg: 'var(--full)' },
    { label: 'Leave', value: team.leaveHours, bg: 'var(--leave)' },
    { label: 'Public holidays', value: holidayHours, bg: 'var(--holiday)' },
    { label: 'Unbillable', value: unbillableHours, bg: 'repeating-linear-gradient(135deg, var(--ink-faint) 0 3px, var(--surface-sunken) 3px 6px)' },
    { label: 'Fine-tuned down', value: Math.max(0, reduced), bg: 'var(--partial)' }
  ];
  const sum = segments.reduce((a, seg) => a + seg.value, 0);
  const pct = v => (sum > 0 ? Math.round((v / sum) * 1000) / 10 : 0);

  document.getElementById('capacityMeta').textContent = team.assignedDays
    ? `${formatHours(team.nominalHours)}h allocated · ${team.assignedDays} person-days at each person's Full or Partial day`
    : '';

  const bar = document.getElementById('capacityBar');
  bar.innerHTML = segments.filter(seg => seg.value > 0).map(seg =>
    `<div class="cap-seg" style="flex-grow:${seg.value};background:${seg.bg}" data-tip="${escapeAttr(`${seg.label}\n${formatHours(seg.value)}h · ${pct(seg.value)}% of ${formatHours(team.nominalHours)}h allocated`)}"></div>`).join('');
  bar.setAttribute('aria-label', sum > 0
    ? 'Capacity breakdown: ' + segments.map(seg => `${seg.label} ${formatHours(seg.value)} hours`).join(', ')
    : 'No capacity this month');

  const extras = [];
  if (reduced < 0) extras.push(`<span class="cap-extra">+${formatHours(-reduced)}h from fine-tunes above the billing day</span>`);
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
  // The higher end point is labelled above both lines and the lower one below them, so the
  // two labels never overlap however close planned and target end up.
  const aboveY = Math.max(padT + 10, Math.min(plannedY, targetY) - 8);
  const belowY = Math.min(padT + plotH - 4, Math.max(plannedY, targetY) + 16);
  const plannedOnTop = targetTotal <= 0 || plannedY <= targetY;
  const labelX = (x(n - 1) - 6).toFixed(1);
  out += `<circle cx="${x(n - 1).toFixed(1)}" cy="${plannedY.toFixed(1)}" r="3.5" style="fill:var(--brand)"/>`
    + `<text x="${labelX}" y="${(plannedOnTop ? aboveY : belowY).toFixed(1)}" text-anchor="end" class="ax ax-strong">${formatHours(last.cumPlanned)}h planned</text>`;
  if (targetTotal > 0) {
    out += `<text x="${labelX}" y="${(plannedOnTop ? belowY : aboveY).toFixed(1)}" text-anchor="end" class="ax ax-ref">${formatHours(targetTotal)}h target</text>`;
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
    : override.month === 'partial' ? `Partial ${formatHours(partialDayHours(resource.id))}h default` : `Full ${formatHours(fullDayHours(resource.id))}h default`;
  if (resource.dayHours) text += ` · own ${formatHours(resource.dayHours)}h day`;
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
      : (range ? (month.allocHours ? Math.round((target * s.allocHours / month.allocHours) * 4) / 4 : 0) : target);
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

  const weekPace = weeks.map(w => w.indices.filter(i => !dates[i].isWeekend && !dates[i].isHoliday).length * pace.avgTarget);
  const weekTotals = weeks.map(w => capacity.weekTotals[w.num] || 0);
  const targetSum = roundToQuarter(weekPace.reduce((a, v) => a + v, 0));
  table.querySelector('tfoot').innerHTML = `
    <tr><td>Team</td>${weekTotals.map(v => `<td class="num">${formatHours(v)}</td>`).join('')}<td class="num">${formatHours(capacity.grandTotal)}</td></tr>
    <tr class="tfoot-sub"><td>Target pace</td>${weekPace.map(v => `<td class="num">${formatHours(toQuarterHour(v))}</td>`).join('')}<td class="num">${formatHours(toQuarterHour(targetSum))}</td></tr>
    <tr class="tfoot-sub"><td>Vs. pace</td>${weekTotals.map((v, i) => {
      const diff = toQuarterHour(v - weekPace[i]);
      return `<td class="num ${diff >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(diff)}</td>`;
    }).join('')}<td class="num ${capacity.grandTotal - targetSum >= 0 ? 'pos-text' : 'neg-text'}">${formatSigned(toQuarterHour(capacity.grandTotal - targetSum))}</td></tr>`;
}

/* ---- Calculations tab events ---- */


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
  if (!dated) return;
  const dateObj = new Date(dated.dataset.date + 'T00:00:00');
  if (dateObj.getMonth() !== currentMonth || dateObj.getFullYear() !== currentYear) setMonth(dateObj.getFullYear(), dateObj.getMonth());
  openDayModal(dateObj);
}
document.getElementById('dayGrid').addEventListener('click', onDayTableClick);
document.getElementById('dayLedger').addEventListener('click', onDayTableClick);

/** Shares the month target in proportion to the hours each person is booked to bill (a partial day counts half). */
document.getElementById('splitTargetsBtn').addEventListener('click', () => {
  const monthData = getMonthData(getCurrentMonthKey());
  const targetTotal = getTargetTotal(monthData);
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const matrix = buildDayMatrix(capacity);
  const weights = matrix.rows.map(row => {
    const s = summarizeRow(row, capacity, null);
    return { id: row.resource.id, days: Math.max(0, s.allocHours - s.unbillableHours - s.leaveHours) };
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
      const base = baseHoursFor(resolveBillingType(monthKey, resourceObj.id, dateStr, weekNum), resourceObj.id);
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

/** `presetAction` picks the tab the dialog opens on, e.g. 'leave' from a Book leave button. */
function openAmendModal(resourceId, presetRange, presetAction) {
  const resource = state.resourceList.find(r => r.id === resourceId);
  if (!resource || !canEdit()) return;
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
  const startAction = AMEND_ACTIONS.some(a => a.value === presetAction) ? presetAction : AMEND_ACTIONS[0].value;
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
        ${AMEND_ACTIONS.map(a => `<label class="action-card"><input type="radio" name="amendAction" value="${a.value}"${a.value === startAction ? ' checked' : ''}>
          <span class="action-title">${a.title}</span><span class="action-desc">${a.desc}</span></label>`).join('')}
      </div>
      <div class="action-options">
        <div data-panel="billing">
          <label>Billing for these days
            <select id="amendBilling">
              <option value="full">Full day (${formatHours(fullDayHours(resource.id))}h)</option>
              <option value="partial">Partial day (${formatHours(partialDayHours(resource.id))}h)</option>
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
          <div class="effort-days" id="amendEffortNote" aria-live="polite"></div>
        </div>
        <div data-panel="leave" hidden>
          <label>Type (optional)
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
    if (action === 'leave') return { label: leaveLabelInput.value.trim() || 'Leave', color: leaveColor };
    return {};
  }

  function refresh() {
    const action = selectedAction();
    card.querySelectorAll('[data-panel]').forEach(panel => { panel.hidden = panel.dataset.panel !== action; });
    const percent = parseFloat(effortSlider.value);
    effortReadout.textContent = formatPercent(percent);
    const { from, to } = normalizedRange();
    if (action === 'effort') {
      const counts = { full: 0, partial: 0 };
      const weeks = buildCalendarWeeks(currentYear, currentMonth);
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const dateObj = dateFromKey(d);
        const weekNum = getWeekNumberForDate(dateObj, weeks);
        if (isWeekend(dateObj) || !isResourceEligibleForBulkAdjust(monthKey, resource, d, weekNum)) continue;
        counts[resolveBillingType(monthKey, resource.id, d, weekNum)]++;
      }
      const lines = ['full', 'partial'].filter(type => counts[type]).map(type => {
        const base = baseHoursFor(type, resource.id);
        return `<div class="bulk-preview-row"><span>${pluralize(counts[type], `${type} day`)}</span>`
          + `<strong>${formatHours(base)}h → ${formatHours(Math.max(0, roundToQuarter(base * percent / 100)))}h a day</strong></div>`;
      });
      effortNote.innerHTML = (lines.join('') || '<div class="bulk-preview-row"><span>No working days to change in this range.</span></div>')
        + '<p class="option-note">Replaces any fine-tune on those days.</p>';
    }

    const opts = readOpts(action);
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
  if (startAction === 'leave') leaveLabelInput.focus();
}

/* =========================================================
   SETTINGS
   ========================================================= */

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Reads a pasted holiday list, one per line, the name and the date in either order:
 *   Republic Day - 26/01/2027      26-01-2027 Republic Day      2027-01-26, Republic Day
 *   Holi: 22 Mar 2027              March 22, 2027 Holi
 * Numeric dates are day first (DD/MM/YYYY). Returns the holidays found and the lines it could not read.
 */
function parseHolidayList(text) {
  const items = [];
  const bad = [];
  const patterns = [
    { re: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/, ymd: m => [m[1], m[2], m[3]] },
    { re: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/, ymd: m => [m[3], m[2], m[1]] },
    { re: /\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?,?[\s-]+(\d{4})\b/i, ymd: m => [m[3], MONTH_NAMES.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, m[1]] },
    { re: /\b([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i, ymd: m => [m[3], MONTH_NAMES.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, m[2]] }
  ];
  text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).forEach(line => {
    for (const { re, ymd } of patterns) {
      const m = line.match(re);
      if (!m) continue;
      const [y, mo, d] = ymd(m).map(Number);
      const dateObj = new Date(y, mo - 1, d);
      if (mo < 1 || dateObj.getMonth() !== mo - 1 || dateObj.getDate() !== d) break; // e.g. 31/02
      const label = line.replace(m[0], ' ').replace(/^[\s\-–—:,|]+|[\s\-–—:,|]+$/g, '').replace(/\s+/g, ' ').slice(0, 60);
      items.push({ dateStr: dateKeyFromDate(dateObj), label: label || 'Holiday' });
      return;
    }
    bad.push(line);
  });
  return { items, bad };
}

/** Every saved holiday in a year, by date. */
function holidaysInYear(year) {
  const list = [];
  Object.entries(state.monthDataByKey).forEach(([key, md]) => {
    if (!key.startsWith(`${year}-`)) return;
    Object.entries(md.holidays).forEach(([dateStr, h]) => list.push({ dateStr, label: h.label }));
  });
  return list.sort((a, b) => a.dateStr.localeCompare(b.dateStr));
}

function formatHolidayLine(h) {
  return `${h.label} - ${h.dateStr.slice(8)}/${h.dateStr.slice(5, 7)}/${h.dateStr.slice(0, 4)}`;
}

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
    <p class="modal-sub">Saved with the plan, so everyone sees the same settings. Undo reverts a save.</p>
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
        <legend>Public holidays</legend>
        <div class="settings-row">
          <label>Year<select name="holidayYear"></select></label>
          <div class="settings-readout" id="setHolidayCount"></div>
        </div>
        <label>One holiday per line, sorted by date. Add, change or delete lines, or paste a whole list, then save.
          <textarea name="holidayList" rows="8" spellcheck="false" placeholder="Republic Day - 26/01/2027&#10;Holi - 22/03/2027&#10;Independence Day - 15/08/2027"></textarea>
        </label>
        <p class="field-help" id="setHolidayReadout"></p>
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
    const rounded = Math.round((base + extra) / step) * step;
    card.querySelector('#setTargetReadout').textContent = `= ${formatHours(base + extra)}h${rounded !== base + extra ? `, rounds to ${formatHours(rounded)}h` : ''}`;
    const full = Number(f('fullDayHours').value) || 0;
    const partialPct = Number(f('partialDayPercent').value) || 0;
    card.querySelector('#setDayReadout').textContent = full > 0 ? `Partial day = ${formatHours(Math.round(full * partialPct / 100 * 1000) / 1000)}h` : '';
    card.querySelector('#setEffortReadout').textContent = full > 0 ? `Steps of ${formatPercent(25 / full)} (0.25h on a full day)` : '';
    describeHolidayEdits();
  }

  /* ---- Public holidays: one editable list per year, saved back into each month ---- */
  const yearSelect = f('holidayYear');
  const holidayText = f('holidayList');
  const holidayYears = new Set([currentYear - 1, currentYear, currentYear + 1]);
  Object.values(state.monthDataByKey).forEach(md => Object.keys(md.holidays).forEach(d => holidayYears.add(Number(d.slice(0, 4)))));
  yearSelect.innerHTML = [...holidayYears].sort((a, b) => a - b).map(y => `<option value="${y}">${y}</option>`).join('');
  yearSelect.value = String(currentYear);
  const savedText = year => holidaysInYear(year).map(formatHolidayLine).join('\n');
  const holidayDrafts = {}; // year -> text, kept while switching years
  let shownYear = currentYear;
  holidayText.value = savedText(shownYear);
  yearSelect.addEventListener('change', () => {
    holidayDrafts[shownYear] = holidayText.value;
    shownYear = Number(yearSelect.value);
    holidayText.value = holidayDrafts[shownYear] ?? savedText(shownYear);
    describeHolidayEdits();
  });

  /** What saving would do: the year's list replaces the saved one; lines dated in other years are added there. */
  function planHolidays() {
    holidayDrafts[shownYear] = holidayText.value;
    const plan = { set: new Map(), remove: new Set(), bad: [], skipped: 0 };
    Object.entries(holidayDrafts).forEach(([year, text]) => {
      if (text === savedText(Number(year))) return; // untouched
      const { items, bad } = parseHolidayList(text);
      plan.bad.push(...bad);
      const listed = new Set(items.map(h => h.dateStr));
      holidaysInYear(Number(year)).forEach(h => { if (!listed.has(h.dateStr)) plan.remove.add(h.dateStr); });
      items.forEach(h => { if (holidayOn(h.dateStr)?.label !== h.label) plan.set.set(h.dateStr, h.label); });
    });
    [...plan.set.keys(), ...plan.remove].forEach(d => {
      if (isMonthLocked(d.slice(0, 7))) { plan.set.delete(d); plan.remove.delete(d); plan.skipped++; }
    });
    return plan;
  }

  function describeHolidayEdits() {
    if (!yearSelect) return; // first fill() runs before the holiday fields are wired
    const count = holidaysInYear(shownYear).length;
    card.querySelector('#setHolidayCount').textContent = `${pluralize(count, 'holiday')} saved for ${shownYear}`;
    const plan = planHolidays();
    const added = [...plan.set.keys()].filter(d => !holidayOn(d)).length;
    const parts = [];
    if (added) parts.push(`${added} to add`);
    if (plan.set.size - added) parts.push(`${plan.set.size - added} to rename`);
    if (plan.remove.size) parts.push(`${plan.remove.size} to remove`);
    let text = parts.length ? `On save: ${parts.join(', ')}.` : 'Each holiday is filed under its own month. Dates are day first: 26/01/2027, 2027-01-26 or 26 Jan 2027.';
    if (plan.skipped) text += ` ${pluralize(plan.skipped, 'change')} in closed months will be skipped.`;
    if (plan.bad.length) text += ` Not understood: ${plan.bad.slice(0, 3).map(l => `"${l}"`).join(', ')}${plan.bad.length > 3 ? ` and ${plan.bad.length - 3} more` : ''}.`;
    card.querySelector('#setHolidayReadout').textContent = text;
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

    const holidayPlan = planHolidays();
    holidayText.setCustomValidity('');
    if (holidayPlan.bad.length) {
      holidayText.setCustomValidity(`Fix or delete the lines that aren't understood: ${holidayPlan.bad.slice(0, 3).join(' | ')}`);
      holidayText.reportValidity();
      return;
    }

    pushUndo('Change settings');
    holidayPlan.remove.forEach(d => { delete getMonthData(d.slice(0, 7)).holidays[d]; });
    holidayPlan.set.forEach((label, d) => { getMonthData(d.slice(0, 7)).holidays[d] = { label }; });
    if (!isMonthLocked()) {
      monthData.target.baseHours = values.baseHours;
      monthData.target.additionalHours = values.additionalHours;
    }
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
    const holidayChanges = holidayPlan.set.size + holidayPlan.remove.size;
    showToast(holidayChanges ? `Settings saved · ${pluralize(holidayChanges, 'holiday change')}` : 'Settings saved', UNDO_TOAST);
  });
  card.querySelector('#settingsReset').addEventListener('click', () => fill(DEFAULT_SETTINGS, false));
  card.querySelector('#settingsCancel').addEventListener('click', closeModal);

  fill(settings, true);
  if (isMonthLocked()) {
    ['baseHours', 'additionalHours'].forEach(name => { f(name).disabled = true; });
    card.querySelector('#setTargetReadout').textContent = 'Month closed';
  }
  mountModal(card);
}

document.getElementById('calcSettingsBtn').addEventListener('click', openSettingsModal);

// Links anywhere in the page: data-open-settings opens Settings (the one place the target is set),
// data-goto="<tab>" switches tabs (used by the Help tab).
document.getElementById('lockMonthBtn').addEventListener('click', toggleMonthLock);

// A tooltip that follows the cursor over anything with data-tip (the capacity bar's segments).
const hoverTip = document.createElement('div');
hoverTip.className = 'hover-tip';
hoverTip.hidden = true;
document.body.appendChild(hoverTip);
document.addEventListener('mousemove', e => {
  const target = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
  if (!target) { hoverTip.hidden = true; return; }
  hoverTip.textContent = target.dataset.tip;
  hoverTip.hidden = false;
  const x = Math.min(e.clientX + 14, window.innerWidth - hoverTip.offsetWidth - 8);
  const y = e.clientY + 18 + hoverTip.offsetHeight > window.innerHeight ? e.clientY - hoverTip.offsetHeight - 10 : e.clientY + 18;
  hoverTip.style.left = `${x}px`;
  hoverTip.style.top = `${y}px`;
});

document.addEventListener('click', e => {
  if (e.target.closest('[data-open-settings]')) { openSettingsModal(); return; }
  if (e.target.closest('[data-toggle-lock]')) { toggleMonthLock(); return; }
  if (e.target.closest('[data-edit-key]')) { showPasscodeDialog(''); return; }
  const goto = e.target.closest('[data-goto]');
  if (goto) {
    setActiveTab(goto.dataset.goto);
    document.getElementById('tab-' + goto.dataset.goto).scrollIntoView({ block: 'start' });
    document.getElementById('tabbtn-' + goto.dataset.goto).focus();
  }
});

/* =========================================================
   CLOUD SYNC DIALOGS
   ========================================================= */

function cloudSummary(data, when) {
  const months = Object.keys(JSON.parse(serializeState(undefined, normalizeState(data))).monthDataByKey).length;
  return `${pluralize(data.resourceList.length, 'person', 'people')}, ${pluralize(months, 'month')} planned${when ? ` · saved ${when}` : ''}`;
}

/** Both copies changed since they last matched: the user decides, nothing is merged silently. */
function openCloudChoice(remote) {
  setCloudStatus('conflict');
  prepareModal();
  const card = document.createElement('div');
  card.className = 'modal-card';
  const when = remote.updatedAt
    ? new Date(remote.updatedAt).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
    : '';
  card.innerHTML = `
    <h3>Which copy should we keep?</h3>
    <p class="modal-sub">The cloud copy and this browser have both changed since they last matched.</p>
    <dl class="cloud-compare">
      <dt>Cloud</dt><dd>${escapeHtml(cloudSummary(remote.state, when))}</dd>
      <dt>This browser</dt><dd>${escapeHtml(cloudSummary(state))}</dd>
    </dl>
    <p class="field-help">Loading the cloud copy replaces this browser's data (Undo brings it back). Uploading replaces the cloud copy for everyone.</p>
    <div class="modal-actions">
      <button type="button" class="ghost-btn" id="cloudUseLocal">Upload this browser's copy</button>
      <button type="button" class="primary-btn" id="cloudUseRemote">Load the cloud copy</button>
    </div>`;
  card.querySelector('#cloudUseRemote').addEventListener('click', () => {
    closeModal();
    applyCloudCopy(remote, 'Load cloud copy');
  });
  card.querySelector('#cloudUseLocal').addEventListener('click', () => {
    closeModal();
    cloud.revision = remote.revision;
    cloud.pending = true;
    storeCloud();
    setCloudStatus('saving');
    pushToCloud();
  });
  mountModal(card);
}

/* =========================================================
   TABS
   ========================================================= */

const TAB_NAMES = ['resources', 'calendar', 'leaves', 'calc', 'help'];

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
   DOWNLOADS (CSV report)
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

/** Everything both reports need for the month in view, computed once. */
function buildMonthReport() {
  const capacity = computeMonthCapacity(currentYear, currentMonth);
  const monthData = getMonthData(capacity.monthKey);
  const matrix = buildDayMatrix(capacity);
  const days = summarizeDays(matrix, capacity);
  const targetTotal = getTargetTotal(monthData);
  const pace = computePace(capacity, targetTotal);
  const targets = getResourceTargets(monthData);
  const people = matrix.rows.map(row => {
    const st = summarizeRow(row, capacity, null);
    const override = getResourceOverride(capacity.monthKey, row.resource.id);
    const target = typeof targets[row.resource.id] === 'number' ? targets[row.resource.id] : null;
    const rate = getRate(row.resource.id);
    return {
      resource: row.resource, row, st, target, rate,
      billing: override.unbillableMonth ? 'Unbillable' : (override.month === 'partial' ? 'Partial' : 'Full'),
      dayHours: fullDayHours(row.resource.id),
      billingHours: override.month === 'partial' ? partialDayHours(row.resource.id) : fullDayHours(row.resource.id),
      variance: target == null ? null : roundToQuarter(st.billableHours - target),
      value: rate == null ? null : st.billableHours * rate,
      assigned: row.resource.startDate || row.resource.endDate ? `${row.resource.startDate || '…'} to ${row.resource.endDate || 'ongoing'}` : 'Ongoing'
    };
  });
  const team = sumStats(people.map(p => p.st));
  const weeks = capacity.weeks.map((week, idx) => {
    const inMonth = week.filter(d => d.getMonth() === currentMonth);
    if (!inMonth.length) return null;
    const num = idx + 1;
    const workingDays = capacity.orderedDates.filter(d => d.weekNum === num && !d.isWeekend && !d.isHoliday).length;
    const planned = roundToQuarter(capacity.weekTotals[num] || 0);
    const pacePlan = toQuarterHour(workingDays * pace.avgTarget);
    return { num, start: inMonth[0], end: inMonth[inMonth.length - 1], workingDays, planned, pace: pacePlan, diff: toQuarterHour(planned - pacePlan) };
  }).filter(Boolean);
  const leaves = collectLeaveRanges(capacity.orderedDates[0].dateStr, capacity.orderedDates[capacity.orderedDates.length - 1].dateStr);
  const holidays = capacity.orderedDates.filter(d => d.isHoliday).map(d => ({ day: d, label: monthData.holidays[d.dateStr].label, cost: holidayCost(d.dateStr) }));
  const value = people.reduce((sum, p) => sum + (p.value || 0), 0);
  return {
    capacity, monthData, matrix, days, targetTotal, targetRounded: roundTarget(targetTotal), pace, people, team, weeks, leaves, holidays,
    value, showValue: hasRates(), monthLabel: formatMonthLabel(currentYear, currentMonth), locked: isMonthLocked(capacity.monthKey),
    gap: roundToQuarter(capacity.grandTotal - targetTotal)
  };
}

/** The month as a spreadsheet for finance: summary, per person, every day, weeks, leave and holidays. */
function buildMonthCsv() {
  const r = buildMonthReport();
  const { capacity, monthData, people, team } = r;
  const settings = getSettings();
  const pct = v => (v == null ? '' : Math.round(v * 100));
  const rows = [];
  const section = title => { rows.push([]); rows.push([title.toUpperCase()]); };

  rows.push([`Resource Planner: ${r.monthLabel}`]);
  rows.push(['Generated', new Date().toLocaleString('en-GB')]);
  rows.push(['Month status', r.locked ? 'Closed (final)' : 'Open']);
  rows.push(['Team day', `Full ${formatHours(settings.fullDayHours)}h, partial ${settings.partialDayPercent}% of a person's full day`]);

  section('Summary');
  rows.push(['Planned billable hours', formatHours(capacity.grandTotal)]);
  rows.push(['Target (base + additional)', formatHours(r.targetTotal), `${formatHours(monthData.target.baseHours)} + ${formatHours(monthData.target.additionalHours)}`]);
  rows.push([`Target rounded to ${settings.targetRoundingStep}h`, formatHours(r.targetRounded)]);
  rows.push(['Gap to target', formatHours(r.gap)]);
  rows.push(['Allocated hours (Full/Partial days)', formatHours(team.allocHours)]);
  rows.push(['Team utilization %', pct(team.utilization), `goal ${settings.utilizationGoal}%`]);
  rows.push(['Working days', capacity.workingDayCount]);
  rows.push(['Public holidays', capacity.holidayCount, `${formatHours(team.holidayHours)}h of team billing`]);
  rows.push(['Leave days', team.leaveDays, `${formatHours(team.leaveHours)}h lost`]);
  rows.push(['Unbillable person-days', team.unbillableDays, `${formatHours(team.unbillableHours)}h`]);
  rows.push(['Weekend overtime hours', formatHours(team.otHours)]);
  rows.push(['Net fine-tunes (hours)', formatHours(team.fineTuneNet)]);
  if (r.showValue) rows.push([`Billable value${settings.currency ? ` (${settings.currency})` : ''}`, Math.round(r.value)]);

  section('Per person');
  rows.push(['Person', 'On project', 'Billing default', 'Billing day h', 'Full day h', 'Available days', 'Days worked', 'Full days', 'Partial days',
    'Allocated h', 'Billable h', 'Utilization %', 'Leave days', 'Leave h lost', 'Leave types', 'Holidays', 'Unbillable days',
    'Weekend OT h', 'Fine-tunes h', 'Avg h / day worked', 'Target h', 'Variance h', 'Share of team %', ...(r.showValue ? ['Rate', 'Value'] : [])]);
  people.forEach(p => {
    const st = p.st;
    rows.push([p.resource.name, p.assigned, p.billing, formatHours(p.billingHours), formatHours(p.dayHours), st.availableDays, st.workedDays, st.fullDays, st.partialDays,
      formatHours(st.allocHours), formatHours(st.billableHours), pct(st.utilization), st.leaveDays, formatHours(st.leaveHours),
      Array.from(st.leaveGroups.values()).map(g => `${g.label} x${g.dates.length}`).join('; '), st.holidayDays, st.unbillableDays,
      formatHours(st.otHours), formatHours(st.fineTuneNet), formatAvg(st.avgPerDay),
      p.target == null ? '' : formatHours(p.target), p.variance == null ? '' : formatHours(p.variance),
      capacity.grandTotal ? Math.round((st.billableHours / capacity.grandTotal) * 1000) / 10 : '',
      ...(r.showValue ? [p.rate == null ? '' : p.rate, p.value == null ? '' : Math.round(p.value)] : [])]);
  });
  rows.push(['Team', '', '', '', '', team.availableDays, team.workedDays, team.fullDays, team.partialDays, formatHours(team.allocHours),
    formatHours(team.billableHours), pct(team.utilization), team.leaveDays, formatHours(team.leaveHours), '', team.holidayDays,
    team.unbillableDays, formatHours(team.otHours), formatHours(team.fineTuneNet), '', '', '', 100, ...(r.showValue ? ['', Math.round(r.value)] : [])]);

  section('Day by day (hours; L = leave, H = holiday, U = unbillable)');
  rows.push(['Date', 'Day', 'Week', 'Type', ...people.map(p => p.resource.name), 'Total', 'Target pace', 'People working', 'On leave', 'Leave h lost', 'Notes']);
  capacity.orderedDates.forEach((day, i) => {
    const holiday = monthData.holidays[day.dateStr];
    const notes = holiday ? [holiday.label] : [];
    const cells = people.map(p => {
      const c = p.row.cells[i];
      if (c.status === 'leave') { notes.push(`${p.resource.name}: ${c.label || 'Leave'}`); return 'L'; }
      if (c.status === 'holiday') return 'H';
      if (c.status === 'unbillable') return 'U';
      if (c.status === 'working' && c.adjustment) notes.push(`${p.resource.name}: fine-tuned ${formatSigned(c.adjustment)}h`);
      return c.hours ? formatHours(c.hours) : '';
    });
    const isWorking = !day.isWeekend && !day.isHoliday;
    rows.push([day.dateStr, day.dateObj.toLocaleDateString('en-GB', { weekday: 'short' }), day.weekNum,
      holiday ? 'Public holiday' : (day.isWeekend ? 'Weekend' : 'Working day'), ...cells, formatHours(day.total),
      isWorking ? formatAvg(r.pace.avgTarget) : '', r.days[i].working, r.days[i].onLeave.length, formatHours(r.days[i].leaveHours), notes.join('; ')]);
  });
  rows.push(['Total', '', '', '', ...people.map(p => formatHours(p.st.billableHours)), formatHours(capacity.grandTotal), formatHours(r.targetTotal), '', team.leaveDays, formatHours(team.leaveHours), '']);

  section('Weeks');
  rows.push(['Week', 'Dates', 'Working days', ...people.map(p => p.resource.name), 'Team', 'Target pace', 'Vs pace']);
  r.weeks.forEach(w => rows.push([`Week ${w.num}`, `${formatShortDate(w.start)} - ${formatShortDate(w.end)}`, w.workingDays,
    ...people.map(p => formatHours(roundToQuarter(capacity.resourceWeekTotals[p.resource.id][w.num] || 0))), formatHours(w.planned), formatHours(w.pace), formatHours(w.diff)]));

  section('Leave');
  rows.push(['Person', 'Type', 'From', 'To', 'Working days']);
  r.leaves.forEach(l => rows.push([l.resource.name, l.label, l.start, l.end, l.workingDays]));
  if (!r.leaves.length) rows.push(['None this month']);

  section('Public holidays');
  rows.push(['Date', 'Holiday', 'Team billing h']);
  r.holidays.forEach(h => rows.push([h.day.dateStr, h.label, h.day.isWeekend ? 0 : formatHours(h.cost)]));
  if (!r.holidays.length) rows.push(['None this month']);

  return rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}

document.getElementById('exportCsvBtn').addEventListener('click', () => {
  // Leading BOM so Excel reads the en-dash and em-dash as UTF-8.
  downloadFile(`resource-planner-${getCurrentMonthKey()}.csv`, '﻿' + buildMonthCsv(), 'text/csv;charset=utf-8');
  showToast('CSV exported');
});

// A4 landscape is 297 × 210mm; with 8mm margins the page holds 281 × 194mm. The report is laid out
// at that width and scaled down (never up) so it always prints on exactly one page.
const REPORT_CSS = `
@page { size: A4 landscape; margin: 8mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html, body { margin: 0; background: #E9ECF2; }
body { font: 10px/1.35 Inter, sans-serif; color: #171C2C; }
.toolbar { display: flex; justify-content: center; gap: 12px; align-items: center; padding: 12px; color: #5B6478; font-size: 12px; }
.toolbar button { font: 600 13px Inter, sans-serif; padding: 8px 16px; border: 0; border-radius: 8px; background: #4A46E8; color: #fff; cursor: pointer; }
.sheet { width: 281mm; height: 193mm; margin: 0 auto 24px; background: #fff; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,.12); }
#page { width: 281mm; padding: 0; transform-origin: top left; }
@media print {
  html, body { background: #fff; }
  .toolbar { display: none; }
  .sheet { margin: 0; box-shadow: none; page-break-after: avoid; break-after: avoid; }
}
header { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; border-bottom: 2.5px solid #4A46E8; padding-bottom: 6px; margin-bottom: 8px; }
h1 { font: 700 18px 'Space Grotesk', sans-serif; margin: 0; }
h2 { font: 600 11px 'Space Grotesk', sans-serif; margin: 9px 0 4px; color: #2D2A78; }
.muted { color: #5B6478; }
.tag { display: inline-block; margin-left: 8px; padding: 1px 7px; border-radius: 99px; font: 600 9px Inter, sans-serif; vertical-align: middle; }
.tag.closed { background: #FBECD8; color: #9A5A12; } .tag.open { background: #ECEBFF; color: #4A46E8; }
.cards { display: grid; grid-template-columns: repeat(var(--n), minmax(0, 1fr)); gap: 6px; }
.card { border: 1px solid #E1E5EC; border-radius: 6px; padding: 5px 8px; background: #F4F6FA; }
.card .l { font-size: 8px; text-transform: uppercase; letter-spacing: .05em; color: #5B6478; }
.card .v { font: 600 15px 'IBM Plex Mono', monospace; }
.card .s { font-size: 8.5px; color: #5B6478; }
.pos { color: #0B8A7C; } .neg { color: #C0294F; }
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid #E1E5EC; padding: 2.5px 5px; text-align: left; }
thead th { background: #F4F6FA; color: #5B6478; font-weight: 600; font-size: 8.5px; }
.num { text-align: right; font-family: 'IBM Plex Mono', monospace; white-space: nowrap; }
.grid { table-layout: fixed; }
.grid th, .grid td { padding: 2px 0; text-align: center; font: 500 8px 'IBM Plex Mono', monospace; }
.grid .name { text-align: left; padding: 2px 5px; font: 600 9px Inter, sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.grid .we { background: #EEF0F4; color: #8B93A6; }
.grid .hol { background: #E1F1FB; color: #0B6E9E; font-weight: 700; }
.grid .f { background: #DEF7F1; color: #0B6E63; }
.grid .p { background: #FBECD8; color: #9A5A12; }
.grid .adj { box-shadow: inset 0 -2px 0 #4A46E8; }
.grid .lv { background: #FCE3EA; color: #C0294F; font-weight: 700; }
.grid .ub, .grid .na { color: #8B93A6; }
.grid .tot { background: #ECEBFF; font-weight: 700; }
.dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
.legend { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 4px; color: #5B6478; font-size: 8.5px; }
.legend i { display: inline-block; min-width: 16px; padding: 0 3px; margin-right: 4px; border-radius: 3px; text-align: center; font: 700 8px 'IBM Plex Mono', monospace; font-style: normal; }
.split { display: grid; grid-template-columns: 1.15fr 1fr 0.8fr; gap: 10px; }
footer { margin-top: 8px; padding-top: 5px; border-top: 1px solid #E1E5EC; color: #8B93A6; font-size: 8px; display: flex; justify-content: space-between; }
`;

/** Printable one-page billing report for the month in view, saved as PDF from the print dialog. */
function buildMonthReportHtml() {
  const r = buildMonthReport();
  const { capacity, monthData, people, team, showValue } = r;
  const settings = getSettings();
  const pct = v => (v == null ? '—' : `${Math.round(v * 100)}%`);
  const signed = v => `${v >= 0 ? '+' : ''}${formatHours(v)}`;
  const shortD = d => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

  const cards = [
    ['Planned billable', `${formatHours(capacity.grandTotal)}h`, `${pct(r.targetTotal ? capacity.grandTotal / r.targetTotal : null)} of target`, ''],
    ['Target', `${formatHours(r.targetTotal)}h`, `${formatHours(monthData.target.baseHours)} base + ${formatHours(monthData.target.additionalHours)} additional`, ''],
    ['Gap to target', `${signed(r.gap)}h`, r.targetRounded !== r.targetTotal ? `rounded target ${formatHours(r.targetRounded)}h` : (r.gap >= 0 ? 'on target' : 'short'), r.gap >= 0 ? 'pos' : 'neg'],
    ['Team utilization', pct(team.utilization), `${formatHours(team.billableHours)}h of ${formatHours(team.allocHours)}h allocated · goal ${settings.utilizationGoal}%`, ''],
    ['Leave', `${team.leaveDays}d`, `${formatHours(team.leaveHours)}h of billing lost`, ''],
    ['Calendar', `${capacity.workingDayCount} days`, `${pluralize(capacity.holidayCount, 'holiday')} · ${formatHours(team.otHours)}h weekend OT`, ''],
    ['Team', `${people.length}`, `${team.unbillableDays} unbillable person-days`, ''],
    ...(showValue ? [['Billable value', escapeHtml(formatMoney(r.value)), grandAvg(r.value, capacity.grandTotal), '']] : [])
  ];
  function grandAvg(value, hours) { return hours ? `avg ${escapeHtml(formatMoney(value / hours))}/h` : ''; }

  const headCells = capacity.orderedDates.map(day => {
    const cls = day.isHoliday ? 'hol' : (day.isWeekend ? 'we' : '');
    return `<th class="${cls}">${day.dateObj.getDate()}<br>${day.dateObj.toLocaleDateString('en-GB', { weekday: 'narrow' })}</th>`;
  }).join('');
  const gridRows = people.map(p => {
    const cells = p.row.cells.map((c, i) => {
      const day = capacity.orderedDates[i];
      if (c.status === 'working') return `<td class="${day.isWeekend ? 'f' : (c.billingType === 'full' ? 'f' : 'p')}${c.adjustment ? ' adj' : ''}">${formatHours(c.hours)}</td>`;
      if (c.status === 'leave') return '<td class="lv">L</td>';
      if (c.status === 'holiday') return '<td class="hol">H</td>';
      if (day.isWeekend) return '<td class="we"></td>';
      if (c.status === 'unbillable') return '<td class="ub">U</td>';
      return '<td class="na">–</td>';
    }).join('');
    return `<tr><td class="name">${escapeHtml(p.resource.name)}</td>${cells}<td class="tot">${formatHours(p.st.billableHours)}</td><td class="tot">${pct(p.st.utilization)}</td></tr>`;
  }).join('');
  const dayTotals = capacity.orderedDates.map(day => `<td class="${day.isHoliday ? 'hol' : (day.isWeekend ? 'we' : 'tot')}">${day.total ? formatHours(day.total) : ''}</td>`).join('');

  const personRows = people.map(p => {
    const st = p.st;
    return `<tr><td><span class="dot" style="background:${getResourceColor(p.resource.id)}"></span>${escapeHtml(p.resource.name)}</td>
      <td>${p.billing}${p.billing === 'Unbillable' ? '' : ` · ${formatHours(p.billingHours)}h/day`}</td><td>${escapeHtml(p.assigned)}</td>
      <td class="num">${st.workedDays}/${st.availableDays}</td><td class="num">${st.fullDays}/${st.partialDays}</td>
      <td class="num">${formatHours(st.allocHours)}</td><td class="num"><strong>${formatHours(st.billableHours)}</strong></td><td class="num">${pct(st.utilization)}</td>
      <td class="num">${st.leaveDays}d · ${formatHours(st.leaveHours)}h</td><td class="num">${st.unbillableDays}</td><td class="num">${formatHours(st.otHours)}</td>
      <td class="num">${formatHours(st.fineTuneNet)}</td>
      <td class="num">${p.target == null ? '—' : formatHours(p.target)}</td>
      <td class="num ${p.variance == null ? '' : (p.variance >= 0 ? 'pos' : 'neg')}">${p.variance == null ? '—' : signed(p.variance)}</td>
      ${showValue ? `<td class="num">${p.value == null ? '—' : escapeHtml(formatMoney(p.value))}</td>` : ''}</tr>`;
  }).join('');

  const weekRows = r.weeks.map(w => `<tr><td>W${w.num} · ${shortD(w.start)}–${shortD(w.end)}</td>
    <td class="num">${w.workingDays}</td><td class="num">${formatHours(w.planned)}</td><td class="num">${formatHours(w.pace)}</td>
    <td class="num ${w.diff >= 0 ? 'pos' : 'neg'}">${signed(w.diff)}</td></tr>`).join('');
  // One row per person, so the table stays as short as the team however much leave there is.
  const leaveRows = people.filter(p => p.st.leaveDays).map(p => {
    const ranges = r.leaves.filter(l => l.resource.id === p.resource.id && l.workingDays)
      .map(l => `${escapeHtml(l.label)} ${escapeHtml(formatRange(l.start, l.end).replace(/(Mon|Tue|Wed|Thu|Fri|Sat|Sun), /g, ''))}`);
    return `<tr><td><span class="dot" style="background:${getResourceColor(p.resource.id)}"></span>${escapeHtml(p.resource.name)}</td>
      <td>${ranges.join(' · ')}</td><td class="num">${p.st.leaveDays}d · ${formatHours(p.st.leaveHours)}h</td></tr>`;
  }).join('');
  const holidayRows = r.holidays.map(h => `<tr><td>${shortD(h.day.dateObj)}</td><td>${escapeHtml(h.label)}</td><td class="num">${h.day.isWeekend ? 'weekend' : formatHours(h.cost) + 'h'}</td></tr>`).join('');
  const generatedAt = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>Resource billing - ${r.monthLabel}</title>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500;600&display=swap" rel="stylesheet">
<style>${REPORT_CSS}</style></head><body>
<div class="toolbar"><span>One A4 landscape page. In the print dialog choose "Save as PDF".</span><button type="button" onclick="print()">Print / Save as PDF</button></div>
<div class="sheet"><div id="page">
<header>
  <div><h1>Resource billing — ${r.monthLabel}<span class="tag ${r.locked ? 'closed' : 'open'}">${r.locked ? 'Closed · final' : 'Open · plan'}</span></h1>
    <div class="muted">Planned billable hours per person per day. Full day ${formatHours(settings.fullDayHours)}h, partial ${settings.partialDayPercent}% of a person's day.</div></div>
  <div class="muted">Generated ${generatedAt}</div>
</header>
<div class="cards" style="--n:${cards.length}">${cards.map(([l, v, sub, cls]) => `<div class="card"><div class="l">${l}</div><div class="v ${cls}">${v}</div><div class="s">${sub}</div></div>`).join('')}</div>

<h2>Daily billing by person (hours)</h2>
<table class="grid">
  <colgroup><col style="width:30mm">${capacity.orderedDates.map(() => '<col>').join('')}<col style="width:11mm"><col style="width:10mm"></colgroup>
  <thead><tr><th class="name">Person</th>${headCells}<th class="tot">Total</th><th class="tot">Util</th></tr></thead>
  <tbody>${gridRows || `<tr><td class="name" colspan="${capacity.orderedDates.length + 3}">No one is assigned this month.</td></tr>`}</tbody>
  <tfoot><tr><td class="name">Team</td>${dayTotals}<td class="tot">${formatHours(capacity.grandTotal)}</td><td class="tot">${pct(team.utilization)}</td></tr></tfoot>
</table>
<div class="legend">
  <span><i style="background:#DEF7F1;color:#0B6E63">${formatHours(settings.fullDayHours)}</i>Full day</span><span><i style="background:#FBECD8;color:#9A5A12">${formatHours(partialDayHours())}</i>Partial day</span>
  <span><i style="box-shadow:inset 0 -2px 0 #4A46E8">7.5</i>Fine-tuned</span><span><i style="background:#FCE3EA;color:#C0294F">L</i>Leave</span>
  <span><i style="background:#E1F1FB;color:#0B6E9E">H</i>Public holiday</span><span><i style="background:#EEF0F4">&nbsp;</i>Weekend</span>
  <span><i style="color:#8B93A6">U</i>Unbillable</span><span><i style="color:#8B93A6">–</i>Not on project</span>
</div>

<h2>People</h2>
<table>
  <thead><tr><th>Person</th><th>Billing</th><th>On project</th><th class="num">Worked/avail. days</th><th class="num">Full/partial</th><th class="num">Allocated h</th><th class="num">Billable h</th><th class="num">Util.</th><th class="num">Leave</th><th class="num">Unbillable d</th><th class="num">Wknd OT h</th><th class="num">Fine-tunes h</th><th class="num">Target</th><th class="num">Variance</th>${showValue ? '<th class="num">Value</th>' : ''}</tr></thead>
  <tbody>${personRows}</tbody>
</table>

<div class="split">
  <div><h2>Leave</h2><table><thead><tr><th>Person</th><th>Type and dates</th><th class="num">Cost</th></tr></thead>
    <tbody>${leaveRows || '<tr><td colspan="3" class="muted">None this month</td></tr>'}</tbody></table></div>
  <div><h2>Weeks vs. target pace</h2><table><thead><tr><th>Week</th><th class="num">Work days</th><th class="num">Planned</th><th class="num">Pace</th><th class="num">Diff</th></tr></thead>
    <tbody>${weekRows}</tbody></table></div>
  <div><h2>Public holidays</h2><table><thead><tr><th>Date</th><th>Holiday</th><th class="num">Team h</th></tr></thead>
    <tbody>${holidayRows || '<tr><td colspan="3" class="muted">None this month</td></tr>'}</tbody></table></div>
</div>
<footer><span>Resource Planner · ${r.monthLabel}</span><span>Generated ${generatedAt}</span></footer>
</div></div>
<script>
  // Shrink to fit the one page (194mm tall) after fonts load, then open the print dialog.
  function fit() {
    const page = document.getElementById('page');
    page.style.transform = '';
    const sheet = page.parentElement;
    const scale = Math.min(1, sheet.clientHeight / page.scrollHeight, sheet.clientWidth / page.scrollWidth);
    page.style.transform = 'scale(' + scale + ')';
    page.style.width = (100 / scale) + '%';
  }
  addEventListener('load', () => document.fonts.ready.then(() => { fit(); setTimeout(print, 250); }));
</script>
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

document.getElementById('lockForm').addEventListener('submit', async e => {
  e.preventDefault();
  const input = document.getElementById('lockInput');
  const button = document.getElementById('lockSubmit');
  const error = document.getElementById('lockError');
  const fail = message => {
    error.textContent = message;
    error.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    input.focus();
  };
  const value = input.value.trim();
  if (!value) { fail('Enter the passcode.'); return; }
  passcode = value;
  button.disabled = true;
  button.textContent = 'Checking…';
  let res = null;
  try { res = await cloudFetch('GET'); } catch (err) { /* reported below */ }
  button.disabled = false;
  button.textContent = 'Unlock editing';
  if (!res || res.status !== 200 || !res.data.canEdit) {
    passcode = '';
    fail(!res ? "Can't reach the server. Check your connection and try again."
      : res.status === 401 ? "That passcode isn't right." : 'The server is having trouble. Try again in a minute.');
    return;
  }
  const hadChanges = viewerDirty;
  storePasscode(value, document.getElementById('lockRemember').checked);
  input.value = '';
  input.removeAttribute('aria-invalid');
  error.hidden = true;
  hidePasscodeDialog();
  startEditing(res.data);
  showToast(hadChanges ? 'Editing is on. Changes made while viewing were not kept.' : 'Editing is on. Changes are saved for everyone.');
});

document.getElementById('lockCancel').addEventListener('click', hidePasscodeDialog);
document.getElementById('lockScreen').addEventListener('keydown', e => { if (e.key === 'Escape') hidePasscodeDialog(); });

document.getElementById('editKeyBtn').addEventListener('click', async () => {
  if (!editMode) { showPasscodeDialog(''); return; }
  if (!confirm('Stop editing on this device?\n\nYou will need the passcode again to make changes.')) return;
  if (cloud.pending) await pushToCloud();
  storePasscode('', false);
  setEditMode(false);
  showToast('View only on this device');
});
window.addEventListener('online', pullFromCloud);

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
  setEditMode(false); // until the server says otherwise
  renderAll();
  renderUndoButton();
  pullFromCloud();
}

// Left open overnight, the "today" highlight and the bulk-adjust default date would go stale.
// The dashboard's pace and "to date" figures depend on today as well, so re-render everything.
// Coming back to the tab is also when someone else's cloud changes are picked up; leaving it
// (or closing it) sends a change still waiting out the push delay.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (cloudTimer && editMode) pushToCloud(true);
    return;
  }
  followToday();
  pullFromCloud();
});

/** Call when the date may have changed. Re-renders for the new day; if the page was showing the
    month that just ended, it moves on to the new month. Returns whether the day changed. */
let followedDay = startOfToday(); // the day the page last caught up to (any render may move `today` sooner)
function followToday() {
  const now = startOfToday();
  if (now.getTime() === followedDay.getTime()) return false;
  const before = followedDay;
  followedDay = now;
  refreshToday();
  const wasOnCurrentMonth = currentYear === before.getFullYear() && currentMonth === before.getMonth();
  const monthTurned = now.getFullYear() !== before.getFullYear() || now.getMonth() !== before.getMonth();
  if (wasOnCurrentMonth && monthTurned) setMonth(now.getFullYear(), now.getMonth());
  else renderAll();
  return true;
}

// A tab left open and visible (a wall screen, say) gets no visibilitychange, so also wake just
// after each midnight. Timers drift or pause while the computer sleeps, hence the re-arm and the
// once-a-minute fallback check.
function scheduleMidnightTick() {
  const next = new Date(followedDay.getFullYear(), followedDay.getMonth(), followedDay.getDate() + 1, 0, 0, 5);
  setTimeout(() => { followToday(); scheduleMidnightTick(); }, Math.max(1000, next - Date.now()));
}
scheduleMidnightTick();
setInterval(() => { if (!document.hidden) followToday(); }, 60 * 1000);

init();
