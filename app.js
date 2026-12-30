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

function seededShuffle(list, seed) {
  const arr = list.slice();
  let s = (seed || 1) % 2147483647;
  if (s <= 0) s += 2147483646;
  for (let i = arr.length - 1; i > 0; i--) {
    s = (s * 16807) % 2147483647;
    const j = s % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/* SCHEDULER & LEDGERS */
function buildSlotsForDates(targetDatesSet, existingSlotsToKeep = [], shuffleFloating = false, reshuffleTaskIds = null) {
  const todayISO = localDateISO(0);
  const nowFloor = next10MinFloor(nowMinutesOfDay());
  const isNightPeak = (state.profile.productiveTime || '').toLowerCase().includes('night');
  const activeSpan = getActiveDaySpan();

  const scoreTask = t => {
    if (t.deferredAfterOthers) return -500;
    let s = t.importance * 20 + t.difficulty * 5 + (t.deadline ? 40 : 0);
    if (t.deadlineMeta?.date === todayISO) s += 150;
    const effDead = effectiveDeadlineMinutes(t);
    if (effDead != null && t.deadlineMeta?.date === todayISO) {
      s += 220 - Math.min(160, Math.max(0, (effDead - activeSpan[0]) / 10));
    }
    return s;
  };

  const freeHoursNum = parseFloat(state.profile.freeHours) || 0;
  const freeBufferMin = Math.round(freeHoursNum * 60);
  const baseCursor = isNightPeak ? Math.max(activeSpan[0], 18 * 60) : activeSpan[0];

  const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const pending = state.tasks.filter(t => t.status === 'pending' && !state.clearedTaskIds.includes(t.id));

  const hasDeadlineDateOrMins = t => Boolean(t.deadlineMeta?.date) || effectiveDeadlineMinutes(t) != null;

  const anchoredRecurring = pending.filter(t => t.isRecurring && typeof t.preferredStart === 'number');
  const floatingRecurring = pending.filter(t => t.isRecurring && typeof t.preferredStart !== 'number');
  const deadlineTasks = pending.filter(t => !t.isRecurring && hasDeadlineDateOrMins(t));
  const pinnedTasks = pending.filter(t => !t.isRecurring && !hasDeadlineDateOrMins(t) && Array.isArray(t.targetDates) && t.targetDates.length > 0);
  let floatingTasks = pending.filter(t => !t.isRecurring && !hasDeadlineDateOrMins(t) && (!t.targetDates || t.targetDates.length === 0));

  if (shuffleFloating) {
    floatingTasks = seededShuffle(floatingTasks, state.shuffleSeed || 1);
  } else {
    floatingTasks = floatingTasks.slice().sort((a, b) => scoreTask(b) - scoreTask(a));
  }

  const slots = [];
  const placedTaskDates = new Set();
  const cursorsByDate = new Map();

  const overlapsExisting = (dateStr, startMin, endMin) =>
    slots.some(s => {
      if (s.date !== dateStr) return false;
      const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
      const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
      return startMin < sEnd && endMin > sStart;
    });

  const evictConflictsForAnchor = (dateStr, startMin, endMin) => {
    for (let i = slots.length - 1; i >= 0; i--) {
      const s = slots[i];
      if (s.date !== dateStr || s.isSleep || s.isRecurringAnchor) continue;
      const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
      const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
      if (startMin < sEnd && endMin > sStart) {
        slots.splice(i, 1);
      }
    }
  };

  const pushSlot = (task, dateStr, startMin, endMin, deadlineMissed = false, isRecurringAnchor = false, segIndex = null, labelSuffix = '') => {
    const key = segIndex != null ? `${task.id}::${dateStr}::seg${segIndex}` : `${task.id}::${dateStr}`;
    if (placedTaskDates.has(key)) return;
    placedTaskDates.add(key);
    const title = labelSuffix
      ? `${task.title} ${labelSuffix}`
      : (segIndex != null ? `${task.title} (${segIndex + 1})` : task.title);
    slots.push({
      taskId: task.id,
      title,
      date: dateStr,
      startMin,
      endMin,
      start: toHHMM(startMin),
      end: toHHMM(endMin),
      deadline: task.deadline || 'None',
      deadlineMeta: task.deadlineMeta || null,
      deadlineMissed,
      isBreak: false,
      isRecurringAnchor,
      segmentIndex: segIndex ?? undefined
    });
  };

  const horizonDates = targetDatesSet
    ? Array.from(targetDatesSet)
    : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(d => localDateISO(d));

  // 1. Anchored recurring first
  for (const t of anchoredRecurring) {
    const prefDur = typeof t.preferredEnd === 'number'
      ? Math.max(10, t.preferredEnd - t.preferredStart)
      : t.estimatedMinutes;

    for (const d of horizonDates) {
      const dowKey = dayKeys[new Date(`${d}T00:00:00`).getDay()];
      const dayAllowed = !t.targetDays?.length || t.targetDays.includes(dowKey);
      if (!dayAllowed) continue;
      if (isRecurringDoneOnDate(t.title, d)) continue;
      if (isUnavailableSlot(d, t.preferredStart, t.preferredStart + prefDur)) continue;

      evictConflictsForAnchor(d, t.preferredStart, t.preferredStart + prefDur);
      pushSlot(t, d, t.preferredStart, t.preferredStart + prefDur, false, true);
    }
  }

  // 1b. Explicit user-pinned slots (rn-, <time>-, <date>-, <date, time>-)
  for (const t of pending) {
    const dur = Math.max(10, t.estimatedMinutes || 30);
    for (const d of horizonDates) {
      const pin = state.pinnedStartByTaskDate?.[`${t.id}::${d}`];
      if (!pin || typeof pin.startMin !== 'number') continue;
      const startMin = pin.startMin;
      const endMin = Math.min(24 * 60, startMin + dur);
      evictConflictsForAnchor(d, startMin, endMin);
      pushSlot(t, d, startMin, endMin, false, Boolean(t.isRecurring));
    }
  }

  const findEarliestSlotInRange = (dateStr, searchStart, dur, ceiling, allowUnavailable = false) => {
    const floor = dateStr === todayISO ? Math.max(searchStart, nowFloor) : searchStart;
    let probe = floor;
    while (probe + dur <= ceiling) {
      const probeEnd = probe + dur;
      const unavailOK = allowUnavailable || !isUnavailableSlot(dateStr, probe, probeEnd);
      if (unavailOK && !overlapsExisting(dateStr, probe, probeEnd)) {
        return { start: probe, end: probeEnd };
      }
      probe += 10;
    }
    return null;
  };

  const findLatestSlotBefore = (dateStr, searchStart, dur, ceiling) => {
    const floor = dateStr === todayISO ? Math.max(searchStart, nowFloor) : searchStart;
    let probe = ceiling - dur;
    while (probe >= floor) {
      const probeEnd = probe + dur;
      if (!isUnavailableSlot(dateStr, probe, probeEnd) && !overlapsExisting(dateStr, probe, probeEnd)) {
        return { start: probe, end: probeEnd };
      }
      probe -= 10;
    }
    return null;
  };

  const findAnchorSlotOnDate = (dateStr, targetTitle, relation = 'after') => {
    const q = (targetTitle || '').trim().toLowerCase();
    if (!q) return null;
    if (q === 'sleep' && relation === 'before') {
      const up = getUpcomingSleepAnchor(dateStr);
      return { date: up.date, start: up.start, end: up.end };
    }
    const matches = slots.filter(s => s.date === dateStr && (s.title || '').toLowerCase().includes(q));
    if (matches.length) {
      const minStart = Math.min(...matches.map(s => (typeof s.startMin === 'number' ? s.startMin : toMin(s.start))));
      const maxEnd = Math.max(...matches.map(s => (typeof s.endMin === 'number' ? s.endMin : toMin(s.end))));
      return { date: dateStr, start: minStart, end: maxEnd };
    }
    if (q === 'sleep' && !isRecurringDoneOnDate('sleep', dateStr)) {
      const win = getSleepWindowForDate(dateStr);
      return { date: dateStr, start: win.start, end: win.end };
    }
    return null;
  };

  const placeInExplicitRanges = (task, dateStr, ranges) => {
    let remaining = task.estimatedMinutes;
    const placedSegments = [];
    for (const r of ranges) {
      if (remaining <= 0) break;
      const segDur = Math.min(remaining, r.minutes);
      if (segDur <= 0) continue;
      if (!isUnavailableSlot(dateStr, r.start, r.start + segDur) && !overlapsExisting(dateStr, r.start, r.start + segDur)) {
        placedSegments.push({ start: r.start, end: r.start + segDur });
        remaining -= segDur;
      }
    }
    if (remaining > 0) return false;
    placedSegments.forEach((seg, idx) => {
      const segTitle = placedSegments.length > 1 ? `${task.title} (${idx + 1}/${placedSegments.length})` : task.title;
      slots.push({
        taskId: task.id,
        title: segTitle,
        date: dateStr,
        startMin: seg.start,
        endMin: seg.end,
        start: toHHMM(seg.start),
        end: toHHMM(seg.end),
        deadline: task.deadline || 'None',
        deadlineMeta: task.deadlineMeta || null,
        deadlineMissed: false,
        isBreak: false,
        isRecurringAnchor: Boolean(task.isRecurring),
        segmentIndex: idx
      });
    });
    placedTaskDates.add(`${task.id}::${dateStr}`);
    return true;
  };

  const scheduleDeadlineTaskStrictly = (task) => {
    const deadlineDate = task.deadlineMeta?.date || todayISO;
    const candidateDates = task.deadlineMeta?.cadence
      ? (task.deadlineMeta.dates || [deadlineDate])
      : enumerateDatesInclusive(todayISO, deadlineDate, 120);

    const filteredDates = targetDatesSet
      ? candidateDates.filter(d => targetDatesSet.has(d))
      : candidateDates;

    if (!filteredDates.length) return;

    const effMins = effectiveDeadlineMinutes(task);
    const dur = task.estimatedMinutes;

    if (task.relativeAnchor && !task.deferredAfterOthers) {
      for (const d of filteredDates) {
        const anchorSlot = findAnchorSlotOnDate(d, task.relativeAnchor.targetTitle, task.relativeAnchor.relation);
        if (!anchorSlot) continue;
        const targetDate = anchorSlot.date || d;
        const ceiling = (targetDate === deadlineDate && effMins != null)
          ? Math.min(anchorSlot.start, effMins)
          : anchorSlot.start;
        if (task.relativeAnchor.relation === 'before') {
          const found = findLatestSlotBefore(targetDate, 0, dur, ceiling);
          if (found) {
            pushSlot(task, targetDate, found.start, found.end, false, false);
            return;
          }
        } else if (task.relativeAnchor.relation === 'after') {
          const limit = (targetDate === deadlineDate && effMins != null) ? effMins : 24 * 60;
          const found = findEarliestSlotInRange(targetDate, anchorSlot.end, dur, limit, false);
          if (found) {
            pushSlot(task, targetDate, found.start, found.end, false, false);
            return;
          }
        }
      }
    }

    const dayCeiling = d => (d === deadlineDate && effMins != null) ? effMins : 24 * 60;

    // If explicitly targeted by regenerate- taskName, jump start cursor using shuffleSeed
    const jumpOffset = (reshuffleTaskIds && reshuffleTaskIds.has(task.id))
      ? ((state.shuffleSeed || 1) * 70) % 480
      : 0;

    for (const d of filteredDates) {
      const ceil = Math.min(activeSpan[1] - freeBufferMin, dayCeiling(d));
      const startFrom = activeSpan[0] + jumpOffset;
      const found = findEarliestSlotInRange(d, startFrom, dur, ceil, false)
        || findEarliestSlotInRange(d, activeSpan[0], dur, ceil, false);
      if (found) {
        pushSlot(task, d, found.start, found.end, false, false);
        return;
      }
    }

    for (const d of filteredDates) {
      const ceil = Math.min(activeSpan[1], dayCeiling(d));
      const found = findEarliestSlotInRange(d, 0, dur, ceil, false);
      if (found) {
        pushSlot(task, d, found.start, found.end, false, false);
        return;
      }
    }

    for (const d of filteredDates) {
      const sleepWin = getSleepWindowForDate(d);
      const sleepCap = Math.min(24 * 60, sleepWin.start + MAX_SLEEP_OVERRIDE_MIN, dayCeiling(d));
      const found = findEarliestSlotInRange(d, sleepWin.start, dur, sleepCap, false);
      if (found) {
        pushSlot(task, d, found.start, found.end, false, false);
        return;
      }
    }

    if (task.splittability !== 'no' && dur >= 20) {
      let remaining = dur;
      const chunks = [];
      for (const d of filteredDates) {
        if (remaining <= 0) break;
        const ceil = Math.min(24 * 60, dayCeiling(d));
        const floor = d === todayISO ? nowFloor : 0;
        for (let probe = floor; probe + 15 <= ceil && remaining > 0; probe += 10) {
          if (isUnavailableSlot(d, probe, probe + 10) || overlapsExisting(d, probe, probe + 10)) continue;
          let endProbe = probe + 10;
          const maxAdd = Math.min(remaining, ceil - probe);
          while (endProbe - probe < maxAdd && !isUnavailableSlot(d, endProbe, endProbe + 10) && !overlapsExisting(d, endProbe, endProbe + 10)) {
            endProbe += 10;
          }
          const chunkDur = Math.min(remaining, endProbe - probe);
          if (chunkDur >= 15) {
            chunks.push({ date: d, start: probe, end: probe + chunkDur });
            remaining -= chunkDur;
            probe = probe + chunkDur;
          }
        }
      }
      if (chunks.length && remaining <= dur * 0.5) {
        chunks.forEach((c, idx) => {
          pushSlot(task, c.date, c.start, c.end, remaining > 0, false, idx, `(${idx + 1}/${chunks.length})`);
        });
        return;
      }
    }

    slots.push({
      taskId: task.id,
      title: `${task.title} [NO FIT BEFORE ${task.deadline}]`,
      date: deadlineDate,
      startMin: 23 * 60,
      endMin: 23 * 60 + 10,
      start: '23:00',
      end: '23:10',
      deadline: task.deadline || 'None',
      deadlineMeta: task.deadlineMeta || null,
      deadlineMissed: true,
      isBreak: false,
      isRecurringAnchor: false
    });
  };

  const placeOnDate = (task, dateStr, forceAnchor = false, deferIfAnchorMissing = false) => {
    const repeatsPerDay = Math.max(1, Number(task.cadenceSlotsPerDay) || 1);
    if (repeatsPerDay > 1 && !forceAnchor) {
      let placedAny = false;
      for (let i = 0; i < repeatsPerDay; i++) {
        const key = `${task.id}::${dateStr}::seg${i}`;
        if (placedTaskDates.has(key)) { placedAny = true; continue; }
        const todayFloor = dateStr === todayISO ? nowFloor : 0;
        let cursor = Math.max(cursorsByDate.get(dateStr) ?? baseCursor, todayFloor);
        while (
          cursor + task.estimatedMinutes <= activeSpan[1] - freeBufferMin &&
          (isUnavailableSlot(dateStr, cursor, cursor + task.estimatedMinutes) ||
            overlapsExisting(dateStr, cursor, cursor + task.estimatedMinutes))
        ) {
          cursor += 10;
        }
        if (cursor + task.estimatedMinutes <= activeSpan[1] - freeBufferMin) {
          pushSlot(task, dateStr, cursor, cursor + task.estimatedMinutes, false, Boolean(task.isRecurring), i);
          cursorsByDate.set(dateStr, cursor + task.estimatedMinutes + 10);
          placedAny = true;
        }
      }
      return placedAny;
    }

    if (placedTaskDates.has(`${task.id}::${dateStr}`)) return true;
    if (task.isRecurring && isRecurringDoneOnDate(task.title, dateStr)) return true;

    const todayFloor = dateStr === todayISO ? nowFloor : 0;

    if (task.splittability === 'yes' && Array.isArray(task.preferredRanges) && task.preferredRanges.length > 1) {
      return placeInExplicitRanges(task, dateStr, task.preferredRanges);
    }

    if ((forceAnchor || !task.deferredAfterOthers) && typeof task.preferredStart === 'number') {
      const prefDur = typeof task.preferredEnd === 'number'
        ? Math.max(10, task.preferredEnd - task.preferredStart)
        : task.estimatedMinutes;
      const prefEnd = task.preferredStart + prefDur;
      if (
        !isUnavailableSlot(dateStr, task.preferredStart, prefEnd) &&
        !overlapsExisting(dateStr, task.preferredStart, prefEnd)
      ) {
        pushSlot(task, dateStr, task.preferredStart, prefEnd, false, Boolean(task.isRecurring));
        return true;
      }
      if (forceAnchor) return false;
    }

    if (task.relativeAnchor && !task.deferredAfterOthers) {
      const anchorSlot = findAnchorSlotOnDate(dateStr, task.relativeAnchor.targetTitle, task.relativeAnchor.relation);
      if (!anchorSlot && deferIfAnchorMissing) return false;

      if (anchorSlot) {
        const dur = task.estimatedMinutes;
        const targetDate = anchorSlot.date || dateStr;
        if (task.relativeAnchor.relation === 'after') {
          let cursor = Math.max(anchorSlot.end, targetDate === todayISO ? nowFloor : 0);
          const limit = Math.max(activeSpan[1] - freeBufferMin, cursor + dur);
          while (
            cursor + dur <= limit &&
            (isUnavailableSlot(targetDate, cursor, cursor + dur) || overlapsExisting(targetDate, cursor, cursor + dur))
          ) {
            cursor += 10;
          }
          if (cursor + dur <= limit) {
            pushSlot(task, targetDate, cursor, cursor + dur, false, Boolean(task.isRecurring));
            cursorsByDate.set(targetDate, Math.max(cursorsByDate.get(targetDate) ?? 0, cursor + dur + 10));
            return true;
          }
        } else if (task.relativeAnchor.relation === 'before') {
          const found = findLatestSlotBefore(targetDate, 0, dur, anchorSlot.start);
          if (found) {
            pushSlot(task, targetDate, found.start, found.end, false, Boolean(task.isRecurring));
            return true;
          }
        }
      }
    }

    const jumpOffset = (reshuffleTaskIds && reshuffleTaskIds.has(task.id))
      ? ((state.shuffleSeed || 1) * 80) % 480
      : 0;
    let cursor = Math.max((cursorsByDate.get(dateStr) ?? baseCursor) + jumpOffset, todayFloor);
    while (
      cursor + task.estimatedMinutes <= activeSpan[1] - freeBufferMin &&
      (isUnavailableSlot(dateStr, cursor, cursor + task.estimatedMinutes) ||
        overlapsExisting(dateStr, cursor, cursor + task.estimatedMinutes))
    ) {
      cursor += 10;
    }
    if (cursor + task.estimatedMinutes > activeSpan[1] - freeBufferMin) {
      cursor = Math.max(cursorsByDate.get(dateStr) ?? baseCursor, todayFloor);
      while (
        cursor + task.estimatedMinutes <= activeSpan[1] - freeBufferMin &&
        (isUnavailableSlot(dateStr, cursor, cursor + task.estimatedMinutes) ||
          overlapsExisting(dateStr, cursor, cursor + task.estimatedMinutes))
      ) {
        cursor += 10;
      }
      if (cursor + task.estimatedMinutes > activeSpan[1] - freeBufferMin) return false;
    }

    pushSlot(task, dateStr, cursor, cursor + task.estimatedMinutes, false, Boolean(task.isRecurring));
    cursorsByDate.set(dateStr, cursor + task.estimatedMinutes + 10);
    return true;
  };

  const deferredRelatives = [];

  // 2. Deadline tasks FIRST (strictly inside [todayISO .. deadlineDate])
  for (const t of deadlineTasks.slice().sort((a, b) => (a.deadlineMeta?.date || '9999-99-99').localeCompare(b.deadlineMeta?.date || '9999-99-99'))) {
    scheduleDeadlineTaskStrictly(t);
  }

  // 3. Keep existing non-deadline slots only if they don't block deadline tasks or reshuffled tasks
  if (Array.isArray(existingSlotsToKeep) && existingSlotsToKeep.length) {
    const activePendingIds = new Set(pending.map(t => t.id));
    for (const s of existingSlotsToKeep) {
      if (s.isSleep || !s.taskId || !activePendingIds.has(s.taskId)) continue;
      if (reshuffleTaskIds && reshuffleTaskIds.has(s.taskId)) continue;
      const taskObj = pending.find(t => t.id === s.taskId);
      if (taskObj?.isRecurring || taskObj?.relativeAnchor || (taskObj && hasDeadlineDateOrMins(taskObj))) continue;
      if (targetDatesSet && !targetDatesSet.has(s.date)) continue;
      const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
      const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
      if (isUnavailableSlot(s.date, sStart, sEnd) || overlapsExisting(s.date, sStart, sEnd)) continue;
      slots.push({ ...s, startMin: sStart, endMin: sEnd, isLocked: true });
      placedTaskDates.add(`${s.taskId}::${s.date}`);
    }
  }

  // 4. Floating recurring
  for (const t of floatingRecurring) {
    for (const d of horizonDates) {
      const dowKey = dayKeys[new Date(`${d}T00:00:00`).getDay()];
      const dayAllowed = !t.targetDays?.length || t.targetDays.includes(dowKey);
      if (!dayAllowed) continue;
      const ok = placeOnDate(t, d, false, Boolean(t.relativeAnchor));
      if (!ok && t.relativeAnchor) deferredRelatives.push({ task: t, date: d });
    }
  }

  // 5. Other pinned tasks
  for (const t of pinnedTasks) {
    for (const d of t.targetDates) {
      if (targetDatesSet && !targetDatesSet.has(d)) continue;
      const ok = placeOnDate(t, d, false, Boolean(t.relativeAnchor));
      if (!ok && t.relativeAnchor) deferredRelatives.push({ task: t, date: d });
    }
  }

  // 6. Floating day-to-day tasks
  let offset = 0;
  for (const t of floatingTasks) {
    let placed = false;
    for (let attempt = 0; attempt < 30 && !placed; attempt++) {
      const dateStr = localDateISO(offset);
      const ok = placeOnDate(t, dateStr, false, Boolean(t.relativeAnchor));
      if (ok) {
        placed = true;
      } else if (t.relativeAnchor && attempt === 0) {
        deferredRelatives.push({ task: t, date: dateStr });
        placed = true;
      } else {
        offset += 1;
      }
    }
  }

  for (let pass = 0; pass < 3 && deferredRelatives.length; pass++) {
    const remaining = [];
    for (const item of deferredRelatives) {
      const ok = placeOnDate(item.task, item.date, false, pass < 2);
      if (!ok) remaining.push(item);
    }
    deferredRelatives.length = 0;
    deferredRelatives.push(...remaining);
  }

  const taskDates = new Set(slots.filter(s => !s.isSleep).map(s => s.date));
  appendAutoSleepSlots(slots, taskDates);

  slots.sort((a, b) => (a.date === b.date ? (a.startMin ?? toMin(a.start)) - (b.startMin ?? toMin(b.start)) : a.date.localeCompare(b.date)));
  return targetDatesSet ? slots.filter(s => targetDatesSet.has(s.date)) : slots;
}

function generateSchedule(opts = {}) {
  const targetDatesSet = opts.targetDatesSet || null;
  const preserveExisting = Boolean(opts.preserveExisting);
  const shuffleFloating = Boolean(opts.shuffleFloating);
  const reshuffleTaskIds = opts.reshuffleTaskIds || null;

  if (!targetDatesSet) {
    state.schedule = buildSlotsForDates(null, preserveExisting ? state.schedule : [], shuffleFloating, reshuffleTaskIds);
  } else {
    const kept = state.schedule.filter(s => !targetDatesSet.has(s.date));
    const rebuilt = buildSlotsForDates(targetDatesSet, preserveExisting ? state.schedule : [], shuffleFloating, reshuffleTaskIds);
    state.schedule = [...kept, ...rebuilt].sort((a, b) =>
      a.date === b.date ? (a.startMin ?? toMin(a.start)) - (b.startMin ?? toMin(b.start)) : a.date.localeCompare(b.date)
    );
  }
  saveState(true);
  renderScheduleLedger();
  pushAllToCloud();
}

function renderScheduleLedger() {
  const todayStr = localDateISO(0);
  const tomorrowStr = localDateISO(1);
  const allSlots = state.schedule;

  const tomorrowSlots = allSlots.filter(s => s.date === tomorrowStr);
  const todaySlots = allSlots.filter(s => s.date === todayStr);

  const left = document.getElementById('todayTableLeft');
  const right = document.getElementById('todayTableRight');
  const overall = document.getElementById('overallTable');

  const fill2Col = (container, rows, count) => {
    let html = '<div class="cell th">TIME</div><div class="cell th">TASK</div>';
    for (let i = 0; i < count; i++) {
      const r = rows[i];
      const warn = r?.deadlineMissed ? ' warn' : '';
      html += `<div class="cell${warn}">${r ? `${r.start}–${r.end}` : ''}</div><div class="cell${warn}">${r ? r.title : ''}</div>`;
    }
    container.innerHTML = html;
  };

  fill2Col(left, tomorrowSlots.slice(0, 4), 4);
  fill2Col(right, todaySlots.slice(0, 6), 6);

  const byDate = new Map();
  for (const s of allSlots) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date).push(s);
  }
  const dates = Array.from(byDate.keys()).sort();
  if (!dates.length) {
    overall.style.gridTemplateColumns = '1fr';
    overall.innerHTML = '<div class="cell th">NO SCHEDULED TASKS</div>';
    return;
  }

  const maxRows = Math.max(...dates.map(d => byDate.get(d).length));
  overall.style.gridTemplateColumns = `repeat(${dates.length}, minmax(150px, 1fr))`;

  let oHtml = dates.map(d => `<div class="cell th">${d.slice(5)}</div>`).join('');
  for (let r = 0; r < maxRows; r++) {
    for (const d of dates) {
      const slot = byDate.get(d)[r];
      const warn = slot?.deadlineMissed ? ' warn' : '';
      oHtml += `<div class="cell${warn}">${slot ? `${slot.start}–${slot.end} ${slot.title}` : ''}</div>`;
    }
  }
  overall.innerHTML = oHtml;
}

function exportICS() {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Yours Schedlo//EN'];
  state.schedule.filter(s => !s.isBreak).forEach((s, i) => {
    const d = s.date.replace(/-/g, '');
    const endTime = s.end === '24:00' ? '2359' : s.end.replace(':', '');
    lines.push('BEGIN:VEVENT', `UID:schedlo-${i}@local`, `DTSTART:${d}T${s.start.replace(':', '')}00`, `DTEND:${d}T${endTime}00`, `SUMMARY:${s.title}`, 'END:VEVENT');
  });
  lines.push('END:VCALENDAR');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar' }));
  a.download = 'yours-schedlo.ics';
  a.click();
}

function hasValidGCalToken() {
  return Boolean(googleCalendarToken && Date.now() < googleCalendarTokenExpiry - 30000);
}

function clearGCalToken() {
  googleCalendarToken = null;
  googleCalendarTokenExpiry = 0;
}

function requestGoogleCalendarTokenSync(oauth2, { forceConsent = false, onToken, onError }) {
  const tokenClient = oauth2.initTokenClient({
    client_id: GOOGLE_CALENDAR_CLIENT_ID,
    scope: 'https://www.googleapis.com/auth/calendar.events',
    callback: resp => {
      if (resp?.access_token) {
        googleCalendarToken = resp.access_token;
        const expiresInSec = Number(resp.expires_in) || 3600;
        googleCalendarTokenExpiry = Date.now() + expiresInSec * 1000;
        onToken(resp.access_token);
      } else {
        clearGCalToken();
        onError(new Error(resp?.error_description || resp?.error || 'Google Calendar authorization failed.'));
      }
    },
    error_callback: err => {
      clearGCalToken();
      onError(new Error(err?.message || 'Popup blocked by browser. Allow popups for this site and retry.'));
    }
  });
  tokenClient.requestAccessToken({ prompt: forceConsent ? 'consent' : '' });
}

function slotSyncKey(slot) {
  if (slot.isSleep) {
    const kind = /^sleep\s*\(cont\.\)/i.test(slot.title || '') ? 'sleep-cont' : 'sleep';
    return `${kind}::${slot.date}`;
  }
  const baseTitle = (slot.title || '').replace(/\s*\(\d+\/\d+\)\s*$/, '').trim().toLowerCase();
  const seg = typeof slot.segmentIndex === 'number' ? `::seg${slot.segmentIndex}` : '';
  const idPart = slot.taskId || baseTitle;
  return `task::${idPart}::${slot.date}${seg}`;
}

function slotPayloadForGCal(slot, timeZone, syncKey = '', incompleteNoSplit = false) {
  const startISO = `${slot.date}T${slot.start}:00`;
  const endISO = slot.end === '24:00' ? `${slot.date}T23:59:00` : `${slot.date}T${slot.end}:00`;
  const summary = incompleteNoSplit
    ? `${slot.title} (Incomplete - no split)`
    : slot.title;
  const description = incompleteNoSplit
    ? `Status: Incomplete (continuing)${slot.deadline && slot.deadline !== 'None' ? ` | Deadline: ${slot.deadline}` : ''}`
    : (slot.deadline && slot.deadline !== 'None' ? `Deadline: ${slot.deadline}` : 'Synced by Yours Schedlo');
  return {
    summary,
    description,
    start: { dateTime: startISO, timeZone },
    end: { dateTime: endISO, timeZone },
    colorId: incompleteNoSplit ? '6' : undefined,
    extendedProperties: syncKey ? { private: { schedloKey: syncKey } } : undefined
  };
}

async function fetchRemoteEventsInRange(token, minDate, maxDate) {
  const timeMin = encodeURIComponent(`${minDate}T00:00:00Z`);
  const timeMax = encodeURIComponent(`${addDaysISO(maxDate, 1)}T23:59:59Z`);
  const items = [];
  let pageToken = '';

  for (let i = 0; i < 10; i++) {
    const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&timeMin=${timeMin}&timeMax=${timeMax}&maxResults=250${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return { ok: false, status: res.status, items: [] };
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.items)) items.push(...data.items);
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return { ok: true, status: 200, items };
}

async function syncScheduleWithToken(token) {
  if (gcalSyncInFlight) {
    showBanner('Google Calendar sync is already in progress.');
    return;
  }
  gcalSyncInFlight = true;

  try {
    const rawSlots = state.schedule;
    const syncMap = state.gcalSyncMap || (state.gcalSyncMap = {});
    const doneArchive = state.completedGCalSlots || (state.completedGCalSlots = []);
    const activeKeys = new Set();

    const dedupedSlots = [];
    const seenKeys = new Set();
    const seenSlotSignature = new Set();
    for (const s of rawSlots) {
      const key = slotSyncKey(s);
      const sig = `${(s.title || '').trim().toLowerCase()}::${s.date}::${s.start}::${s.end}`;
      if (seenKeys.has(key) || seenSlotSignature.has(sig)) continue;
      seenKeys.add(key);
      seenSlotSignature.add(sig);
      dedupedSlots.push(s);
    }

    if (!dedupedSlots.length && !doneArchive.length && !Object.keys(syncMap).length) {
      showBanner('No scheduled slots to sync with Google Calendar.');
      return;
    }

    const allDates = [
      ...dedupedSlots.map(s => s.date),
      ...doneArchive.map(s => s.date),
      ...Object.keys(syncMap).map(k => k.split('::').pop()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
    ].sort();

    const remoteByKey = new Map();
    const remoteByTitleDate = new Map();
    const remoteIdsToDelete = new Set();
    let saw401 = false;

    if (allDates.length) {
      const remote = await fetchRemoteEventsInRange(token, allDates[0], allDates[allDates.length - 1]);
      if (remote.status === 401) {
        saw401 = true;
        clearGCalToken();
      } else if (remote.ok) {
        for (const ev of remote.items) {
          if (ev.status === 'cancelled' || !ev.id) continue;
          const evKey = ev.extendedProperties?.private?.schedloKey || '';
          const evDate = (ev.start?.dateTime || ev.start?.date || '').slice(0, 10);
          const normTitle = (ev.summary || '').replace(/^✓\s*/, '').replace(/\s*\(Incomplete - no split\)\s*$/i, '').replace(/\s*\(\d+\/\d+\)\s*$/, '').trim().toLowerCase();
          const tdKey = `${normTitle}::${evDate}`;

          if (evKey) {
            if (!remoteByKey.has(evKey)) remoteByKey.set(evKey, []);
            remoteByKey.get(evKey).push(ev);
          }
          if (ev.extendedProperties?.private?.schedloKey || Object.values(syncMap).some(m => m?.eventId === ev.id)) {
            if (!remoteByTitleDate.has(tdKey)) remoteByTitleDate.set(tdKey, []);
            remoteByTitleDate.get(tdKey).push(ev);
          }
        }
      }
    }

    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    let created = 0;
    let updated = 0;
    let deleted = 0;
    let lastError = '';
    const claimedRemoteIds = new Set();

    for (const s of dedupedSlots) {
      if (saw401) break;
      const key = slotSyncKey(s);
      const isNoSplit = Boolean(syncMap[key]?.incompleteNoSplit);
      const tdKey = `${(s.title || '').replace(/\s*\(\d+\/\d+\)\s*$/, '').trim().toLowerCase()}::${s.date}`;
      const body = slotPayloadForGCal(s, timeZone, key, isNoSplit);
      const fingerprint = JSON.stringify(body);

      const candidates = [];
      if (syncMap[key]?.eventId) candidates.push(syncMap[key].eventId);
      for (const ev of (remoteByKey.get(key) || [])) candidates.push(ev.id);
      for (const ev of (remoteByTitleDate.get(tdKey) || [])) candidates.push(ev.id);

      const uniqueCandidates = Array.from(new Set(candidates));
      const primaryId = uniqueCandidates[0] || null;

      for (let i = 1; i < uniqueCandidates.length; i++) {
        remoteIdsToDelete.add(uniqueCandidates[i]);
      }

      activeKeys.add(key);

      if (primaryId) {
        claimedRemoteIds.add(primaryId);
        const existing = syncMap[key];
        if (existing?.eventId === primaryId && existing.fingerprint === fingerprint && !existing.markedDone) {
          continue;
        }

        const patchRes = await fetch(
          `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(primaryId)}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
          }
        );

        if (patchRes.ok) {
          syncMap[key] = { eventId: primaryId, fingerprint, markedDone: false, incompleteNoSplit: isNoSplit };
          updated += 1;
          continue;
        }

        if (patchRes.status === 401) {
          saw401 = true;
          clearGCalToken();
          const errData = await patchRes.json().catch(() => ({}));
          lastError = errData?.error?.message || 'HTTP 401';
          break;
        }
        if (patchRes.status !== 404 && patchRes.status !== 410) {
          const errData = await patchRes.json().catch(() => ({}));
          lastError = errData?.error?.message || `HTTP ${patchRes.status}`;
          continue;
        }
        delete syncMap[key];
      }

      const postRes = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (postRes.ok) {
        const createdEvt = await postRes.json().catch(() => ({}));
        if (createdEvt?.id) {
          syncMap[key] = { eventId: createdEvt.id, fingerprint, markedDone: false, incompleteNoSplit: isNoSplit };
          claimedRemoteIds.add(createdEvt.id);
        }
        created += 1;
      } else {
        const errData = await postRes.json().catch(() => ({}));
        lastError = errData?.error?.message || `HTTP ${postRes.status}`;
        if (postRes.status === 401) {
          saw401 = true;
          clearGCalToken();
          break;
        }
      }
    }

    for (const dSlot of doneArchive) {
      if (saw401) break;
      const key = slotSyncKey(dSlot);
      const existing = syncMap[key];
      if (!existing?.eventId) continue;
      activeKeys.add(key);
      claimedRemoteIds.add(existing.eventId);
      if (existing.markedDone) continue;

      const doneBody = {
        ...slotPayloadForGCal(dSlot, timeZone, key, false),
        summary: /^✓\s/.test(dSlot.title) ? dSlot.title : `✓ ${dSlot.title}`,
        description: `Status: Done${dSlot.deadline && dSlot.deadline !== 'None' ? ` | Deadline: ${dSlot.deadline}` : ''}`,
        colorId: '2'
      };

      const patchRes = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(existing.eventId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(doneBody)
        }
      );

      if (patchRes.ok) {
        syncMap[key] = { ...existing, fingerprint: JSON.stringify(doneBody), markedDone: true, incompleteNoSplit: false };
        updated += 1;
      } else if (patchRes.status === 404 || patchRes.status === 410) {
        delete syncMap[key];
        activeKeys.delete(key);
      } else if (patchRes.status === 401) {
        saw401 = true;
        clearGCalToken();
        const errData = await patchRes.json().catch(() => ({}));
        lastError = errData?.error?.message || 'HTTP 401';
        break;
      }
    }

    for (const dupId of remoteIdsToDelete) {
      if (saw401 || claimedRemoteIds.has(dupId)) continue;
      const delRes = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(dupId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        }
      );
      if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
        deleted += 1;
      } else if (delRes.status === 401) {
        saw401 = true;
        clearGCalToken();
        break;
      }
    }

    for (const [key, entry] of Object.entries(syncMap)) {
      if (saw401) break;
      if (activeKeys.has(key) || !entry?.eventId) continue;
      if (claimedRemoteIds.has(entry.eventId)) {
        delete syncMap[key];
        continue;
      }
      const delRes = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(entry.eventId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        }
      );
      if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
        delete syncMap[key];
        deleted += 1;
      } else if (delRes.status === 401) {
        saw401 = true;
        clearGCalToken();
        break;
      }
    }

    saveState(false);

    const summary = `${created} added, ${updated} updated, ${deleted} removed`;
    if (saw401) {
      showBanner(`Google Calendar token rejected (401). Allow popups for this site and click "Add to Google Calendar" again.`);
      return;
    }
    showBanner(
      lastError
        ? `Google Calendar sync partial (${summary}) — ${lastError}.`
        : `Google Calendar synced (${summary}).`
    );
  } finally {
    gcalSyncInFlight = false;
  }
}

function connectGoogleCalendar() {
  const slots = state.schedule;
  const syncMap = state.gcalSyncMap || (state.gcalSyncMap = {});
  const doneArchive = state.completedGCalSlots || (state.completedGCalSlots = []);

  if (!slots.length && !doneArchive.length && !Object.keys(syncMap).length) {
    showBanner('No scheduled slots to sync with Google Calendar.');
    return;
  }

  if (hasValidGCalToken()) {
    syncScheduleWithToken(googleCalendarToken);
    return;
  }

  if (!GOOGLE_CALENDAR_CLIENT_ID) {
    exportICS();
    showBanner('GOOGLE_CALENDAR_CLIENT_ID is empty. Downloaded .ics fallback instead.');
    return;
  }

  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    showBanner('Google sign-in script is still loading. Try again in a moment.');
    return;
  }

  requestGoogleCalendarTokenSync(oauth2, {
    forceConsent: false,
    onToken: token => syncScheduleWithToken(token),
    onError: err => {
      showBanner(`${err.message} Check Google Cloud Authorized JavaScript origins and popup blockers.`);
    }
  });
}

/* SUPABASE SYNC */
async function ensureProfileRow(user) {
  if (!supabaseClient || !user) return;
  const fallbackName =
    state.profile.name ||
    user.user_metadata?.full_name ||
    user.user_metadata?.name ||
    '';
  const { error } = await supabaseClient.from('profiles').upsert({
    id: user.id,
    email: user.email || '',
    full_name: fallbackName
  }, { onConflict: 'id' });
  if (error) console.warn('profiles upsert error:', error.message);
}

async function deleteCloudTasksByIds(ids) {
  if (!supabaseClient || !ids?.length) return;
  const { data: { user } } = await supabaseClient.auth.getUser();
  if (!user) return;
  await supabaseClient.from('schedule_slots').delete().eq('user_id', user.id).in('task_id', ids);
  await supabaseClient.from('tasks').delete().eq('user_id', user.id).in('id', ids);
}

async function deleteAllCloudTasksAndSlots() {
  if (!supabaseClient) return;
  const { data: { user } } = await supabaseClient.auth.getUser();
  if (!user) return;
  await supabaseClient.from('schedule_slots').delete().eq('user_id', user.id);
  await supabaseClient.from('tasks').delete().eq('user_id', user.id);
}

async function pullCloudState(forceReplace = false) {
  if (!supabaseClient) return null;
  const { data: { user } } = await supabaseClient.auth.getUser();
  if (!user) return null;
  state.user = { id: user.id, email: user.email };

  const hasRecentLocalMutation = (state.lastLocalMutationAt || 0) > 0 && (Date.now() - state.lastLocalMutationAt) < 1000 * 60 * 60 * 24;
  if (!forceReplace && hasRecentLocalMutation && state.tasks.length === 0 && state.clearedTaskIds.length > 0) {
    await deleteAllCloudTasksAndSlots();
    return null;
  }

  const [profRes, tasksRes, schedRes, learnRes, focusRes] = await Promise.all([
    supabaseClient.from('profiles').select('*').eq('id', user.id).maybeSingle(),
    supabaseClient.from('tasks').select('*').eq('user_id', user.id).order('created_at', { ascending: true }),
    supabaseClient.from('schedule_slots').select('*').eq('user_id', user.id).order('slot_date', { ascending: true }),
    supabaseClient.from('estimate_learning').select('*').eq('user_id', user.id),
    supabaseClient.from('focus_sites').select('*').eq('user_id', user.id)
  ]);

  if (profRes.data) {
    const p = profRes.data;
    state.profile.name = p.full_name ?? state.profile.name;
    state.profile.sleepStart = (p.sleep_start || '03:30').slice(0, 5);
    state.profile.sleepEnd = (p.sleep_end || '10:30').slice(0, 5);

    const startM = toMin(state.profile.sleepStart);
    let endM = toMin(state.profile.sleepEnd);
    if (endM <= startM) endM += 24 * 60;
    state.profile.sleepHours = String(Math.round(((endM - startM) / 60) * 10) / 10);

    if (p.chronotype === 'night_owl') {
      state.profile.productiveTime = 'night';
      state.profile.sleepWindow = 'night';
    } else if (p.chronotype === 'evening_lean') {
      state.profile.productiveTime = 'evening';
      state.profile.sleepWindow = 'evening';
    } else {
      state.profile.productiveTime = 'morning';
      state.profile.sleepWindow = 'morning';
    }

    if (Array.isArray(p.unavailable_blocks)) state.profile.unavailable = p.unavailable_blocks;
    if (Array.isArray(p.extra_free_hours)) {
      state.profile.freeBlocks = p.extra_free_hours;
      const totalMins = p.extra_free_hours.reduce((sum, b) => sum + (Number(b.minutes) || 0), 0);
      if (totalMins > 0) state.profile.freeHours = String(Math.round((totalMins / 60) * 10) / 10);
    }
    if (state.profile.name) state.profile.setupComplete = true;
  }

  const clearedSet = new Set(state.clearedTaskIds || []);

  if (!tasksRes.error) {
    const cloudTasks = (tasksRes.data || [])
      .filter(t => !clearedSet.has(t.id))
      .map(t => {
        const rawDeadline = t.deadline_time || t.deadline || null;
        return {
          id: t.id, title: t.title, isRecurring: Boolean(t.is_recurring),
          targetDates: Array.isArray(t.target_dates) ? t.target_dates : [],
          targetDays: Array.isArray(t.target_days) ? t.target_days : [],
          splittability: parseSplittability(t.splittability),
          deferredAfterOthers: false,
          keyword: t.keyword || 'general',
          importance: t.importance ?? 3, difficulty: t.difficulty ?? 3, estimatedMinutes: t.estimated_minutes ?? 30,
          deadline: rawDeadline,
          deadlineMeta: rawDeadline ? parseDeadlineValue(rawDeadline) : null,
          skipCount: t.skip_count ?? 0, status: t.status || 'pending'
        };
      });

    const localById = new Map((state.tasks || []).map(t => [t.id, t]));
    state.tasks = cloudTasks.map(ct => {
      const lt = localById.get(ct.id);
      if (!lt) return ct;
      return {
        ...ct,
        preferredStart: lt.preferredStart ?? ct.preferredStart ?? null,
        preferredEnd: lt.preferredEnd ?? ct.preferredEnd ?? null,
        preferredRanges: Array.isArray(lt.preferredRanges) ? lt.preferredRanges : [],
        relativeAnchor: lt.relativeAnchor ?? null,
        cadenceSlotsPerDay: lt.cadenceSlotsPerDay ?? ct.deadlineMeta?.slotsPerDay ?? 1
      };
    });
  }

  if (!schedRes.error) {
    state.schedule = (schedRes.data || [])
      .filter(s => !s.task_id || !clearedSet.has(s.task_id))
      .map(s => {
        const rawDeadline = s.deadline_time_snapshot || s.deadline_snapshot || 'None';
        const start = (s.start_time || '09:00').slice(0, 5);
        const end = (s.end_time || '09:30').slice(0, 5);
        const startMin = toMin(start);
        let endMin = toMin(end);
        if (endMin <= startMin) endMin += 24 * 60;
        return {
          taskId: s.task_id, title: s.title, date: s.slot_date,
          start, end, startMin, endMin,
          deadline: rawDeadline,
          deadlineMeta: rawDeadline !== 'None' ? parseDeadlineValue(rawDeadline) : null,
          deadlineMissed: false,
          isBreak: Boolean(s.is_break),
          isSleep: /^sleep/i.test(s.title || '')
        };
      });
  }

  if (!learnRes.error) {
    state.learning = {};
    for (const r of (learnRes.data || [])) {
      state.learning[r.keyword] = { avgRatio: Number(r.avg_ratio) || 1, count: r.sample_count || 0 };
    }
  }

  if (!focusRes.error) {
    state.focusSites = (focusRes.data || []).map(f => ({
      id: f.id, domain: f.domain, mode: f.mode, maxMinutes: f.max_minutes
    }));
  }

  saveState(false);
  renderProfileHub();
  renderScheduleLedger();
  return profRes.data;
}

async function pushAllToCloud() {
  if (!supabaseClient) return;
  const { data: { user } } = await supabaseClient.auth.getUser();
  if (!user) return;

  const sleepInfo = mapSleepWindowToTimes(state.profile.sleepWindow, state.profile.sleepHours);
  const peakInfo = mapChronotypeToPeak(state.profile.productiveTime);

  const freeNum = parseFloat(state.profile.freeHours);
  const extraFreePayload =
    Array.isArray(state.profile.freeBlocks) && state.profile.freeBlocks.length
      ? state.profile.freeBlocks
      : (!Number.isNaN(freeNum) && freeNum > 0 ? [{ hours: freeNum, minutes: Math.round(freeNum * 60) }] : []);

  const { error: profErr } = await supabaseClient.from('profiles').upsert({
    id: user.id,
    email: user.email || '',
    full_name: state.profile.name || '',
    chronotype: peakInfo.chronotype,
    peak_start: peakInfo.peak_start,
    peak_end: peakInfo.peak_end,
    sleep_start: sleepInfo.sleep_start,
    sleep_end: sleepInfo.sleep_end,
    unavailable_blocks: state.profile.unavailable || [],
    extra_free_hours: extraFreePayload
  }, { onConflict: 'id' });
  if (profErr) console.warn('profiles push error:', profErr.message);

  if (state.tasks.length) {
    const taskPayload = state.tasks.map(t => ({
      id: t.id, user_id: user.id, title: t.title, is_recurring: Boolean(t.isRecurring),
      splittability: t.splittability || 'maybe',
      target_dates: t.targetDates || [],
      target_days: t.targetDays || [],
      keyword: t.keyword || 'general', importance: t.importance, difficulty: t.difficulty,
      estimated_minutes: t.estimatedMinutes,
      deadline: toISODateOrNull(t.deadlineMeta?.date || t.deadline),
      deadline_time: t.deadlineMeta?.timeText || t.deadline || null,
      skip_count: t.skipCount || 0, status: t.status || 'pending'
    }));
    const { error: taskErr } = await supabaseClient.from('tasks').upsert(taskPayload, { onConflict: 'id' });
    if (taskErr) console.warn('tasks push error:', taskErr.message, taskErr.details || '');
  }

  const { error: delErr } = await supabaseClient.from('schedule_slots').delete().eq('user_id', user.id);
  if (delErr) console.warn('schedule_slots delete error:', delErr.message);

  if (state.schedule.length) {
    const validIds = new Set(state.tasks.map(t => t.id));
    const slotPayload = state.schedule.map(s => ({
      user_id: user.id,
      task_id: s.taskId && validIds.has(s.taskId) ? s.taskId : null,
      title: s.title, slot_date: s.date, start_time: s.start, end_time: s.end === '24:00' ? '23:59' : s.end,
      is_break: Boolean(s.isBreak),
      deadline_snapshot: toISODateOrNull(s.deadlineMeta?.date || s.deadline),
      deadline_time_snapshot: s.deadlineMeta?.timeText || s.deadline || null
    }));
    const { error: slotErr } = await supabaseClient.from('schedule_slots').insert(slotPayload);
    if (slotErr) console.warn('schedule_slots insert error:', slotErr.message, slotErr.details || '');
  }

  const learnRows = Object.entries(state.learning).map(([keyword, v]) => ({
    user_id: user.id, keyword, avg_ratio: v.avgRatio, sample_count: v.count
  }));
  if (learnRows.length) {
    const { error: learnErr } = await supabaseClient.from('estimate_learning').upsert(learnRows, { onConflict: 'user_id,keyword' });
    if (learnErr) console.warn('estimate_learning push error:', learnErr.message);
  }

  await supabaseClient.from('focus_sites').delete().eq('user_id', user.id);
  if (state.focusSites.length) {
    const { error: focusErr } = await supabaseClient.from('focus_sites').insert(state.focusSites.map(f => ({
      user_id: user.id, domain: f.domain, mode: f.mode, max_minutes: f.maxMinutes
    })));
    if (focusErr) console.warn('focus_sites insert error:', focusErr.message);
  }
}

function consumeOAuthPendingFlag() {
  const pending = sessionStorage.getItem('schedlo_oauth_pending') === '1';
  const h = window.location.hash || '';
  const q = window.location.search || '';
  const hasCallbackParams = /access_token=|refresh_token=|error=/.test(h) || /[?&](code|error)=/.test(q);
  return pending || hasCallbackParams;
}

async function handleOAuthReturn(session) {
  if (!session?.user || handlingAuthSession) return;
  handlingAuthSession = true;
  try {
    sessionStorage.removeItem('schedlo_oauth_pending');
    state.user = { id: session.user.id, email: session.user.email };
    saveState(false);

    await ensureProfileRow(session.user);
    const cloudProfile = await pullCloudState(false);
    const flow = sessionStorage.getItem('schedlo_auth_flow');
    const needsSetup = flow === 'signup' || (!cloudProfile?.full_name && !state.profile.setupComplete);

    if (needsSetup) {
      document.getElementById('setupName').value =
        state.profile.name || session.user.user_metadata?.full_name || '';
      hydrateSetupStep1Inputs();
      navigate('setup-1');
    } else {
      sessionStorage.removeItem('schedlo_auth_flow');
      navigate('profile');
    }
  } finally {
    handlingAuthSession = false;
  }
}

if (supabaseClient) {
  supabaseClient.auth.onAuthStateChange((event, session) => {
    if (!session?.user) return;
    state.user = { id: session.user.id, email: session.user.email };
    saveState(false);

    if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && consumeOAuthPendingFlag()) {
      handleOAuthReturn(session).then(() => {
        if (window.location.hash || window.location.search.includes('code=')) {
          window.history.replaceState({}, document.title, window.location.pathname);
        }
      });
    } else if (event === 'INITIAL_SESSION') {
      pullCloudState(false);
    }
  });

  supabaseClient.auth.getSession().then(({ data }) => {
    if (data?.session?.user && consumeOAuthPendingFlag()) {
      handleOAuthReturn(data.session);
    }
  });
}

hydrateSetupStep1Inputs();
renderProfileHub();
renderScheduleLedger();
setInterval(checkOverdueSlots, 60000);
