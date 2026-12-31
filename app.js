const SUPABASE_URL = 'https://gowjekaeguxdceibmzvg.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_BZjK8xyn-kXOQof6Y5yGRg_5rnXwtiy';
const GOOGLE_CALENDAR_CLIENT_ID = '645737455340-nmvsj7nre5hqdgekrlkt5elj3p8vqicm.apps.googleusercontent.com';

const supabaseClient =
  window.supabase && SUPABASE_URL.startsWith('https://') && SUPABASE_ANON_KEY
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
    : null;

const PUBLIC_PAGES = new Set(['home', 'manual', 'signin', 'signup', 'setup-1', 'setup-2']);
const KEYWORD_PRESETS = {
  email: 15, mail: 15, reply: 15, call: 20, meeting: 45, meet: 90,
  phy: 45, chem: 45, bio: 45, histo: 60, eco: 30, pol: 30, geo: 30,
  ger: 30, eng: 30, math: 60, it: 45,
  study: 60, read: 45, essay: 90, report: 90, lab: 90,
  code: 60, debug: 45, gym: 60, workout: 45, clean: 30, revise: 45, walk: 60
};

const DAY_NAME_TO_OFFSET = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6
};

const SLEEP_PERIOD_START = {
  morning: 7 * 60,
  afternoon: 13 * 60,
  evening: 19 * 60,
  night: 3 * 60 + 30,
  'late night': 24 * 60 + 30,
  latenight: 24 * 60 + 30
};

const MAX_SLEEP_OVERRIDE_MIN = 4 * 60;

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
let pendingUnavailableOverride = null; // { text, isRecurring, feedId }
let focusTimer = null;
let siteElapsedSeconds = 0;
let handlingAuthSession = false;
let googleCalendarToken = null;
let googleCalendarTokenExpiry = 0;
let gcalSyncInFlight = false;
let otherTasksCompletedSinceMiss = 0;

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

function mapChronotypeToPeak(val) {
  const clean = (val || '').trim().toLowerCase();
  if (clean.includes('night') || clean.includes('owl')) {
    return { chronotype: 'night_owl', peak_start: '20:00:00', peak_end: '23:30:00' };
  }
  if (clean.includes('evening') || clean.includes('after')) {
    return { chronotype: 'evening_lean', peak_start: '16:00:00', peak_end: '20:00:00' };
  }
  if (clean.includes('morning') || clean.includes('lark')) {
    return { chronotype: 'morning_lark', peak_start: '09:00:00', peak_end: '12:00:00' };
  }
  return { chronotype: clean || 'night_owl', peak_start: '20:00:00', peak_end: '23:30:00' };
}

function mapSleepWindowToTimes(sleepWindowLabel, sleepHoursRaw) {
  const bounds = computeSleepBounds(sleepWindowLabel, sleepHoursRaw);
  return {
    hours: bounds.hours,
    sleep_start: `${bounds.sleepStart}:00`,
    sleep_end: `${bounds.sleepEnd}:00`
  };
}

function parseSplittability(raw) {
  const clean = (raw || '').trim().toLowerCase();
  if (clean === 'yes' || clean === 'y' || clean === 'true') return 'yes';
  if (clean === 'no' || clean === 'n' || clean === 'false') return 'no';
  return 'maybe';
}

function isExplicitTimeRangeToken(raw) {
  return /^\s*\d{1,2}:\d{2}\s*[-–]\s*\d{1,2}:\d{2}(\s*,\s*\d{1,2}:\d{2}\s*[-–]\s*\d{1,2}:\d{2})*\s*$/.test(raw || '');
}

function isDateOrDeadlineToken(raw) {
  const c = (raw || '').trim().toLowerCase();
  if (!c || c === '–' || c === '-') return false;
  if (/^(today|tomorrow|tmrw|tmr|yesterday|prev|previous)$/.test(c)) return true;
  if (/^\d{1,2}-\d{1,2}([,\s]+\d{1,2}:\d{2})?$/.test(c)) return true;
  if (/^\d{2}-\d{2}-\d{2}$/.test(c)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(c)) return true;
  if (/^\d{1,2}:\d{2}$/.test(c)) return true;
  if (DAY_NAME_TO_OFFSET[c] !== undefined) return true;
  return Boolean(parseCadenceDeadline(c));
}

function parseRelativeAnchor(raw) {
  const clean = (raw || '').trim();
  if (!clean) return null;
  const m = clean.match(/^(after|before)\s+(.+)$/i);
  if (!m) return null;
  const targetTitle = m[2].trim();
  if (!targetTitle) return null;
  return { relation: m[1].toLowerCase(), targetTitle };
}

function parseScheduleTokens(raw) {
  const cleaned = (raw || '').trim().toLowerCase();
  const dates = new Set();
  const days = new Set();
  if (!cleaned || cleaned === '–' || cleaned === '-' || cleaned === 'all' || cleaned === 't') {
    return { dates, days, isAll: cleaned === 'all' || cleaned === 't' };
  }

  const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const today = new Date();
  const todayISO = localDateISO(0);
  const parts = cleaned.split(',').map(p => p.trim()).filter(Boolean);

  for (const part of parts) {
    if (part === 'today') {
      const iso = localDateISO(0);
      dates.add(iso);
      days.add(dayKeys[new Date(`${iso}T00:00:00`).getDay()]);
      continue;
    }
    if (part === 'yesterday' || part === 'prev' || part === 'previous') {
      const iso = localDateISO(-1);
      dates.add(iso);
      days.add(dayKeys[new Date(`${iso}T00:00:00`).getDay()]);
      continue;
    }
    if (part === 'tomorrow' || part === 'tmrw' || part === 'tmr') {
      const iso = localDateISO(1);
      dates.add(iso);
      days.add(dayKeys[new Date(`${iso}T00:00:00`).getDay()]);
      continue;
    }
    if (/^\d{1,2}-\d{1,2}$/.test(part)) {
      const [mRaw, dRaw] = part.split('-');
      const mm = String(Number(mRaw)).padStart(2, '0');
      const dd = String(Number(dRaw)).padStart(2, '0');
      let year = today.getFullYear();
      let iso = `${year}-${mm}-${dd}`;
      if (iso < todayISO) {
        year += 1;
        iso = `${year}-${mm}-${dd}`;
      }
      dates.add(iso);
      days.add(dayKeys[new Date(`${iso}T00:00:00`).getDay()]);
      continue;
    }
    if (/^\d{2}-\d{2}-\d{2}$/.test(part)) {
      const [yy, mm, dd] = part.split('-');
      const iso = `20${yy}-${mm}-${dd}`;
      dates.add(iso);
      days.add(dayKeys[new Date(`${iso}T00:00:00`).getDay()]);
      continue;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(part)) {
      dates.add(part);
      days.add(dayKeys[new Date(`${part}T00:00:00`).getDay()]);
      continue;
    }
    const targetDow = DAY_NAME_TO_OFFSET[part];
    if (targetDow !== undefined) {
      days.add(dayKeys[targetDow]);
      const delta = (targetDow - today.getDay() + 7) % 7;
      dates.add(localDateISO(delta));
    }
  }

  return { dates, days, isAll: false };
}

function resolveDayTokensToDates(rawDays) {
  const parsed = parseScheduleTokens(rawDays);
  if (parsed.isAll || !parsed.dates.size) return null;
  return parsed.dates;
}

function parseTimeRangesToMinutes(raw) {
  if (!raw) return [];
  const matches = Array.from(String(raw).matchAll(/(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})/g));
  return matches.map(m => {
    const start = Number(m[1]) * 60 + Number(m[2]);
    let end = Number(m[3]) * 60 + Number(m[4]);
    if (end <= start) end += 24 * 60;
    return { start, end, minutes: end - start };
  });
}

function parseTimeRangeToMinutes(raw) {
  const ranges = parseTimeRangesToMinutes(raw);
  if (!ranges.length) return null;
  if (ranges.length === 1) return ranges[0];
  const totalMinutes = ranges.reduce((sum, r) => sum + r.minutes, 0);
  return { start: ranges[0].start, end: ranges[ranges.length - 1].end, minutes: totalMinutes, ranges };
}

/* CADENCE DEADLINES */
function normalizeCadenceUnit(raw) {
  const u = (raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (/^(h|hr|hrs|hour|hours)$/.test(u)) return 'hour';
  if (/^(d|day|days)$/.test(u)) return 'day';
  if (/^(w|wk|wks|week|weeks)$/.test(u)) return 'week';
  if (/^(m|mo|mon|mth|mths|month|months)$/.test(u)) return 'month';
  if (/^(y|yr|yrs|year|years)$/.test(u)) return 'year';
  return null;
}

function parseCadenceDeadline(raw) {
  const clean = (raw || '').trim();
  if (!clean) return null;

  // Support both "2, 1w, month" and "2, 1w, month, 3m" or "2 times per week for 2 months"
  let normalized = clean
    .replace(/\btimes?\s+per\s+/i, '')
    .replace(/\s+for\s+/i, ', ');

  const parts = normalized.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;

  const count = Number(parts[0].replace(/[^\d.]/g, ''));
  if (!Number.isFinite(count) || count < 1 || count > 50) return null;

  const stepMatch = parts[1].match(/^(?:every\s*)?(\d+)?\s*([a-zA-Z]+)$/i);
  if (!stepMatch) return null;
  const stepNum = Math.max(1, Number(stepMatch[1] || 1));
  const intervalUnit = normalizeCadenceUnit(stepMatch[2]);
  const scopeUnit = normalizeCadenceUnit(parts[2]);

  if (!intervalUnit || !scopeUnit) return null;

  let durationSpan = null;
  if (parts[3]) {
    const durMatch = parts[3].match(/^(\d+)\s*([a-zA-Z]+)$/);
    if (durMatch) {
      const durUnit = normalizeCadenceUnit(durMatch[2]);
      if (durUnit) durationSpan = { amount: Math.max(1, Number(durMatch[1])), unit: durUnit };
    }
  }

  return { raw: clean, count: Math.floor(count), stepNum, intervalUnit, scopeUnit, durationSpan };
}

function expandCadenceDates(cadence, startDateStr = localDateISO(0)) {
  if (!cadence) return { dates: [], slotsPerDay: 1 };
  const start = new Date(`${startDateStr}T00:00:00`);
  const year = start.getFullYear();
  const month = start.getMonth();
  const day = start.getDate();

  let end = new Date(start);
  if (cadence.durationSpan) {
    const { amount, unit } = cadence.durationSpan;
    if (unit === 'day') end = new Date(year, month, day + amount - 1);
    else if (unit === 'week') end = new Date(year, month, day + amount * 7 - 1);
    else if (unit === 'month') end = new Date(year, month + amount, day - 1);
    else if (unit === 'year') end = new Date(year + amount, month, day - 1);
    else end = new Date(year, month, day + Math.max(0, Math.ceil(amount / 24) - 1));
  } else if (cadence.scopeUnit === 'day') {
    end = new Date(year, month, day);
  } else if (cadence.scopeUnit === 'week') {
    end = new Date(year, month, day + (6 - start.getDay()));
  } else if (cadence.scopeUnit === 'month') {
    end = new Date(year, month + 1, 0);
  } else if (cadence.scopeUnit === 'year') {
    end = new Date(year, 11, 31);
  }

  const formatISO = dt => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  if (cadence.intervalUnit === 'hour') {
    const dates = [];
    const cur = new Date(start);
    while (cur <= end && dates.length < 60) {
      dates.push(formatISO(cur));
      cur.setDate(cur.getDate() + 1);
    }
    const slotsPerDay = Math.max(1, Math.min(8, Math.round((cadence.count * 24) / Math.max(1, cadence.stepNum))));
    return { dates, slotsPerDay };
  }

  const dates = [];
  const seen = new Set();
  const addDate = dt => {
    if (dt < start || dt > end) return;
    const iso = formatISO(dt);
    if (!seen.has(iso) && dates.length < 180) {
      seen.add(iso);
      dates.push(iso);
    }
  };

  const cur = new Date(start);
  let guard = 0;
  while (cur <= end && guard < 366) {
    guard += 1;
    if (cadence.intervalUnit === 'month') {
      for (let c = 0; c < cadence.count; c++) {
        const dt = new Date(cur.getFullYear(), cur.getMonth(), Math.min(day + c * 2, new Date(cur.getFullYear(), cur.getMonth() + 1, 0).getDate()));
        addDate(dt);
      }
      cur.setMonth(cur.getMonth() + cadence.stepNum);
      cur.setDate(1);
    } else if (cadence.intervalUnit === 'year') {
      for (let c = 0; c < cadence.count; c++) {
        addDate(new Date(cur.getFullYear(), month, Math.min(day + c, 28)));
      }
      cur.setFullYear(cur.getFullYear() + cadence.stepNum);
    } else if (cadence.intervalUnit === 'week') {
      for (let c = 0; c < cadence.count; c++) {
        addDate(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + c));
      }
      cur.setDate(cur.getDate() + cadence.stepNum * 7);
    } else {
      for (let c = 0; c < cadence.count; c++) {
        addDate(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + c));
      }
      cur.setDate(cur.getDate() + cadence.stepNum);
    }
  }

  return { dates, slotsPerDay: 1 };
}


function parseDeadlineValue(raw) {
  const clean = (raw || '').trim();
  if (!clean || clean === '–' || clean === '-') return null;

  const cadence = parseCadenceDeadline(clean);
  if (cadence) {
    const expanded = expandCadenceDates(cadence, localDateISO(0));
    return {
      raw: clean,
      date: expanded.dates[0] || null,
      dates: expanded.dates,
      slotsPerDay: expanded.slotsPerDay,
      cadence,
      minutes: null,
      timeText: null
    };
  }

  const todayISO = localDateISO(0);
  const mmddTime = clean.match(/^(\d{1,2})-(\d{1,2})[,\s]+(\d{1,2}):(\d{2})$/);
  if (mmddTime) {
    const mm = String(Number(mmddTime[1])).padStart(2, '0');
    const dd = String(Number(mmddTime[2])).padStart(2, '0');
    const hh = String(Number(mmddTime[3])).padStart(2, '0');
    const minStr = mmddTime[4];
    const now = new Date();
    let year = now.getFullYear();
    let iso = `${year}-${mm}-${dd}`;
    if (iso < todayISO) {
      year += 1;
      iso = `${year}-${mm}-${dd}`;
    }
    const mins = Number(hh) * 60 + Number(minStr);
    return { raw: `${mm}-${dd}, ${hh}:${minStr}`, date: iso, minutes: mins, timeText: `${hh}:${minStr}` };
  }

  const timeOnly = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (timeOnly) {
    const hh = String(Number(timeOnly[1])).padStart(2, '0');
    const mm = timeOnly[2];
    const mins = Number(hh) * 60 + Number(mm);
    return { raw: `${hh}:${mm}`, date: todayISO, minutes: mins, timeText: `${hh}:${mm}` };
  }

  const todayTime = clean.match(/^today\s+(\d{1,2}):(\d{2})$/i);
  if (todayTime) {
    const hh = String(Number(todayTime[1])).padStart(2, '0');
    const mm = todayTime[2];
    const mins = Number(hh) * 60 + Number(mm);
    return { raw: `${hh}:${mm}`, date: todayISO, minutes: mins, timeText: `${hh}:${mm}` };
  }

  const tokens = parseScheduleTokens(clean);
  const firstDate = Array.from(tokens.dates)[0] || null;
  return { raw: clean, date: firstDate, minutes: null, timeText: null };
}

function effectiveDeadlineMinutes(task) {
  const mins = task.deadlineMeta?.minutes;
  if (typeof mins !== 'number') return null;
  return mins;
}

function isUnavailableSlot(dateStr, startMin, endMin) {
  const d = new Date(`${dateStr}T00:00:00`);
  const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const todayKey = dayKeys[d.getDay()];

  return (state.profile.unavailable || []).some(block => {
    const hasDates = Array.isArray(block.dates) && block.dates.length > 0;
    const hasDays = Array.isArray(block.days) && block.days.length > 0;
    const matchesDate = hasDates && block.dates.includes(dateStr);
    const matchesDay = !hasDates && (!hasDays || block.days.includes(todayKey));
    if (!matchesDate && !matchesDay) return false;
    const bStart = block.start;
    const bEnd = block.end <= block.start ? block.end + 24 * 60 : block.end;
    return startMin < bEnd && endMin > bStart;
  });
}

function showBanner(msg) {
  document.getElementById('inAppBannerText').textContent = msg;
  document.getElementById('inAppBanner').classList.remove('hidden');
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification('Yours Schedlo', { body: msg });
  }
}

function dismissBanner() {
  document.getElementById('inAppBanner').classList.add('hidden');
}

function navigate(pageId) {
  if (pageId === 'signup') sessionStorage.setItem('schedlo_auth_flow', 'signup');
  if (pageId === 'signin') sessionStorage.setItem('schedlo_auth_flow', 'signin');

  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const target = document.getElementById(`page-${pageId}`);
  if (target) target.classList.add('active');

  const isPublic = PUBLIC_PAGES.has(pageId);
  document.getElementById('topbarPublic').classList.toggle('hidden', !isPublic);
  document.getElementById('topbarApp').classList.toggle('hidden', isPublic);

  const activeBar = isPublic ? document.getElementById('topbarPublic') : document.getElementById('topbarApp');
  activeBar.querySelectorAll('.nav-btn').forEach(btn => {
    const nav = btn.dataset.nav;
    const isMatch =
      nav === pageId ||
      (pageId === 'tasks-recurring' && nav === 'tasks-daily') ||
      ((pageId === 'signin' || pageId === 'signup' || pageId === 'setup-1' || pageId === 'setup-2') && nav === 'signin');
    btn.classList.toggle('active', isMatch);
  });

  if (pageId === 'setup-1') hydrateSetupStep1Inputs();
  if (pageId === 'profile') renderProfileHub();
  if (pageId === 'schedule') renderScheduleLedger();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* AUTH */
async function handleAuthSubmit(e, mode) {
  e.preventDefault();
  sessionStorage.setItem('schedlo_auth_flow', mode);

  const emailId = mode === 'signin' ? 'signinEmail' : 'signupEmail';
  const passId = mode === 'signin' ? 'signinPassword' : 'signupPassword';
  const statusId = mode === 'signin' ? 'signinStatus' : 'signupStatus';
  const email = document.getElementById(emailId).value.trim();
  const password = document.getElementById(passId).value;
  const statusEl = document.getElementById(statusId);

  if (supabaseClient) {
    const res = mode === 'signin'
      ? await supabaseClient.auth.signInWithPassword({ email, password })
      : await supabaseClient.auth.signUp({ email, password });

    if (res.error) {
      statusEl.textContent = res.error.message;
      return;
    }
    if (res.data?.user) {
      state.user = { id: res.data.user.id, email: res.data.user.email };
      saveState(false);
      await ensureProfileRow(res.data.user);
      await pullCloudState(true);
    }
  } else {
    state.user = { id: 'local', email };
    saveState(false);
  }

  navigate(mode === 'signup' ? 'setup-1' : 'profile');
}

async function signInWithGoogle() {
  const activeSignup = document.getElementById('page-signup')?.classList.contains('active');
  sessionStorage.setItem('schedlo_auth_flow', activeSignup ? 'signup' : 'signin');
  sessionStorage.setItem('schedlo_oauth_pending', '1');

  if (!supabaseClient) {
    navigate(activeSignup ? 'setup-1' : 'profile');
    return;
  }
  const { error } = await supabaseClient.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: window.location.origin }
  });
  if (error) {
    document.getElementById('signinStatus').textContent = error.message;
    document.getElementById('signupStatus').textContent = error.message;
  }
}

/* SETUP 1/2 & 2/2 */
function hydrateSetupStep1Inputs() {
  const sleepInput = document.getElementById('setupSleepTime');
  if (sleepInput) {
    sleepInput.placeholder = 'morning, afternoon, evening, night, or late night';
    sleepInput.value = state.profile.sleepWindow || '';
  }
  const nameInput = document.getElementById('setupName');
  if (nameInput && !nameInput.value) nameInput.value = state.profile.name || '';
  const hoursInput = document.getElementById('setupSleepHours');
  if (hoursInput && !hoursInput.value) hoursInput.value = state.profile.sleepHours || '';
  const freeInput = document.getElementById('setupFreeHours');
  if (freeInput && !freeInput.value) freeInput.value = state.profile.freeHours || '';
  const prodInput = document.getElementById('setupProductive');
  if (prodInput && !prodInput.value) prodInput.value = state.profile.productiveTime || '';
}

function saveSetupStep1() {
  const name = document.getElementById('setupName').value.trim();
  const sleepHours = document.getElementById('setupSleepHours').value.trim() || '7';
  const sleepWindow = normalizeSleepWindow(document.getElementById('setupSleepTime').value);
  const freeHours = document.getElementById('setupFreeHours').value.trim();
  const productiveTime = (document.getElementById('setupProductive').value.trim() || 'night').toLowerCase();

  const bounds = computeSleepBounds(sleepWindow, sleepHours);

  state.profile.name = name;
  state.profile.sleepHours = bounds.hours;
  state.profile.sleepWindow = bounds.period;
  state.profile.sleepStart = bounds.sleepStart;
  state.profile.sleepEnd = bounds.sleepEnd;
  state.profile.freeHours = freeHours;
  state.profile.productiveTime = productiveTime;

  saveState(true);
  generateSchedule({ preserveExisting: true });
  pushAllToCloud();
  navigate('setup-2');
}

function finishSetup() {
  state.profile.setupComplete = true;
  sessionStorage.removeItem('schedlo_auth_flow');
  saveState(true);
  generateSchedule({ preserveExisting: true });
  renderProfileHub();
  pushAllToCloud();
  navigate('profile');
}

/* SPLIT & DROP HELPERS */
function splitTaskById(taskId) {
  const idx = state.tasks.findIndex(t => t.id === taskId);
  if (idx === -1) return false;
  const t = state.tasks[idx];
  if (t.splittability === 'no' || t.estimatedMinutes < 30) return false;

  const half = Math.max(15, Math.round(t.estimatedMinutes / 2));
  const partA = { ...t, id: crypto.randomUUID(), title: `${t.title} (Part 1)`, estimatedMinutes: half, skipCount: 0, deferredAfterOthers: false };
  const partB = { ...t, id: crypto.randomUUID(), title: `${t.title} (Part 2)`, estimatedMinutes: Math.max(15, t.estimatedMinutes - half), skipCount: 0, deferredAfterOthers: false };
  state.tasks.splice(idx, 1, partA, partB);
  state.schedule = state.schedule.filter(s => s.taskId !== taskId);
  saveState(true);
  generateSchedule({ preserveExisting: false });
  renderProfileHub();
  return true;
}

function dropTaskById(taskId) {
  const task = state.tasks.find(t => t.id === taskId);
  if (!task) return false;
  task.status = 'dropped';
  if (!state.clearedTaskIds.includes(taskId)) state.clearedTaskIds.push(taskId);
  state.schedule = state.schedule.filter(s => s.taskId !== taskId);
  saveState(true);
  generateSchedule({ preserveExisting: true });
  renderProfileHub();
  return true;
}

function archiveCompletedSlot(slot) {
  const doneArchive = state.completedGCalSlots || (state.completedGCalSlots = []);
  const key = slotSyncKey(slot);
  const existingIdx = doneArchive.findIndex(item => slotSyncKey(item) === key);
  const entry = { ...slot, status: 'done', completedAt: new Date().toISOString() };
  if (existingIdx >= 0) doneArchive[existingIdx] = entry;
  else doneArchive.push(entry);
  if (state.gcalSyncMap?.[key]) {
    delete state.gcalSyncMap[key].markedDone;
    delete state.gcalSyncMap[key].incompleteNoSplit;
  }
}

async function syncCompletedSlotsToGCalIfConnected() {
  if (!hasValidGCalToken() || gcalSyncInFlight) return;
  const doneArchive = state.completedGCalSlots || [];
  const syncMap = state.gcalSyncMap || {};
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  for (const dSlot of doneArchive) {
    const key = slotSyncKey(dSlot);
    const existing = syncMap[key];
    if (!existing?.eventId || existing.markedDone) continue;
    const doneBody = {
      ...slotPayloadForGCal(dSlot, timeZone, key),
      summary: /^✓\s/.test(dSlot.title) ? dSlot.title : `✓ ${dSlot.title}`,
      description: `Status: Done${dSlot.deadline && dSlot.deadline !== 'None' ? ` | Deadline: ${dSlot.deadline}` : ''}`,
      colorId: '2'
    };
    const patchRes = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(existing.eventId)}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${googleCalendarToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(doneBody)
      }
    );
    if (patchRes.ok) {
      syncMap[key] = { ...existing, fingerprint: JSON.stringify(doneBody), markedDone: true, incompleteNoSplit: false };
    } else if (patchRes.status === 401) {
      clearGCalToken();
      break;
    }
  }
  saveState(false);
}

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

/* MISSED-SLOT WATCHER */
function checkOverdueSlots() {
  const todayISO = localDateISO(0);
  const nowMin = nowMinutesOfDay();
  let changed = false;
  let nagTask = null;

  for (const slot of state.schedule) {
    if (slot.isBreak || slot.isSleep || slot.date !== todayISO) continue;
    const task = state.tasks.find(t => t.id === slot.taskId && t.status === 'pending');
    if (!task) continue;
    if (task.deadlineMeta?.date === todayISO) continue;

    const slotStart = typeof slot.startMin === 'number' ? slot.startMin : toMin(slot.start);
    const slotEnd = typeof slot.endMin === 'number' ? slot.endMin : toMin(slot.end);
    if (nowMin <= slotEnd) continue;

    const nextEnd = slotEnd + 10;
    const canExpand = !isAnchorConflict(todayISO, slotStart, nextEnd, slot) && nextEnd <= 24 * 60;

    if (canExpand && !slot.rolloverApplied) {
      slot.endMin = nextEnd;
      slot.end = toHHMM(nextEnd);
      slot.rolloverApplied = true;
      task.skipCount = (task.skipCount || 0) + 1;
      task.estimatedMinutes = Math.min(240, task.estimatedMinutes + 10);
      changed = true;
    } else if (otherTasksCompletedSinceMiss > 0 || (task.skipCount || 0) >= 3 || !canExpand) {
      task.deferredAfterOthers = true;
      slot.rolloverApplied = true;
      changed = true;
    }

    if ((task.skipCount || 0) >= 3) {
      nagTask = task;
    }
  }

  if (changed) {
    saveState(true);
    const datesToRebuild = new Set([todayISO]);
    const hasDeferred = state.schedule.some(s => {
      const t = state.tasks.find(tk => tk.id === s.taskId);
      return t?.deferredAfterOthers;
    });
    generateSchedule({ targetDatesSet: hasDeferred ? null : datesToRebuild, preserveExisting: false });
    renderProfileHub();
    if (nagTask) {
      const canSplit = nagTask.splittability !== 'no' && nagTask.estimatedMinutes >= 30;
      const promptMsg = canSplit
        ? `"${nagTask.title}" has been missed ${nagTask.skipCount} times. Should we split or drop it? Reply "Split- ${nagTask.title}" or "Drop- ${nagTask.title}".`
        : `"${nagTask.title}" (non-splittable) has been missed ${nagTask.skipCount} times. Reply "Drop- ${nagTask.title}" to drop it.`;
      showBanner(promptMsg);
      const dailyFeed = document.getElementById('dailyChatFeed');
      if (dailyFeed) appendBubble('dailyChatFeed', promptMsg, 'left');
    }
  }
}

/* CHAT ENGINES */
function appendBubble(feedId, text, side) {
  const feed = document.getElementById(feedId);
  if (!feed) return;
  const div = document.createElement('div');
  div.className = side === 'right' ? 'bubble-right' : 'bubble-left';
  div.textContent = text;
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
}

function parseDurationMinutes(text) {
  const m = text.match(/(\d+)\s*(min|mins|minute|m|hr|hrs|hour|h)/i);
  if (!m) return null;
  const val = parseInt(m[1], 10);
  return /h/i.test(m[2]) ? val * 60 : val;
}

function parsePinnedPrefix(raw) {
  const m = raw.match(/^(rn|now|\d{1,2}:\d{2}|\d{1,2}-\d{1,2}(?:-\d{2,4})?(?:,\s*\d{1,2}:\d{2})?)\s*-\s*(.+)$/i);
  if (!m) return null;
  const prefix = m[1].trim().toLowerCase();
  const query = m[2].trim();
  if (!query) return null;

  const todayISO = localDateISO(0);
  if (prefix === 'rn' || prefix === 'now') {
    return { date: todayISO, startMin: next10MinFloor(nowMinutesOfDay()), query, label: 'now' };
  }

  const timeOnly = prefix.match(/^(\d{1,2}):(\d{2})$/);
  if (timeOnly) {
    const startMin = Number(timeOnly[1]) * 60 + Number(timeOnly[2]);
    return { date: todayISO, startMin, query, label: `${todayISO} ${toHHMM(startMin)}` };
  }

  const dateAndTime = prefix.match(/^(\d{1,2}-\d{1,2}(?:-\d{2,4})?),\s*(\d{1,2}):(\d{2})$/);
  if (dateAndTime) {
    const parsedDate = Array.from(parseScheduleTokens(dateAndTime[1]).dates)[0] || todayISO;
    const startMin = Number(dateAndTime[2]) * 60 + Number(dateAndTime[3]);
    return { date: parsedDate, startMin, query, label: `${parsedDate} ${toHHMM(startMin)}` };
  }

  const dateOnly = prefix.match(/^(\d{1,2}-\d{1,2}(?:-\d{2,4})?)$/);
  if (dateOnly) {
    const parsedDate = Array.from(parseScheduleTokens(dateOnly[1]).dates)[0] || todayISO;
    return { date: parsedDate, startMin: null, query, label: parsedDate };
  }

  return null;
}

function handleIncompleteCommand(rawBody, feedId) {
  const parts = rawBody.split(';').map(s => s.trim()).filter(Boolean);
  const query = (parts[0] || '').toLowerCase();
  const splitFlag = (parts[1] || 'yes').toLowerCase();
  const wantSplit = /^(yes|y|true|split)$/i.test(splitFlag);

  if (!query) {
    appendBubble(feedId, 'Usage: incomp- <taskname>; yes (or no)', 'left');
    return;
  }

  const slotIdx = state.schedule.findIndex(s => !s.isSleep && (s.title || '').toLowerCase().includes(query));
  const slot = slotIdx >= 0 ? state.schedule[slotIdx] : null;
  const task = slot?.taskId
    ? state.tasks.find(t => t.id === slot.taskId)
    : state.tasks.find(t => t.status === 'pending' && (t.title || '').toLowerCase().includes(query));

  if (!slot && !task) {
    appendBubble(feedId, `No task or slot matched "${parts[0]}".`, 'left');
    return;
  }

  const targetDate = slot?.date || localDateISO(0);
  const slotStart = slot ? (typeof slot.startMin === 'number' ? slot.startMin : toMin(slot.start)) : next10MinFloor(nowMinutesOfDay());
  const slotEnd = slot ? (typeof slot.endMin === 'number' ? slot.endMin : toMin(slot.end)) : slotStart + 30;
  const elapsedMin = Math.max(10, slotEnd - slotStart);
  const baseTitle = (slot?.title || task?.title || parts[0]).replace(/\s*\(contd\.\)\s*$/i, '').trim();

  if (wantSplit) {
    if (slot) {
      archiveCompletedSlot(slot);
      state.schedule.splice(slotIdx, 1);
    }

    const remainingMin = Math.max(15, task?.estimatedMinutes ? Math.max(15, Math.round(task.estimatedMinutes * 0.5)) : elapsedMin);
    const contTask = {
      id: crypto.randomUUID(),
      title: `${baseTitle} (contd.)`,
      isRecurring: false,
      targetDates: [],
      targetDays: [],
      preferredStart: null,
      preferredEnd: null,
      preferredRanges: [],
      relativeAnchor: null,
      deadlineMeta: task?.deadlineMeta || null,
      splittability: task?.splittability || 'maybe',
      deferredAfterOthers: false,
      keyword: task?.keyword || 'general',
      importance: Math.min(5, (task?.importance || 3) + 1),
      difficulty: task?.difficulty || 3,
      estimatedMinutes: remainingMin,
      deadline: task?.deadline || null,
      skipCount: (task?.skipCount || 0) + 1,
      status: 'pending'
    };

    if (task && !task.isRecurring) {
      task.status = 'done';
    }
    state.tasks.push(contTask);

    saveState(true);
    generateSchedule({ preserveExisting: true });
    renderProfileHub();
    syncCompletedSlotsToGCalIfConnected();
    if (hasValidGCalToken()) syncScheduleWithToken(googleCalendarToken);
    appendBubble(
      feedId,
      `Marked "${baseTitle}" slot as done in Calendar and scheduled "${contTask.title}" (${remainingMin}m) in another free slot.`,
      'left'
    );
    return;
  }

  const nowFloor = Math.max(slotStart, next10MinFloor(nowMinutesOfDay()));
  const newEnd = Math.min(24 * 60, nowFloor + Math.max(30, task?.estimatedMinutes || elapsedMin));
  const shiftDelta = Math.max(10, newEnd - slotEnd);

  if (slot) {
    const key = slotSyncKey(slot);
    state.gcalSyncMap[key] = {
      ...(state.gcalSyncMap[key] || {}),
      incompleteNoSplit: true,
      markedDone: false
    };
    slot.startMin = nowFloor;
    slot.endMin = newEnd;
    slot.start = toHHMM(nowFloor);
    slot.end = toHHMM(newEnd);
    slot.title = `${baseTitle} (contd.)`;

    for (const s of state.schedule) {
      if (s === slot || s.date !== targetDate || s.isSleep) continue;
      const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
      if (sStart >= slotStart) {
        const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
        const dur = Math.max(10, sEnd - sStart);
        const shiftedStart = Math.min(24 * 60 - dur, sStart + shiftDelta);
        s.startMin = shiftedStart;
        s.endMin = shiftedStart + dur;
        s.start = toHHMM(shiftedStart);
        s.end = toHHMM(shiftedStart + dur);
      }
    }
  }

  if (task) {
    task.title = `${baseTitle} (contd.)`;
    task.status = 'pending';
  }

  saveState(true);
  renderScheduleLedger();
  renderProfileHub();
  pushAllToCloud();
  if (hasValidGCalToken()) syncScheduleWithToken(googleCalendarToken);
  appendBubble(
    feedId,
    `Continuing "${baseTitle} (contd.)" now (${toHHMM(nowFloor)}–${toHHMM(newEnd)}) and shifted later tasks on ${targetDate}. Calendar marked incomplete (no split).`,
    'left'
  );
}

async function runTaskCommand(text, isRecurring, feedId, bypassUnavailable = false) {
  const trimmed = text.trim();

  // Resolve pending yes/no for placing a task inside unavailable time
  if (pendingUnavailableOverride && !bypassUnavailable) {
    const ans = trimmed.toLowerCase();
    const pending = pendingUnavailableOverride;
    if (ans === 'yes' || ans === 'y') {
      pendingUnavailableOverride = null;
      await runTaskCommand(pending.text, pending.isRecurring, pending.feedId, true);
      return;
    }
    if (ans === 'no' || ans === 'n') {
      pendingUnavailableOverride = null;
      appendBubble(feedId, 'Okay, skipped adding that task during unavailable time.', 'left');
      return;
    }
    pendingUnavailableOverride = null;
  }

  // Handle explicit prefix: unavail- days; times  (or unavailable- / unavail: / unavailable:)
  const unavailPrefixMatch = trimmed.match(/^unavail(?:able)?\s*[:\-]\s*(.+)$/i);
  if (unavailPrefixMatch) {
    const bodyParts = unavailPrefixMatch[1].split(';').map(s => s.trim()).filter(Boolean);
    const whenTokens = parseScheduleTokens(bodyParts[0] || '');
    const ranges = parseTimeRangesToMinutes(bodyParts[1] || '');
    if (!ranges.length || (!whenTokens.days.size && !whenTokens.dates.size)) {
      appendBubble(feedId, 'Usage: unavail- mon, wed, fri; 19:15-19:35', 'left');
      return;
    }
    for (const r of ranges) {
      state.profile.unavailable.push({
        days: Array.from(whenTokens.days),
        dates: Array.from(whenTokens.dates),
        start: r.start,
        end: r.end,
        label: trimmed
      });
    }
    saveState(true);
    generateSchedule({ preserveExisting: false });
    appendBubble(feedId, `Saved unavailable time (${bodyParts[1]}) for ${bodyParts[0]}. It won't show up as a task.`, 'left');
    return;
  }

  // rn- task | 18:30- task | 01-05- task | 01-05, 18:30- task
  const pinned = parsePinnedPrefix(trimmed);
  if (pinned) {
    const q = pinned.query.toLowerCase();
    const stripPartSuffix = s => s.replace(/\s*(?:\((?:part\s*\d+|contd\.|\d+\/\d+)\)|\(\d+\))\s*$/i, '').trim().toLowerCase();

    const pendingMatches = state.tasks.filter(t => t.status === 'pending' && t.title.toLowerCase().includes(q));
    const primary =
      pendingMatches.find(t => /\bpart\s*1\b|\(1\)|\(1\//i.test(t.title)) ||
      pendingMatches[0];

    if (!primary) {
      if (q === 'sleep') {
      const dur = Math.max(60, getSleepWindowForDate(pinned.date).duration || 420);
      const chosenStart = typeof pinned.startMin === 'number'
        ? Math.min(24 * 60 - 60, pinned.startMin)
        : getSleepWindowForDate(pinned.date).start;
      const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const dowKey = dayKeys[new Date(`${pinned.date}T00:00:00`).getDay()];
      const overrides = state.profile.sleepOverridesByDay || (state.profile.sleepOverridesByDay = {});

      overrides[dowKey] = {
        ...(overrides[dowKey] || {}),
        start: chosenStart,
        end: chosenStart + dur,
        minutes: dur
      };
      if (pinned.label === 'now') {
        state.profile.sleepStart = toHHMM(chosenStart);
        state.profile.sleepEnd = toHHMM(chosenStart + dur);
      }
      delete state.pinnedSleepByDate?.[pinned.date];
      state.schedule = state.schedule.filter(s => !(s.date === pinned.date && s.isSleep));

      const affectedDates = new Set([pinned.date]);
      saveState(true);
      generateSchedule({ targetDatesSet: affectedDates, preserveExisting: true });
      renderProfileHub();
      appendBubble(feedId, `Moved Sleep on ${pinned.date} to ${toHHMM(chosenStart)}–${toHHMM(chosenStart + dur)}.`, 'left');
      return;
    }
      appendBubble(feedId, `No pending task matched "${pinned.query}".`, 'left');
      return;
    }

    const baseKey = stripPartSuffix(primary.title);
    const siblingParts = state.tasks.filter(t =>
      t.status === 'pending' && t.id !== primary.id && baseKey && stripPartSuffix(t.title) === baseKey
    );
    const siblingIds = new Set(siblingParts.map(t => t.id));

    // Only move Part 1 (primary) to rn-; if it's splittable & >= 60m, split off Part 1 for rn- and keep Part 2 after
    let moveTask = primary;
    let remainderTask = null;
    const isSplittable = primary.splittability === 'yes' && (primary.estimatedMinutes || 0) >= 60;
    const alreadySplit = /\bpart\s*1\b|\(1\)|\(1\//i.test(primary.title) || siblingParts.length > 0;

    if (isSplittable && !alreadySplit) {
      const half = Math.max(15, Math.round(primary.estimatedMinutes / 2));
      const rest = Math.max(15, primary.estimatedMinutes - half);
      const idx = state.tasks.findIndex(t => t.id === primary.id);
      moveTask = { ...primary, title: `${baseKey} (Part 1)`, estimatedMinutes: half, deferredAfterOthers: false };
      remainderTask = { ...primary, id: crypto.randomUUID(), title: `${baseKey} (Part 2)`, estimatedMinutes: rest, deferredAfterOthers: false };
      if (idx !== -1) state.tasks.splice(idx, 1, moveTask, remainderTask);
    }

    const dur = Math.max(10, moveTask.estimatedMinutes || 30);
    const affectedDates = new Set([pinned.date]);
    state.schedule
      .filter(s => s.taskId === primary.id || s.taskId === moveTask.id || siblingIds.has(s.taskId))
      .forEach(s => affectedDates.add(s.date));

    // Pure move for Part 1 (remove its old slots; do NOT wipe sibling Part 2's slots)
    state.schedule = state.schedule.filter(s => s.taskId !== primary.id && s.taskId !== moveTask.id);

    for (const k of Object.keys(state.pinnedStartByTaskDate)) {
      if (k.startsWith(`${primary.id}::`) || k.startsWith(`${moveTask.id}::`)) {
        delete state.pinnedStartByTaskDate[k];
      }
    }

    const chosenStart = typeof pinned.startMin === 'number'
      ? Math.min(24 * 60 - dur, pinned.startMin)
      : getActiveDaySpan()[0];
    const chosenEnd = chosenStart + dur;

    state.pinnedStartByTaskDate[`${moveTask.id}::${pinned.date}`] = {
      startMin: chosenStart,
      endMin: chosenEnd
    };
    moveTask.targetDates = [pinned.date];
    moveTask.deferredAfterOthers = false;

    // Evict conflicting non-anchor slots at [chosenStart, chosenEnd), plus Sleep if rn- lands inside it
    const isNowCommand = pinned.label === 'now';
    state.schedule = state.schedule.filter(s => {
      if (s.date !== pinned.date) return true;
      if (s.isRecurringAnchor) return true;
      const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
      const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
      const overlaps = chosenStart < sEnd && chosenEnd > sStart;
      if (!overlaps) return true;
      return !s.isSleep;
    });

    const sleepWin = getSleepWindowForDate(pinned.date);
    const inOrAtSleep =
      pinned.label === 'now' &&
      !isRecurringDoneOnDate('sleep', pinned.date) &&
      chosenStart <= sleepWin.end &&
      chosenEnd >= sleepWin.start - 60;

    if (inOrAtSleep) {
      const remainingBeforeEnd = sleepWin.end - chosenEnd;
      const sleepDurForNow = remainingBeforeEnd >= 60 ? remainingBeforeEnd : sleepWin.duration;
      state.pinnedSleepByDate = state.pinnedSleepByDate || {};
      state.pinnedSleepByDate[pinned.date] = {
        startMin: chosenEnd,
        durationMin: sleepDurForNow,
        noTrim: true
      };
      // Drop any unpinned sibling parts from today's schedule so nothing gets shoved after rn-
      if (siblingIds.size) {
        state.schedule = state.schedule.filter(s => !(s.date === pinned.date && siblingIds.has(s.taskId)));
      }
      state.schedule = state.schedule.filter(s => !(s.isSleep && s.date === pinned.date));
    } else {
      // Put Part 2 / sibling remainder right after Part 1 (when it doesn't collide with sleep)
      const part2Target = remainderTask || siblingParts[0] || null;
      if (part2Target) {
        const p2Dur = Math.max(10, part2Target.estimatedMinutes || 30);
        const p2Start = Math.min(24 * 60 - p2Dur, chosenEnd + 10);
        const hitsSleep = !isRecurringDoneOnDate('sleep', pinned.date) && p2Start < sleepWin.end && (p2Start + p2Dur) > sleepWin.start;
        if (!hitsSleep) {
          state.schedule = state.schedule.filter(s => s.taskId !== part2Target.id);
          state.pinnedStartByTaskDate[`${part2Target.id}::${pinned.date}`] = {
            startMin: p2Start,
            endMin: p2Start + p2Dur
          };
          part2Target.targetDates = [pinned.date];
          part2Target.deferredAfterOthers = false;
        }
      }
    }

    saveState(true);
    generateSchedule({ targetDatesSet: affectedDates, preserveExisting: true });
    renderProfileHub();
    appendBubble(feedId, `Moved "${moveTask.title}" to ${pinned.date} ${toHHMM(chosenStart)}–${toHHMM(chosenEnd)}.`, 'left');
    return;
  }




  const incompMatch = trimmed.match(/^incomp\s*-\s*(.+)$/i);
  if (incompMatch) {
    handleIncompleteCommand(incompMatch[1].trim(), feedId);
    return;
  }

  const clearMatch = trimmed.match(/^clear\s*-\s*(.+)$/i);
  if (clearMatch) {
    const target = clearMatch[1].trim();
    const norm = target.toLowerCase();

    if (norm === 'recurring') {
      const removed = state.tasks.filter(t => t.isRecurring);
      const removedIds = new Set(removed.map(t => t.id));
      for (const r of removed) {
        if (!state.clearedTaskIds.includes(r.id)) state.clearedTaskIds.push(r.id);
      }
      state.tasks = state.tasks.filter(t => !t.isRecurring);
      state.schedule = state.schedule.filter(s => !removedIds.has(s.taskId) && !s.isRecurringAnchor);
      state.completedRecurringByDate = {};
      state.clearedRecurringKeys = [];
      saveState(true);
      await deleteCloudTasksByIds(Array.from(removedIds));
      generateSchedule({ preserveExisting: false });
      renderProfileHub();
      appendBubble(feedId, 'Cleared all recurring tasks and regenerated schedule.', 'left');
      return;
    }

    if (norm === 'unavail' || norm === 'unavailable') {
      state.profile.unavailable = [];
      saveState(true);
      generateSchedule({ preserveExisting: false });
      appendBubble(feedId, 'Cleared all unavailable time blocks and regenerated schedule.', 'left');
      return;
    }

    if (norm === 'tasks' || norm === 'task') {
      const removedDaily = state.tasks.filter(t => !t.isRecurring);
      const removedIds = new Set(removedDaily.map(t => t.id));
      for (const t of removedDaily) {
        if (!state.clearedTaskIds.includes(t.id)) state.clearedTaskIds.push(t.id);
      }
      state.tasks = state.tasks.filter(t => t.isRecurring);
      state.schedule = state.schedule.filter(
        s => s.isSleep || s.isRecurringAnchor || (s.taskId && !removedIds.has(s.taskId) && state.tasks.some(t => t.id === s.taskId && t.isRecurring))
      );
      saveState(true);
      await deleteCloudTasksByIds(Array.from(removedIds));
      generateSchedule({ preserveExisting: true });
      renderProfileHub();
      appendBubble(feedId, 'Cleared all day-to-day tasks (recurring tasks kept).', 'left');
      return;
    }

    const matched = state.tasks.filter(t => t.title.toLowerCase().includes(norm));
    if (!matched.length) {
      appendBubble(feedId, `No task matched "${target}".`, 'left');
      return;
    }
    const matchedIds = new Set(matched.map(t => t.id));
    for (const m of matched) {
      if (!state.clearedTaskIds.includes(m.id)) state.clearedTaskIds.push(m.id);
    }
    const affectedDates = new Set(state.schedule.filter(s => matchedIds.has(s.taskId)).map(s => s.date));
    state.tasks = state.tasks.filter(t => !matchedIds.has(t.id));
    state.schedule = state.schedule.filter(s => !matchedIds.has(s.taskId));
    saveState(true);
    deleteCloudTasksByIds(Array.from(matchedIds));
    generateSchedule({ targetDatesSet: affectedDates.size ? affectedDates : null, preserveExisting: true });
    renderProfileHub();
    appendBubble(feedId, `Cleared task(s): ${matched.map(t => t.title).join(', ')}.`, 'left');
    return;
  }

  if (/^clear[-_\s]?unavail(able)?$/i.test(trimmed)) {
    state.profile.unavailable = [];
    saveState(true);
    generateSchedule({ preserveExisting: false });
    appendBubble(feedId, 'Cleared all unavailable time blocks and regenerated schedule.', 'left');
    return;
  }

  if (/^reset[-_\s]?schedule$/i.test(trimmed)) {
    for (const t of state.tasks) {
      if (!state.clearedTaskIds.includes(t.id)) state.clearedTaskIds.push(t.id);
    }
    state.tasks = [];
    state.schedule = [];
    state.gcalSyncMap = {};
    state.completedGCalSlots = [];
    state.completedRecurringByDate = {};
    state.pinnedStartByTaskDate = {};
    saveState(true);
    renderProfileHub();
    renderScheduleLedger();
    deleteAllCloudTasksAndSlots();
    appendBubble(feedId, 'Cleared tasks, schedule slots, and calendar sync mappings.', 'left');
    return;
  }

  // regenerate- task1, task2, ... (or regenerate- day / regenerate)
  const regenMatch = trimmed.match(/^regenerate(?:\s*-\s*(.+))?$/i);
  if (regenMatch) {
    const rawArg = (regenMatch[1] || '').trim();
    state.shuffleSeed = (state.shuffleSeed || 1) + 1;

    if (!rawArg) {
      state.pinnedStartByTaskDate = {};
      generateSchedule({ preserveExisting: false, shuffleFloating: true });
      appendBubble(feedId, 'Regenerated and shuffled non-recurring tasks for all days.', 'left');
      return;
    }

    const dayDates = resolveDayTokensToDates(rawArg);
    if (dayDates && !rawArg.includes(',')) {
      generateSchedule({ targetDatesSet: dayDates, preserveExisting: false, shuffleFloating: true });
      appendBubble(feedId, `Regenerated and shuffled non-recurring tasks for ${rawArg}.`, 'left');
      return;
    }

    const queries = rawArg.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const matchedTasks = state.tasks.filter(t =>
      t.status === 'pending' && queries.some(q => t.title.toLowerCase().includes(q))
    );

    if (!matchedTasks.length) {
      appendBubble(feedId, `No pending tasks matched "${rawArg}".`, 'left');
      return;
    }

    const matchedIds = new Set(matchedTasks.map(t => t.id));
    const affectedDates = new Set(state.schedule.filter(s => matchedIds.has(s.taskId)).map(s => s.date));
    affectedDates.add(localDateISO(0));

    for (const t of matchedTasks) {
      t.deferredAfterOthers = false;
      for (const k of Object.keys(state.pinnedStartByTaskDate)) {
        if (k.startsWith(`${t.id}::`)) delete state.pinnedStartByTaskDate[k];
      }
    }

    state.schedule = state.schedule.filter(s => !matchedIds.has(s.taskId));
    generateSchedule({
      targetDatesSet: affectedDates,
      preserveExisting: true,
      shuffleFloating: true,
      reshuffleTaskIds: matchedIds
    });
    appendBubble(
      feedId,
      `Shuffled and moved ${matchedTasks.map(t => t.title).join(', ')} to new slots.`,
      'left'
    );
    return;
  }

  const splitMatch = trimmed.match(/^split\s*-\s*(.+)$/i);
  if (splitMatch) {
    const q = splitMatch[1].trim().toLowerCase();
    const task = state.tasks.find(t => t.status === 'pending' && t.title.toLowerCase().includes(q));
    const ok = task && splitTaskById(task.id);
    appendBubble(feedId, ok ? `Split "${task.title}" into two parts.` : `Couldn't split "${splitMatch[1].trim()}".`, 'left');
    return;
  }

  const dropMatch = trimmed.match(/^drop\s*-\s*(.+)$/i);
  if (dropMatch) {
    const q = dropMatch[1].trim().toLowerCase();
    const task = state.tasks.find(t => t.status === 'pending' && t.title.toLowerCase().includes(q));
    const ok = task && dropTaskById(task.id);
    appendBubble(feedId, ok ? `Dropped "${task.title}".` : `No pending task matched "${dropMatch[1].trim()}".`, 'left');
    return;
  }

  const doneMatch = trimmed.match(/^done\s*-\s*(.+)$/i);
  if (doneMatch) {
    const rawBody = doneMatch[1].trim();
    const semiIdx = rawBody.indexOf(';');
    const query = (semiIdx >= 0 ? rawBody.slice(0, semiIdx) : rawBody).trim().toLowerCase();
    const qualifier = (semiIdx >= 0 ? rawBody.slice(semiIdx + 1) : '').trim().toLowerCase();

    if (query === 'sleep') {
      const parsedQual = qualifier ? parseScheduleTokens(qualifier) : null;
      const explicitDates = parsedQual?.dates?.size ? Array.from(parsedQual.dates) : [];
      const targetDates =
        !qualifier || qualifier === 'today' || qualifier === 'prev' || qualifier === 'previous' || qualifier === 'yesterday'
          ? [localDateISO(-1)]
          : (explicitDates.length ? explicitDates : [localDateISO(0)]);

      for (const targetDate of targetDates) {
        const sleepSlots = state.schedule.filter(s => s.isSleep && s.date === targetDate);
        const chosenSleep = sleepSlots[0];
        const archiveSlot = chosenSleep || {
          taskId: null, title: 'Sleep', date: targetDate,
          start: state.profile.sleepStart || '03:30',
          end: state.profile.sleepEnd || '10:30',
          startMin: toMin(state.profile.sleepStart || '03:30'),
          endMin: toMin(state.profile.sleepEnd || '10:30'),
          deadline: 'None', deadlineMeta: null, deadlineMissed: false,
          isBreak: true, isSleep: true
        };
        archiveCompletedSlot(archiveSlot);
        markRecurringDoneOnDate('sleep', targetDate);
        state.schedule = state.schedule.filter(s => !(s.isSleep && s.date === targetDate));
      }

      saveState(true);
      syncCompletedSlotsToGCalIfConnected();
      renderProfileHub();
      renderScheduleLedger();
      pushAllToCloud();
      appendBubble(feedId, `Marked Sleep (${targetDates.join(', ')}) as done and queued for Google Calendar update.`, 'left');
      return;
    }

    const matchedRecurring = state.tasks.filter(t => t.isRecurring && t.status === 'pending' && t.title.toLowerCase().includes(query));
    if (matchedRecurring.length) {
      const targetDates = qualifier ? resolveDayTokensToDates(qualifier) : null;
      const datesToMark = targetDates && targetDates.size ? Array.from(targetDates) : [localDateISO(0)];
      const matchedIds = new Set(matchedRecurring.map(m => m.id));
      const matchedSlots = state.schedule.filter(s => matchedIds.has(s.taskId) && (!targetDates || targetDates.has(s.date)));

      for (const s of matchedSlots) archiveCompletedSlot(s);
      for (const d of datesToMark) {
        for (const rTask of matchedRecurring) markRecurringDoneOnDate(rTask.title, d);
      }

      const matchedSlotSet = new Set(matchedSlots);
      state.schedule = state.schedule.filter(s => !matchedSlotSet.has(s));
      saveState(true);
      syncCompletedSlotsToGCalIfConnected();
      renderProfileHub();
      renderScheduleLedger();
      pushAllToCloud();
      appendBubble(
        feedId,
        `Marked recurring "${matchedRecurring.map(m => m.title).join(', ')}" as done for ${datesToMark.join(', ')} (synced with Google Calendar on update).`,
        'left'
      );
      return;
    }

    const partMatch = rawBody.match(/^(.+?)\s*\((\d+)\s*\/\s*(\d+)\)\s*$/i);
    if (partMatch) {
      const baseQ = partMatch[1].trim().toLowerCase();
      const partNum = Number(partMatch[2]);
      const totalParts = Number(partMatch[3]);
      const targetSlotIdx = state.schedule.findIndex(s => {
        if (s.isSleep) return false;
        const t = (s.title || '').toLowerCase();
        return t.includes(baseQ) && (t.includes(`(${partNum}/${totalParts})`) || s.segmentIndex === partNum - 1);
      });

      if (targetSlotIdx >= 0) {
        const targetSlot = state.schedule[targetSlotIdx];
        archiveCompletedSlot(targetSlot);
        state.schedule.splice(targetSlotIdx, 1);

        const remainingParts = state.schedule.filter(s =>
          !s.isSleep && s.taskId && s.taskId === targetSlot.taskId
        );
        const isFinalPart = partNum >= totalParts || remainingParts.length === 0;

        if (isFinalPart && targetSlot.taskId) {
          const parentTask = state.tasks.find(t => t.id === targetSlot.taskId);
          if (parentTask) {
            parentTask.status = 'done';
            parentTask.deferredAfterOthers = false;
          }
          otherTasksCompletedSinceMiss += 1;
        }

        saveState(true);
        syncCompletedSlotsToGCalIfConnected();
        renderProfileHub();
        renderScheduleLedger();
        pushAllToCloud();
        appendBubble(
          feedId,
          isFinalPart
            ? `Marked "${targetSlot.title}" as done — all ${totalParts} parts complete.`
            : `Marked "${targetSlot.title}" as done; keeping remaining part(s) pending.`,
          'left'
        );
        return;
      }
    }

    const matched = state.tasks.filter(t => t.status === 'pending' && t.title.toLowerCase().includes(query));
    const matchedIds = new Set(matched.map(m => m.id));
    const matchedSlots = state.schedule.filter(s => matchedIds.has(s.taskId));
    for (const s of matchedSlots) archiveCompletedSlot(s);

    const targetDates = new Set(matchedSlots.map(s => s.date));
    matched.forEach(t => { t.status = 'done'; t.deferredAfterOthers = false; });
    state.schedule = state.schedule.filter(s => !matchedIds.has(s.taskId));
    otherTasksCompletedSinceMiss += matched.length;

    if (matched.length === 1) {
      pendingActualTaskId = matched[0].id;
      appendBubble(feedId, `How long did "${matched[0].title}" actually take? (reply e.g. "40m" or "later")`, 'left');
    }

    saveState(true);
    syncCompletedSlotsToGCalIfConnected();
    generateSchedule({ targetDatesSet: targetDates.size ? targetDates : new Set([localDateISO(0)]), preserveExisting: true });
    renderProfileHub();
    appendBubble(
      feedId,
      matched.length
        ? `Marked "${matched.map(m => m.title).join(', ')}" as done and regenerated that day's schedule.`
        : `No pending task matched "${doneMatch[1].trim()}".`,
      'left'
    );
    return;
    
  }

  if (pendingActualTaskId) {
    if (/later/i.test(trimmed)) {
      pendingActualTaskId = null;
      appendBubble(feedId, 'Okay, I will ask later.', 'left');
      return;
    }
    const mins = parseDurationMinutes(trimmed) || parseInt(trimmed.match(/\d+/)?.[0], 10);
    const task = state.tasks.find(t => t.id === pendingActualTaskId);
    if (task && mins > 0) {
      const prev = state.learning[task.keyword] || { avgRatio: 1, count: 0 };
      const count = prev.count + 1;
      state.learning[task.keyword] = {
        avgRatio: Number(((prev.avgRatio * prev.count + mins / task.estimatedMinutes) / count).toFixed(2)),
        count
      };
      saveState(true);
      pushAllToCloud();
      appendBubble(feedId, `Updated moving average for ${task.keyword}.`, 'left');
    }
    pendingActualTaskId = null;
    return;
  }

  const parts = trimmed.split(';').map(s => s.trim());

  if (isRecurring && /^sleep$/i.test(parts[0] || '')) {
    const sleepTokens = parseScheduleTokens(parts[1] || '');
    const sleepRange = parseTimeRangeToMinutes(parts[2] || '');
    if (!sleepRange) {
      appendBubble(feedId, 'Please provide Sleep time as HH:MM-HH:MM (e.g. Sleep; mon, tue; 03:30-10:30; no).', 'left');
      return;
    }
    const sleepSplit = parseSplittability(parts[3] || state.profile.sleepSplittability || 'no');
    const hoursStr = String(Math.round((sleepRange.minutes / 60) * 100) / 100);
    const overrides = state.profile.sleepOverridesByDay || (state.profile.sleepOverridesByDay = {});

    if (sleepTokens.days.size > 0) {
      for (const dayKey of sleepTokens.days) {
        overrides[dayKey] = {
          start: sleepRange.start,
          end: sleepRange.end,
          minutes: sleepRange.minutes,
          splittability: sleepSplit
        };
      }
    } else {
      state.profile.sleepStart = toHHMM(sleepRange.start);
      state.profile.sleepEnd = toHHMM(sleepRange.end);
      state.profile.sleepHours = hoursStr;
      state.profile.sleepSplittability = sleepSplit;
    }

    saveState(true);
    generateSchedule({ preserveExisting: true });
    renderProfileHub();
    const dayLabel = sleepTokens.days.size ? Array.from(sleepTokens.days).join(', ') : 'default';
    appendBubble(
      feedId,
      `Updated Sleep (${dayLabel}): ${toHHMM(sleepRange.start)}–${toHHMM(sleepRange.end)} (${sleepRange.minutes}m, split: ${sleepSplit}).`,
      'left'
    );
    return;
  }

  const range = parseTimeRangeToMinutes(parts[1] || trimmed);
  const whenTokens = parseScheduleTokens(parts[0] || '');
  const looksLikeUnavailable =
    parts.length >= 2 &&
    !parseRelativeAnchor(parts[1] || '') &&
    Boolean(range) &&
    (whenTokens.dates.size > 0 || whenTokens.days.size > 0) &&
    !/\b(study|read|essay|report|lab|code|gym|email|revise|call|meeting|meet|exemplar|phy|chem|bio|histo|eco|pol|geo|ger|eng|math|it|walk)\b/i.test(parts[0] || '');

  if (looksLikeUnavailable) {
    state.profile.unavailable.push({
      days: Array.from(whenTokens.days),
      dates: Array.from(whenTokens.dates),
      start: range.start,
      end: range.end,
      label: trimmed
    });
    saveState(true);
    generateSchedule({ preserveExisting: false });
    appendBubble(feedId, `Saved unavailable time (${range.minutes}m) for ${parts[0]}.`, 'left');
    return;
  }

  const title = (parts[0] || '').trim();
  if (!title || title === '-' || title === '–') {
    appendBubble(feedId, 'Please include a task name before the first semicolon.', 'left');
    return;
  }

  const part1Rel = parseRelativeAnchor(parts[1] || '');
  const part2Rel = parseRelativeAnchor(parts[2] || '');
  const relativeAnchor = part1Rel || part2Rel || null;

  const part1IsTimeSlot = isExplicitTimeRangeToken(parts[1] || '');
  const part1IsDurationOnly = Boolean(parseDurationMinutes(parts[1] || '')) && !parseScheduleTokens(parts[1] || '').dates.size && !parseScheduleTokens(parts[1] || '').days.size;

  const taskWhen = (part1IsTimeSlot || part1Rel || part1IsDurationOnly)
    ? { dates: new Set([localDateISO(0)]), days: new Set(), isAll: false }
    : parseScheduleTokens(parts[1] || '');

  const timeSlotRaw = part1IsTimeSlot ? parts[1] : (part2Rel ? '' : (parts[2] || ''));
  const parsedRanges = parseTimeRangesToMinutes(timeSlotRaw);
  const preferredRange = parseTimeRangeToMinutes(timeSlotRaw);

  const lastPart = (parts[parts.length - 1] || '').trim().toLowerCase();
  const hasExplicitSplitAtEnd = ['yes', 'y', 'true', 'no', 'n', 'false', 'maybe'].includes(lastPart);
  const splittability = hasExplicitSplitAtEnd
    ? parseSplittability(lastPart)
    : parseSplittability(parts[4]);

  let rawDeadlinePart = null;
  const endIdx = hasExplicitSplitAtEnd ? parts.length - 1 : parts.length;
  if (parts.length >= 4 && !(parts.length === 4 && hasExplicitSplitAtEnd)) {
    const candidateDeadline = parts.slice(3, endIdx).join(';').trim();
    rawDeadlinePart = candidateDeadline || null;
  }
  if (!rawDeadlinePart && !preferredRange && isDateOrDeadlineToken(parts[2] || '')) {
    rawDeadlinePart = (parts[2] || '').trim();
  }

  const deadlineMeta = parseDeadlineValue(rawDeadlinePart);
  const deadline = deadlineMeta ? deadlineMeta.raw : null;

  const isCadenceTask = Boolean(deadlineMeta?.cadence);
  const explicitDuration =
    parseDurationMinutes(parts[1] || '') ||
    parseDurationMinutes(parts[2] || '') ||
    (!isCadenceTask ? parseDurationMinutes(rawDeadlinePart || '') : null) ||
    null;
  const keywordMatch = title.toLowerCase().match(
    /\b(email|mail|reply|call|meeting|meet|phy|chem|bio|histo|eco|pol|geo|ger|eng|math|it|study|read|essay|report|lab|code|debug|gym|workout|clean|revise|walk)\b/
  );
  const keyword = keywordMatch ? keywordMatch[0] : 'general';
  const ratio = state.learning[keyword]?.avgRatio || 1;

  let learnedEst;
  if (explicitDuration) {
    learnedEst = Math.round(explicitDuration * ratio);
  } else if (parsedRanges.length > 1 && splittability === 'yes') {
    learnedEst = parsedRanges.reduce((sum, r) => sum + r.minutes, 0);
  } else if (preferredRange) {
    learnedEst = preferredRange.minutes;
  } else {
    learnedEst = Math.round((KEYWORD_PRESETS[keyword] || 30) * ratio);
  }

  const pinnedDates = new Set(taskWhen.dates);
  if (isCadenceTask && Array.isArray(deadlineMeta.dates)) {
    const horizonMax = localDateISO(13);
    for (const d of deadlineMeta.dates) {
      if (d <= horizonMax) pinnedDates.add(d);
    }
  } else if (deadlineMeta?.date && !isRecurring) {
    pinnedDates.add(deadlineMeta.date);
  }

  const newDays = Array.from(taskWhen.days);
  const daysOverlap = (a, b) => {
    const aHas = Array.isArray(a) && a.length > 0;
    const bHas = Array.isArray(b) && b.length > 0;
    if (!aHas && !bHas) return true;
    if (!aHas || !bHas) return false;
    return a.some(d => b.includes(d));
  };

  const existingMatches = state.tasks.filter(t => {
    if (t.title.toLowerCase() !== title.toLowerCase()) return false;
    if (Boolean(t.isRecurring) !== Boolean(isRecurring)) return false;
    if (!isRecurring) return true;
    return daysOverlap(t.targetDays, newDays);
  });
  const existingTask = existingMatches[0] || null;
  const removedIds = new Set(existingMatches.map(t => t.id));

  const taskId = existingTask ? existingTask.id : crypto.randomUUID();
  state.clearedTaskIds = state.clearedTaskIds.filter(id => id !== taskId && !removedIds.has(id));
  if (isRecurring) {
    const titlePrefix = `${title.toLowerCase()}::`;
    state.clearedRecurringKeys = state.clearedRecurringKeys.filter(k => !k.startsWith(titlePrefix));
  }
  state.tasks = state.tasks.filter(t => !removedIds.has(t.id));
  state.schedule = state.schedule.filter(s => !removedIds.has(s.taskId));

  const expandedEverydayDates = (() => {
    if (isRecurring || isCadenceTask || !newDays.length || deadlineMeta?.date) return Array.from(pinnedDates);
    const out = new Set(pinnedDates);
    for (let i = 0; i < 14; i++) {
      const iso = localDateISO(i);
      const dow = dayKeys[new Date(`${iso}T00:00:00`).getDay()];
      if (newDays.includes(dow)) out.add(iso);
    }
    return Array.from(out);
  })();

  const task = {
    id: taskId,
    title,
    isRecurring: Boolean(isRecurring),
    targetDates: isRecurring ? [] : expandedEverydayDates,
    targetDays: newDays,
    preferredStart: preferredRange ? preferredRange.start : null,
    preferredEnd: preferredRange ? preferredRange.end : null,
    preferredRanges: parsedRanges.length ? parsedRanges : [],
    relativeAnchor,
    deadlineMeta,
    cadenceSlotsPerDay: deadlineMeta?.slotsPerDay || 1,
    splittability,
    deferredAfterOthers: false,
    keyword,
    importance: /urgent|high|important/i.test(trimmed) ? 5 : 3,
    difficulty: /hard|difficult/i.test(trimmed) ? 5 : 3,
    estimatedMinutes: learnedEst,
    deadline,
    skipCount: 0,
    status: 'pending'
  };

  if (!keywordMatch && !explicitDuration && !preferredRange && !isRecurring) {
    appendBubble(feedId, `No keyword preset for "${title}" — using ${learnedEst}m default. Reply with a duration to adjust.`, 'left');
  }

  if (!bypassUnavailable && preferredRange) {
    const checkDate = expandedEverydayDates[0] || Array.from(pinnedDates)[0] || localDateISO(0);
    if (isUnavailableSlot(checkDate, preferredRange.start, preferredRange.end)) {
      pendingUnavailableOverride = { text, isRecurring, feedId };
      appendBubble(
        feedId,
        `Heads up: ${toHHMM(preferredRange.start)}–${toHHMM(preferredRange.end)} on ${checkDate} is marked unavailable. Add "${title}" anyway? (yes/no)`,
        'left'
      );
      return;
    }
  }

  state.tasks.push(task);
  saveState(true);
  generateSchedule({ preserveExisting: true });
  renderProfileHub();

  const placedSlots = state.schedule.filter(s => s.taskId === task.id);
  const totalPlacedMin = placedSlots.reduce((sum, s) => {
    const st = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
    const en = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
    return sum + Math.max(0, en - st);
  }, 0);
  const missedDeadline = placedSlots.some(s => s.deadlineMissed) || (deadline && totalPlacedMin < learnedEst);
  const note = missedDeadline
    ? ` (WARNING: only ${totalPlacedMin}/${learnedEst}m fit before ${deadline})`
    : '';
  const verb = existingTask ? 'Updated' : 'Added';
  const slotNote = preferredRange
    ? `, slot: ${toHHMM(preferredRange.start)}–${toHHMM(preferredRange.end)}`
    : (relativeAnchor ? `, ${relativeAnchor.relation} "${relativeAnchor.targetTitle}"` : '');
  const cadenceCount = deadlineMeta?.dates?.length || pinnedDates.size;
  const cadenceNote = deadlineMeta?.cadence
    ? ` across ${cadenceCount} date(s)`
    : '';
  appendBubble(feedId, `${verb} "${title}" (${learnedEst}m${slotNote}${cadenceNote}, split: ${splittability})${note}.`, 'left');
}

async function sendChat(channel) {
  const map = {
    setup: { input: 'setupChatInput', feed: 'setupChatFeed', recurring: true },
    recurring: { input: 'recurringChatInput', feed: 'recurringChatFeed', recurring: true },
    daily: { input: 'dailyChatInput', feed: 'dailyChatFeed', recurring: false },
    focus: { input: 'focusChatInput', feed: 'focusChatFeed', focus: true }
  };
  const cfg = map[channel];
  const input = document.getElementById(cfg.input);
  const raw = input.value.trim();
  if (!raw) return;
  input.value = '';
  appendBubble(cfg.feed, raw, 'right');

  if (cfg.focus) {
    const startMatch = raw.match(/^start\s+(.+)$/i);
    if (startMatch) {
      const target = startMatch[1].trim();
      const limitMin = parseDurationMinutes(raw) || 10;
      startUrlLimitTimer(target, limitMin);
      appendBubble(cfg.feed, `Started timer for ${target} (${limitMin}m limit).`, 'left');
      return;
    }
    const parts = raw.replace(/^mod-\s*/i, '').split(';').map(s => s.trim());
    const domain = (parts[0] || '').replace(/^https?:\/\//, '');
    const mins = parseDurationMinutes(parts[1] || '') || 10;
    if (domain) {
      state.focusSites.push({ domain, mode: /^mod-/i.test(raw) ? 'moderate' : 'blocked', maxMinutes: mins });
      saveState(true);
      pushAllToCloud();
      appendBubble(cfg.feed, `Saved ${domain} (${mins}m).`, 'left');
    }
    return;
  }

  const trailingRegen = /;\s*regenerate\s*$/i.test(raw);
  const precedingCommand = trailingRegen ? raw.replace(/;\s*regenerate\s*$/i, '').trim() : raw;

  try {
    if (precedingCommand) {
      await runTaskCommand(precedingCommand, cfg.recurring, cfg.feed);
    }
    if (trailingRegen) {
      state.shuffleSeed = (state.shuffleSeed || 1) + 1;
      state.pinnedStartByTaskDate = {};
      generateSchedule({ preserveExisting: false, shuffleFloating: true });
      appendBubble(cfg.feed, 'Regenerated and shuffled non-recurring tasks.', 'left');
    }
  } catch (err) {
    console.error('sendChat error:', err);
    appendBubble(cfg.feed, `Error: ${err?.message || 'something broke while running that command.'}`, 'left');
  }
}

function startUrlLimitTimer(url, limitMin) {
  if (focusTimer) clearInterval(focusTimer);
  siteElapsedSeconds = 0;
  focusTimer = setInterval(() => {
    siteElapsedSeconds += 1;
    if (siteElapsedSeconds === limitMin * 60) {
      showBanner(`You've used ${url} for ${limitMin} minutes — get back to work!`);
    }
  }, 1000);
}

/* PROFILE HUB */
function renderProfileHub() {
  const display = state.profile.name || state.user?.email?.split('@')[0] || 'there';
  document.getElementById('hubName').textContent = display;

  const rec = state.tasks.filter(t => t.status === 'pending' && t.isRecurring);
  const list = document.getElementById('hubRecurringList');
  list.innerHTML = rec.length
    ? rec.map(t => `<li>${t.title} — ${t.estimatedMinutes}m</li>`).join('')
    : '';
}

/* AUTO SLEEP SLOT PLACEMENT (supports up to 4h compromise/trimming) */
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
        return !overlapsDay(cand, candEnd) && !isUnavailableSlot(dateStr, cand, candEnd);
      }
      const part2End = candEnd - 24 * 60;
      const nextDate = addDaysISO(dateStr, 1);
      const nextDaySlots = slots.filter(s => s.date === nextDate && !s.isSleep);
      const okNext = !nextDaySlots.some(s => {
        const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
        return 0 < sStart && part2End > sStart;
      });
      return !overlapsDay(cand, 24 * 60)
        && !isUnavailableSlot(dateStr, cand, 24 * 60)
        && okNext
        && !isUnavailableSlot(nextDate, 0, part2End);
    };

    const pinnedSleep = state.pinnedSleepByDate?.[dateStr];
    let chosenStart = pinnedSleep ? pinnedSleep.startMin : preferredStart;
    let chosenDur = pinnedSleep ? Math.max(60, pinnedSleep.durationMin || sleepDur) : sleepDur;

    if (pinnedSleep) {
      delete state.pinnedSleepByDate[dateStr];
      if (!pinnedSleep.noTrim && !canFitAt(chosenStart, chosenDur)) {
        const minSleepDur = Math.max(180, chosenDur - MAX_SLEEP_OVERRIDE_MIN);
        for (let d = chosenDur - 10; d >= minSleepDur; d -= 10) {
          if (canFitAt(chosenStart, d)) {
            chosenDur = d;
            break;
          }
        }
      }
    } else {
      // If any task overlaps or pushes into the sleep window, start Sleep right after the latest blocking task ends
      const blockingSlots = daySlots.filter(s => {
        const sStart = typeof s.startMin === 'number' ? s.startMin : toMin(s.start);
        const sEnd = typeof s.endMin === 'number' ? s.endMin : toMin(s.end);
        return preferredStart < sEnd && preferredEnd > sStart;
      });
      if (blockingSlots.length) {
        const latestEnd = Math.max(
          ...blockingSlots.map(s => (typeof s.endMin === 'number' ? s.endMin : toMin(s.end)))
        ) % (24 * 60);
        if (canFitAt(latestEnd, sleepDur)) {
          chosenStart = latestEnd;
        }
      }
    }

    if (!canFitAt(chosenStart, chosenDur)) {
      const candidates = [];
      for (let offset = 10; offset <= 60; offset += 10) {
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
        // Prefer keeping full sleepDur on a later start before trimming
        for (let offset = 70; offset <= 180; offset += 10) {
          const cand = (preferredStart + offset) % (24 * 60);
          if (canFitAt(cand, sleepDur)) {
            chosenStart = cand;
            shifted = true;
            break;
          }
        }
      }
      if (!shifted) {
        // Prefer keeping full sleepDur on a later start before trimming
        for (let offset = 70; offset <= 180; offset += 10) {
          const cand = (preferredStart + offset) % (24 * 60);
          if (canFitAt(cand, sleepDur)) {
            chosenStart = cand;
            shifted = true;
            break;
          }
        }
      }
      if (!shifted) {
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
      if (!shifted || chosenDur < 60) continue;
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

function getSplitDurations(task, maxChunkMin = 60) {
  const dur = Math.max(10, Number(task.estimatedMinutes) || 30);
  if (task.splittability !== 'yes' || dur <= maxChunkMin) return [dur];
  const parts = Math.ceil(dur / maxChunkMin);
  const base = Math.floor(dur / parts / 10) * 10 || 10;
  const chunks = Array(parts).fill(base);
  let remainder = dur - base * parts;
  let i = 0;
  while (remainder > 0) {
    chunks[i % parts] += 10;
    remainder -= 10;
    i += 1;
  }
  return chunks.filter(Boolean);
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
    const horizonMax = localDateISO(13);
    const candidateDates = task.deadlineMeta?.cadence
      ? (task.deadlineMeta.dates || []).filter(d => d >= todayISO && d <= horizonMax)
      : enumerateDatesInclusive(todayISO, deadlineDate, 120);

    const filteredDates = targetDatesSet
      ? candidateDates.filter(d => targetDatesSet.has(d))
      : candidateDates;

    if (!filteredDates.length) return;

     const effMins = effectiveDeadlineMinutes(task);
    const dur = task.estimatedMinutes;
    const dayCeiling = d => (d === deadlineDate && effMins != null) ? effMins : 24 * 60;
    const overlapsSleepWindow = (d, startMin, endMin) => {
      if (isRecurringDoneOnDate('sleep', d)) return false;
      const win = getSleepWindowForDate(d);
      const wStart = win.start;
      const wEnd = win.end;
      if (wEnd <= 24 * 60) return startMin < wEnd && endMin > wStart;
      return (startMin < 24 * 60 && endMin > wStart) || (startMin < (wEnd - 24 * 60) && endMin > 0);
    };

    if (task.splittability === 'yes' && dur >= 90 && !task.relativeAnchor) {
      const chunks = getSplitDurations(task, 60);
      if (chunks.length > 1) {
        const orderedDates = filteredDates.slice().sort((a, b) => a.localeCompare(b));
        let placedCount = 0;
        for (let idx = 0; idx < chunks.length; idx++) {
          const chunkDur = chunks[idx];
          let placed = false;
          for (const d of orderedDates) {
            const ceil = Math.min(activeSpan[1] - freeBufferMin, dayCeiling(d));
            const floor = d === todayISO ? Math.max(activeSpan[0], nowFloor) : activeSpan[0];
            for (let probe = floor; probe + chunkDur <= ceil; probe += 10) {
              const probeEnd = probe + chunkDur;
              if (
                !isUnavailableSlot(d, probe, probeEnd) &&
                !overlapsExisting(d, probe, probeEnd) &&
                !overlapsSleepWindow(d, probe, probeEnd)
              ) {
                pushSlot(task, d, probe, probeEnd, false, false, idx, `(${idx + 1}/${chunks.length})`);
                placed = true;
                placedCount += 1;
                break;
              }
            }
            if (placed) break;
          }
        }
        if (placedCount === chunks.length) return;
        for (let i = slots.length - 1; i >= 0; i--) {
          if (slots[i].taskId === task.id) slots.splice(i, 1);
        }
        for (const k of Array.from(placedTaskDates)) {
          if (k.startsWith(`${task.id}::`)) placedTaskDates.delete(k);
        }
      }
    }

    if (task.relativeAnchor && !task.deferredAfterOthers) {
      for (const d of filteredDates) {
        const anchorSlot = findAnchorSlotOnDate(d, task.relativeAnchor.targetTitle, task.relativeAnchor.relation);
        if (!anchorSlot) continue;
        const targetDate = anchorSlot.date || d;
        const ceiling = (targetDate === deadlineDate && effMins != null)
          ? Math.min(anchorSlot.start, effMins)
          : anchorSlot.start;
        if (task.relativeAnchor.relation === 'before') {
          const spanStart = getActiveDaySpan()[0];
          const found = findLatestSlotBefore(targetDate, spanStart, dur, ceiling)
            || findLatestSlotBefore(targetDate, 0, dur, ceiling);
          if (found) {
            pushSlot(task, targetDate, found.start, found.end, false, false);
            return;
          }
        } else if (task.relativeAnchor.relation === 'after') {
          const limit = (targetDate === deadlineDate && effMins != null) ? effMins : 24 * 60;
          const minAfter = anchorSlot.end + 30;
          const found = findEarliestSlotInRange(targetDate, minAfter, dur, limit, false)
            || findEarliestSlotInRange(targetDate, anchorSlot.end + 10, dur, limit, false);
          if (found) {
            pushSlot(task, targetDate, found.start, found.end, false, false);
            return;
          }
        }
      }
    }

    
    const findFreeOutsideSleep = (d, searchStart, ceil) => {
      const floor = d === todayISO ? Math.max(searchStart, nowFloor) : searchStart;
      let probe = floor;
      while (probe + dur <= ceil) {
        const probeEnd = probe + dur;
        if (
          !isUnavailableSlot(d, probe, probeEnd) &&
          !overlapsExisting(d, probe, probeEnd) &&
          !overlapsSleepWindow(d, probe, probeEnd)
        ) {
          return { start: probe, end: probeEnd };
        }
        probe += 10;
      }
      return null;
    };

    // If explicitly targeted by regenerate- taskName, jump start cursor using shuffleSeed
    const jumpOffset = (reshuffleTaskIds && reshuffleTaskIds.has(task.id))
      ? ((state.shuffleSeed || 1) * 70) % 480
      : 0;

    const minutesOnDate = d => slots
      .filter(s => s.date === d && !s.isSleep && !s.isBreak)
      .reduce((sum, s) => sum + ((s.endMin ?? toMin(s.end)) - (s.startMin ?? toMin(s.start))), 0);

    const spreadDates = filteredDates.slice().sort((a, b) => {
      const diff = minutesOnDate(a) - minutesOnDate(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    // Pass 1: Spread across available days within normal ceiling + buffer (outside sleep)
    for (const d of spreadDates) {
      const ceil = Math.min(activeSpan[1] - freeBufferMin, dayCeiling(d));
      const startFrom = activeSpan[0] + jumpOffset;
      const found = findFreeOutsideSleep(d, startFrom, ceil)
        || findFreeOutsideSleep(d, activeSpan[0], ceil);
      if (found) {
        pushSlot(task, d, found.start, found.end, false, false);
        return;
      }
    }

    // Pass 2: No room under normal buffers -> relax buffer & use full activeSpan
    for (const d of spreadDates) {
      const ceil = Math.max(activeSpan[1], dayCeiling(d));
      const found = findEarliestSlotInRange(d, activeSpan[0], dur, ceil, true)
        || findEarliestSlotInRange(d, 0, dur, 24 * 60, true);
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
    if (task.deadlineMeta?.cadence && Array.isArray(task.deadlineMeta.dates)) {
      if (!task.deadlineMeta.dates.includes(dateStr)) return true;
    }

    const todayFloor = dateStr === todayISO ? nowFloor : 0;

    if (task.splittability === 'yes' && Array.isArray(task.preferredRanges) && task.preferredRanges.length > 1) {
      return placeInExplicitRanges(task, dateStr, task.preferredRanges);
    }

    if (task.splittability === 'yes' && !task.isRecurring && !task.relativeAnchor && (task.estimatedMinutes || 0) >= 90) {
      const chunks = getSplitDurations(task, 60);
      if (chunks.length > 1) {
        let cursor = Math.max(cursorsByDate.get(dateStr) ?? baseCursor, todayFloor);
        const placedChunks = [];
        const overlapsSleepWindow = (d, startMin, endMin) => {
          if (isRecurringDoneOnDate('sleep', d)) return false;
          const win = getSleepWindowForDate(d);
          const wStart = win.start;
          const wEnd = win.end;
          if (wEnd <= 24 * 60) return startMin < wEnd && endMin > wStart;
          return (startMin < 24 * 60 && endMin > wStart) || (startMin < (wEnd - 24 * 60) && endMin > 0);
        };
        for (const chunkDur of chunks) {
          while (
            cursor + chunkDur <= activeSpan[1] - freeBufferMin &&
            (isUnavailableSlot(dateStr, cursor, cursor + chunkDur) ||
              overlapsExisting(dateStr, cursor, cursor + chunkDur) ||
              overlapsSleepWindow(dateStr, cursor, cursor + chunkDur))
          ) {
            cursor += 10;
          }
          if (cursor + chunkDur > activeSpan[1] - freeBufferMin) break;
          placedChunks.push({ start: cursor, end: cursor + chunkDur });
          cursor += chunkDur + 10;
        }
        if (placedChunks.length === chunks.length) {
          placedChunks.forEach((seg, idx) => {
            pushSlot(task, dateStr, seg.start, seg.end, false, false, idx, `(${idx + 1}/${placedChunks.length})`);
          });
          cursorsByDate.set(dateStr, cursor);
          return true;
        }
      }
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
          const minAfter = anchorSlot.end + 30;
          let cursor = Math.max(cursorsByDate.get(dateStr) ?? baseCursor, minAfter, targetDate === todayISO ? nowFloor : 0);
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
        }else if (task.relativeAnchor.relation === 'before') {
          const found = findLatestSlotBefore(targetDate, 0, dur, anchorSlot.start);
          if (found) {
            pushSlot(task, targetDate, found.start, found.end, false, Boolean(task.isRecurring));
            return true;
          }
        }
      }
    }

    const overlapsSleepWindow = (d, startMin, endMin) => {
      if (isRecurringDoneOnDate('sleep', d)) return false;
      const win = getSleepWindowForDate(d);
      const wStart = win.start;
      const wEnd = win.end;
      if (wEnd <= 24 * 60) return startMin < wEnd && endMin > wStart;
      return (startMin < 24 * 60 && endMin > wStart) || (startMin < (wEnd - 24 * 60) && endMin > 0);
    };

    const tryFindSlot = (startFrom, ceiling, respectSleep) => {
      let probe = Math.max(startFrom, todayFloor);
      while (probe + task.estimatedMinutes <= ceiling) {
        const endProbe = probe + task.estimatedMinutes;
        if (
          !isUnavailableSlot(dateStr, probe, endProbe) &&
          !overlapsExisting(dateStr, probe, endProbe) &&
          (!respectSleep || !overlapsSleepWindow(dateStr, probe, endProbe))
        ) {
          return { start: probe, end: endProbe };
        }
        probe += 10;
      }
      return null;
    };

    const jumpOffset = (reshuffleTaskIds && reshuffleTaskIds.has(task.id))
      ? ((state.shuffleSeed || 1) * 80) % 480
      : 0;

    const slot =
      tryFindSlot((cursorsByDate.get(dateStr) ?? baseCursor) + jumpOffset, activeSpan[1] - freeBufferMin, true) ||
      tryFindSlot(activeSpan[0], activeSpan[1] - freeBufferMin, true) ||
      tryFindSlot(activeSpan[0], activeSpan[1], true) ||
      tryFindSlot(0, 24 * 60, true);

    if (!slot) return false;

    pushSlot(task, dateStr, slot.start, slot.end, false, Boolean(task.isRecurring));
    cursorsByDate.set(dateStr, slot.end + 10);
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
      if (taskObj?.isRecurring || taskObj?.relativeAnchor) continue;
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
    const cadenceSet = t.deadlineMeta?.cadence && Array.isArray(t.deadlineMeta.dates)
      ? new Set(t.deadlineMeta.dates)
      : null;
    for (const d of horizonDates) {
      if (cadenceSet && !cadenceSet.has(d)) continue;
      const dowKey = dayKeys[new Date(`${d}T00:00:00`).getDay()];
      const dayAllowed = !t.targetDays?.length || t.targetDays.includes(dowKey);
      if (!dayAllowed) continue;
      const ok = placeOnDate(t, d, false, Boolean(t.relativeAnchor));
      if (!ok && t.relativeAnchor) deferredRelatives.push({ task: t, date: d });
    }
  }

  // 5. Other pinned tasks
  for (const t of pinnedTasks) {
    const allowedDates = t.deadlineMeta?.cadence && Array.isArray(t.deadlineMeta.dates)
      ? new Set(t.deadlineMeta.dates)
      : null;
    for (const d of t.targetDates) {
      if (targetDatesSet && !targetDatesSet.has(d)) continue;
      if (allowedDates && !allowedDates.has(d)) continue;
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

  const withBreaks = slots
    .filter(s => !s.isSleep && !s.isBreak)
    .sort((a, b) => (a.date === b.date ? (a.startMin ?? toMin(a.start)) - (b.startMin ?? toMin(b.start)) : a.date.localeCompare(b.date)));

  const sleepOnlySlots = slots.filter(s => s.isSleep);
  slots.length = 0;
  slots.push(...withBreaks, ...sleepOnlySlots);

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
      const metaEntry = p.extra_free_hours.find(b => b && b.__schedlo_meta);
      if (metaEntry) {
        if (metaEntry.completedRecurringByDate) state.completedRecurringByDate = metaEntry.completedRecurringByDate;
        if (Array.isArray(metaEntry.clearedRecurringKeys) && !state.clearedRecurringKeys.length) {
          state.clearedRecurringKeys = metaEntry.clearedRecurringKeys;
        }
        if (metaEntry.pinnedStartByTaskDate) state.pinnedStartByTaskDate = metaEntry.pinnedStartByTaskDate;
      }
      const cleanBlocks = p.extra_free_hours.filter(b => !b || !b.__schedlo_meta);
      state.profile.freeBlocks = cleanBlocks;
      const totalMins = cleanBlocks.reduce((sum, b) => sum + (Number(b.minutes) || 0), 0);
      if (totalMins > 0) state.profile.freeHours = String(Math.round((totalMins / 60) * 10) / 10);
    }
    if (state.profile.name) state.profile.setupComplete = true;
  }

  const clearedSet = new Set(state.clearedTaskIds || []);
  const clearedRecKeys = new Set(state.clearedRecurringKeys || []);

  if (!tasksRes.error) {
    const cloudTasks = (tasksRes.data || [])
      .filter(t => {
        if (clearedSet.has(t.id)) return false;
        if (t.is_recurring) {
          const days = Array.isArray(t.target_days) ? t.target_days.slice().sort().join(',') : '';
          const rKey = `${(t.title || '').toLowerCase()}::${days}`;
          if (clearedRecKeys.has(rKey)) return false;
        }
        return true;
      })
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
  const extraFreePayload = [
    ...(Array.isArray(state.profile.freeBlocks) && state.profile.freeBlocks.length
      ? state.profile.freeBlocks
      : (!Number.isNaN(freeNum) && freeNum > 0 ? [{ hours: freeNum, minutes: Math.round(freeNum * 60) }] : [])),
    {
      __schedlo_meta: true,
      completedRecurringByDate: state.completedRecurringByDate || {},
      clearedRecurringKeys: state.clearedRecurringKeys || [],
      pinnedStartByTaskDate: state.pinnedStartByTaskDate || {}
    }
  ];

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
