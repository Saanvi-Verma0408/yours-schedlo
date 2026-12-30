const SUPABASE_URL = 'https://gowjekaeguxdceibmzvg.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_BZjK8xyn-kXOQof6Y5yGRg_5rnXwtiy';
const GOOGLE_CALENDAR_CLIENT_ID = '645737455340-nmvsj7nre5hqdgekrlkt5elj3p8vqicm.apps.googleusercontent.com';

const supabaseClient =
  window.supabase && SUPABASE_URL.startsWith('https://') && SUPABASE_ANON_KEY
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
    : null;

const PUBLIC_PAGES = new Set(['home', 'manual', 'signin', 'signup', 'setup-1', 'setup-2']);

const COMMANDS_MANUAL = `
ADD TASK
  <title>; <date/day>; <time slot>; <deadline>; <split>; <importance/difficulty>
  Examples:
    Math study; mon, wed; 18:00-19:00; 05-12; yes; hard
    Email boss; today; 09:00-09:15; ; no
    Gym; tue, thu; ; ; ; important

  Fields:
    - title: task name (required)
    - date/day: today, tomorrow, mon/tue/…, 05-12 (MM-DD), 2025-05-12
    - time slot: HH:MM-HH:MM (optional, otherwise auto)
    - deadline: MM-DD, today HH:MM, HH:MM (today), cadence (3,1,d,week)
    - split: yes / no / maybe
    - importance/difficulty: include words “urgent”, “high”, “important”, “hard”, “difficult”

PIN TASK TO A SPECIFIC TIME
  rn- <query>               → now (next 10‑min floor)
  HH:MM- <query>            → today at that time
  MM-DD- <query>            → that date (auto time)
  MM-DD, HH:MM- <query>     → that date and time

MARK DONE
  done- <query>             → mark one pending task done
  done- <query>; today      → recurring: mark done for a specific date
  done- sleep; yesterday    → mark Sleep as done for that date
  done- <query>; mon, wed   → recurring: mark done on those weekdays

INCOMPLETE
  incomp- <query>; yes      → keep the slot, mark incomplete, auto‑schedule a continuation
  incomp- <query>; no       → extend the task now and shift later tasks

SPLIT / DROP
  split- <query>            → split a splittable task into two parts
  drop- <query>             → drop a task

CLEAR
  clear- <query>            → remove matching tasks
  clear- tasks              → remove all non‑recurring tasks
  clear- recurring          → remove all recurring tasks
  clear- unavailable        → clear unavailable time blocks
  clear- unavail            → same as above
  reset- schedule           → wipe tasks, slots and calendar sync maps

REGENERATE
  regenerate                → reshuffle all floating (non‑recurring) tasks
  regenerate- day           → reshuffle that day
  regenerate- task1, task2  → reshuffle specific tasks

SLEEP OVERRIDE (recurring channel)
  Sleep; mon, tue; 03:30-10:30; no
  → sets sleep window for those weekdays
  Sleep; ; 04:00-09:00; no
  → sets default sleep window

FOCUS (focus channel)
  start <url>               → start a focus timer for that site
  <domain>; <minutes>       → block a site
  mod- <domain>; <minutes>  → moderate mode (monitored)
`;

// ─── state ────────────────────────────────────────────────────────────────
let state = JSON.parse(localStorage.getItem('schedlo_v20')) || {
  user: null,
  profile: {
    name: '',
    setupComplete: false,
    sleepHours: '7',
    sleepWindow: 'night',
    sleepStart: '03:30',
    sleepEnd: '10:30',
    sleepSplittability: 'no',
    sleepOverridesByDay: {},
    freeHours: '',
    productiveTime: 'night',
    unavailable: [],
    freeBlocks: []
  },
  tasks: [],
  schedule: [],
  learning: {},
  focusSites: [],
  gcalSyncMap: {},
  completedGCalSlots: [],
  completedRecurringByDate: {},
  clearedTaskIds: [],
  clearedRecurringKeys: [],
  pinnedStartByTaskDate: {},
  shuffleSeed: 1,
  lastLocalMutationAt: 0
};

if (!state.gcalSyncMap || typeof state.gcalSyncMap !== 'object') state.gcalSyncMap = {};
if (!Array.isArray(state.completedGCalSlots)) state.completedGCalSlots = [];
if (!state.completedRecurringByDate || typeof state.completedRecurringByDate !== 'object') state.completedRecurringByDate = {};
if (!Array.isArray(state.clearedTaskIds)) state.clearedTaskIds = [];
if (!Array.isArray(state.clearedRecurringKeys)) state.clearedRecurringKeys = [];
if (!state.pinnedStartByTaskDate || typeof state.pinnedStartByTaskDate !== 'object') state.pinnedStartByTaskDate = {};
if (typeof state.shuffleSeed !== 'number') state.shuffleSeed = 1;
if (!state.profile.sleepOverridesByDay || typeof state.profile.sleepOverridesByDay !== 'object') {
  state.profile.sleepOverridesByDay = {};
}

let pendingActualTaskId = null;
let focusTimer = null;
let siteElapsedSeconds = 0;
let handlingAuthSession = false;
let googleCalendarToken = null;
let googleCalendarTokenExpiry = 0;
let gcalSyncInFlight = false;
let otherTasksCompletedSinceMiss = 0;

// ─── helpers ─────────────────────────────────────────────────────────────
function saveState(markMutation = true) {
  if (markMutation) state.lastLocalMutationAt = Date.now();
  localStorage.setItem('schedlo_v20', JSON.stringify(state));
}

function localDateISO(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDaysISO(dateStr, offsetDays) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function enumerateDatesInclusive(startISO, endISO, maxDays = 180) {
  if (!startISO || !endISO) return [];
  const out = [];
  let cur = startISO;
  let guard = 0;
  while (cur <= endISO && guard < maxDays) {
    out.push(cur);
    cur = addDaysISO(cur, 1);
    guard += 1;
  }
  return out;
}

function toISODateOrNull(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim()) ? val.trim() : null;
}

function nowMinutesOfDay() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

function next10MinFloor(mins) {
  return Math.ceil(mins / 10) * 10;
}

function normalizeSleepWindow(raw) {
  const clean = (raw || '').trim().toLowerCase();
  if (clean.includes('late')) return 'late night';
  if (clean.includes('morn')) return 'morning';
  if (clean.includes('after')) return 'afternoon';
  if (clean.includes('even')) return 'evening';
  if (clean.includes('night')) return 'night';
  return clean || 'night';
}

function toMin(hhmm) {
  const m = (hhmm || '07:00').match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 420;
}

function toHHMM(mins) {
  const wrapped = ((mins % (24 * 60)) + 24 * 60) % (24 * 60);
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}

// ─── sleep helpers ────────────────────────────────────────────────────────
const SLEEP_PERIOD_START = {
  morning: 7 * 60,
  afternoon: 13 * 60,
  evening: 19 * 60,
  night: 3 * 60 + 30,
  'late night': 24 * 60 + 30,
  latenight: 24 * 60 + 30
};

const MAX_SLEEP_OVERRIDE_MIN = 4 * 60;

function computeSleepBounds(sleepWindowLabel, sleepHoursRaw) {
  const period = normalizeSleepWindow(sleepWindowLabel);
  const hoursMatch = String(sleepHoursRaw || '').match(/(\d+(?:\.\d+)?)/);
  const hours = hoursMatch ? Math.max(1, Math.min(16, parseFloat(hoursMatch[1]))) : 7;
  const durationMin = Math.round(hours * 60);
  const configuredStart = state.profile?.sleepStart && period === normalizeSleepWindow(state.profile.sleepWindow)
    ? toMin(state.profile.sleepStart)
    : (SLEEP_PERIOD_START[period] ?? (3 * 60 + 30));
  const endMin = configuredStart + durationMin;

  return {
    period,
    hours: String(hours),
    startMin: configuredStart,
    endMin,
    sleepStart: toHHMM(configuredStart),
    sleepEnd: toHHMM(endMin)
  };
}

function getSleepWindowForDate(dateStr) {
  const bounds = computeSleepBounds(state.profile.sleepWindow, state.profile.sleepHours);
  const defaultDur = Math.max(60, Math.round(parseFloat(bounds.hours || '7') * 60));
  const defaultStart = SLEEP_PERIOD_START[bounds.period] ?? (3 * 60 + 30);
  const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const dowKey = dayKeys[new Date(`${dateStr}T00:00:00`).getDay()];
  const ov = state.profile.sleepOverridesByDay?.[dowKey];
  const dur = ov?.minutes ? Math.max(60, ov.minutes) : defaultDur;
  const start = typeof ov?.start === 'number' ? ov.start % (24 * 60) : defaultStart % (24 * 60);
  return { start, end: start + dur, duration: dur };
}

function getUpcomingSleepAnchor(dateStr) {
  const todayISO = localDateISO(0);
  const nowMin = nowMinutesOfDay();
  const win = getSleepWindowForDate(dateStr);

  if (dateStr === todayISO && nowMin >= win.end) {
    const nextDate = addDaysISO(dateStr, 1);
    const nextWin = getSleepWindowForDate(nextDate);
    return { date: nextDate, start: nextWin.start, end: nextWin.end, crossedMidnight: true };
  }
  return { date: dateStr, start: win.start, end: win.end, crossedMidnight: false };
}

function getActiveDaySpan() {
  const bounds = computeSleepBounds(state.profile.sleepWindow, state.profile.sleepHours);
  const sleepStart = bounds.startMin % (24 * 60);
  const sleepEnd = bounds.endMin % (24 * 60);
  if (sleepStart > sleepEnd) return [sleepEnd, sleepStart];
  return [sleepEnd, sleepStart + 24 * 60];
}

// ─── recurring completion (the critical fix) ──────────────────────────────
function isRecurringDoneOnDate(taskTitle, dateStr) {
  const norm = (taskTitle || '').trim().toLowerCase();
  const list = state.completedRecurringByDate?.[dateStr] || [];
  return list.includes(norm);
}

function markRecurringDoneOnDate(taskTitle, dateStr) {
  const norm = (taskTitle || '').trim().toLowerCase();
  const map = state.completedRecurringByDate || (state.completedRecurringByDate = {});
  if (!Array.isArray(map[dateStr])) map[dateStr] = [];
  if (!map[dateStr].includes(norm)) map[dateStr].push(norm);
}

// ─── anchors / conflicts ──────────────────────────────────────────────────
function isAnchorConflict(dateStr, startMin, endMin, excludeSlot = null) {
  return state.schedule.some(s => {
    if (s === excludeSlot || s.date !== dateStr) return false;
    const isAnchor = Boolean(s.isSleep || s.isRecurringAnchor);
    if (!isAnchor) return false;
    const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
    const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
    return startMin < sEnd && endMin > sStart;
  });
}

// ─── the fixed recurring‑done handling ────────────────────────────────────
function handleRecurringDone(query, qualifier, feedId) {
  // Exact title match first (case‑insensitive). Only ONE recurring task is touched.
  const q = query.trim().toLowerCase();
  const pendingRecurring = state.tasks.filter(t => t.isRecurring && t.status === 'pending');

  let target = pendingRecurring.find(t => t.title.toLowerCase() === q);
  let ambiguous = false;

  if (!target) {
    const partial = pendingRecurring.filter(t => t.title.toLowerCase().includes(q));
    if (partial.length === 0) {
      appendBubble(feedId, `No pending recurring task matched "${query}".`, 'left');
      return;
    }
    if (partial.length > 1) {
      ambiguous = true;
      target = partial[0]; // still mark the first, but warn
    } else {
      target = partial[0];
    }
  }

  const targetDates = qualifier ? resolveDayTokensToDates(qualifier) : null;
  const chosenDate = targetDates ? Array.from(targetDates)[0] : localDateISO(0);

  const matchedSlots = state.schedule.filter(
    s => s.taskId === target.id && (!targetDates || targetDates.has(s.date))
  );

  for (const s of matchedSlots) archiveCompletedSlot(s);
  markRecurringDoneOnDate(target.title, chosenDate);

  state.schedule = state.schedule.filter(s => !matchedSlots.includes(s));

  saveState(true);
  syncCompletedSlotsToGCalIfConnected();
  renderProfileHub();
  renderScheduleLedger();
  pushAllToCloud();

  const note = ambiguous
    ? ` (multiple matches; marked “${target.title}” only — use the full title to avoid ambiguity)`
    : '';
  appendBubble(
    feedId,
    `Marked recurring “${target.title}” as done for ${chosenDate}${note}.`,
    'left'
  );
}

// ─── done‑ command (updated) ───────────────────────────────────────────────
// Inside runTaskCommand, replace the recurring branch with:

/*
    const matchedRecurring = state.tasks.filter(t => t.isRecurring && t.status === 'pending' && t.title.toLowerCase().includes(query));
    if (matchedRecurring.length) {
      // ---- FIXED: delegate to handleRecurringDone ----
      handleRecurringDone(query, qualifier, feedId);
      return;
    }
*/

// ─── sleep push (scheduler) ───────────────────────────────────────────────
function appendAutoSleepSlots(slots, taskDatesSet) {
  const bounds = computeSleepBounds(state.profile.sleepWindow, state.profile.sleepHours);
  const defaultSleepDur = Math.max(60, Math.round(parseFloat(bounds.hours || '7') * 60));
  const defaultPreferredStart = SLEEP_PERIOD_START[bounds.period] ?? (3 * 60 + 30);
  const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const overrides = state.profile.sleepOverridesByDay || {};
  const todayISO = localDateISO(0);
  const nowMin = nowMinutesOfDay();

  const sortedDates = Array.from(taskDatesSet).sort();
  for (const dateStr of sortedDates) {
    if (isRecurringDoneOnDate('sleep', dateStr)) continue;
    const daySlots = slots.filter(s => s.date === dateStr && !s.isSleep);
    if (!daySlots.length) continue;

    const dowKey = dayKeys[new Date(`${dateStr}T00:00:00`).getDay()];
    const dayOverride = overrides[dowKey];
    const sleepDur = dayOverride?.minutes ? Math.max(60, dayOverride.minutes) : defaultSleepDur;
    const preferredStart = typeof dayOverride?.start === 'number'
      ? dayOverride.start % (24 * 60)
      : defaultPreferredStart;
    const preferredEnd = preferredStart + sleepDur;

    const overlapsDay = (startMin, endMin) =>
      daySlots.some(s => {
        const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
        const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
        return startMin < sEnd && endMin > sStart;
      });

    const canFitAt = (cand, dur = sleepDur) => {
      const candEnd = cand + dur;
      if (candEnd <= 24 * 60) {
        return !overlapsDay(cand, candEnd);
      }
      const part2End = candEnd - 24 * 60;
      const nextDate = addDaysISO(dateStr, 1);
      const nextDaySlots = slots.filter(s => s.date === nextDate && !s.isSleep);
      const okNext = !nextDaySlots.some(s => {
        const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
        return 0 < sStart && part2End > sStart;
      });
      return !overlapsDay(cand, 24 * 60) && okNext;
    };

    const taskInSleepWindow = overlapsDay(preferredStart, preferredEnd);
    const pastSleepStartToday =
      dateStr === todayISO &&
      nowMin >= preferredStart &&
      nowMin <= preferredEnd + MAX_SLEEP_OVERRIDE_MIN;

    // ---- PUSH SLEEP when a deadline‑missed task occupies the window ----
    const hasUrgentMiss = daySlots.some(s => s.deadlineMissed);

    let chosenStart = preferredStart;
    let chosenDur = sleepDur;

    if (taskInSleepWindow && (pastSleepStartToday || hasUrgentMiss)) {
      // Try to shift sleep to immediately after the last task end
      const lastTaskEnd = Math.max(
        ...daySlots.map(s => (typeof s.endMin === 'number' ? s.endMin : toMin(s.end)))
      ) % (24 * 60);
      if (canFitAt(lastTaskEnd, sleepDur)) {
        chosenStart = lastTaskEnd;
      }
    }

    if (!canFitAt(chosenStart, chosenDur)) {
      const candidates = [];
      for (let offset = 10; offset <= 720; offset += 10) {
        candidates.push((preferredStart + offset) % (24 * 60));
        candidates.push((preferredStart - offset + 24 * 60) % (24 * 60));
      }
      let shifted = false;
      for (const cand of candidates) {
        if (canFitAt(cand, sleepDur)) {
          chosenStart = cand;
          shifted = true;
          break;
        }
      }
      if (!shifted) {
        // Compress sleep up to MAX_SLEEP_OVERRIDE_MIN (4h) — this is the “push” limit
        const minSleepDur = Math.max(180, sleepDur - MAX_SLEEP_OVERRIDE_MIN);
        for (let d = sleepDur - 10; d >= minSleepDur; d -= 10) {
          for (const cand of [preferredStart, ...candidates]) {
            if (canFitAt(cand, d)) {
              chosenStart = cand;
              chosenDur = d;
              shifted = true;
              break;
            }
          }
          if (shifted) break;
        }
      }
      if (!shifted) continue;
    }

    const totalEnd = chosenStart + chosenDur;
    if (totalEnd <= 24 * 60) {
      slots.push({
        taskId: null, title: 'Sleep', date: dateStr,
        startMin: chosenStart, endMin: totalEnd,
        start: toHHMM(chosenStart), end: toHHMM(totalEnd),
        deadline: 'None', deadlineMeta: null, deadlineMissed: false,
        isBreak: true, isSleep: true
      });
    } else {
      slots.push({
        taskId: null, title: 'Sleep', date: dateStr,
        startMin: chosenStart, endMin: 24 * 60,
        start: toHHMM(chosenStart), end: '24:00',
        deadline: 'None', deadlineMeta: null, deadlineMissed: false,
        isBreak: true, isSleep: true
      });
      const nextDate = addDaysISO(dateStr, 1);
      const spillMin = totalEnd - 24 * 60;
      slots.push({
        taskId: null, title: 'Sleep (cont.)', date: nextDate,
        startMin: 0, endMin: spillMin,
        start: '00:00', end: toHHMM(spillMin),
        deadline: 'None', deadlineMeta: null, deadlineMissed: false,
        isBreak: true, isSleep: true
      });
    }
  }
}

// ─── the rest of the file (unchanged except where noted) ──────────────────
// … keep every other function exactly as you already have it …
// The only place you need to replace is the `done-` recurring block inside
// `runTaskCommand`. Swap it for the `handleRecurringDone` call shown above.

// ─── example: how to expose the manual ────────────────────────────────────
// If your manual page has a container with id="manualCommands", do:
//   document.addEventListener('DOMContentLoaded', () => {
//     const el = document.getElementById('manualCommands');
//     if (el) el.textContent = COMMANDS_MANUAL;
//   });
