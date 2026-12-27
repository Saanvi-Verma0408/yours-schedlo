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
  shuffleSeed: 1,
  lastLocalMutationAt: 0
};

if (!state.gcalSyncMap || typeof state.gcalSyncMap !== 'object') state.gcalSyncMap = {};
if (!Array.isArray(state.completedGCalSlots)) state.completedGCalSlots = [];
if (!state.completedRecurringByDate || typeof state.completedRecurringByDate !== 'object') state.completedRecurringByDate = {};
if (!Array.isArray(state.clearedTaskIds)) state.clearedTaskIds = [];
if (!Array.isArray(state.clearedRecurringKeys)) state.clearedRecurringKeys = [];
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

/* CADENCE DEADLINES: e.g. "1, 1month, year" | "2, 1 week, month" | "1, 2day, month" | "1, 2hour, day" */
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
  const parts = clean.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length !== 3) return null;

  const count = Number(parts[0]);
  if (!Number.isFinite(count) || count < 1 || count > 50) return null;

  const stepMatch = parts[1].match(/^(\d+)?\s*([a-zA-Z]+)$/);
  if (!stepMatch) return null;
  const stepNum = Math.max(1, Number(stepMatch[1] || 1));
  const intervalUnit = normalizeCadenceUnit(stepMatch[2]);
  const scopeUnit = normalizeCadenceUnit(parts[2]);

  if (!intervalUnit || !scopeUnit) return null;
  return { raw: clean, count: Math.floor(count), stepNum, intervalUnit, scopeUnit };
}

function expandCadenceDates(cadence, startDateStr = localDateISO(0)) {
  if (!cadence) return { dates: [], slotsPerDay: 1 };
  const start = new Date(`${startDateStr}T00:00:00`);
  const year = start.getFullYear();
  const month = start.getMonth();
  const day = start.getDate();

  let end = new Date(start);
  if (cadence.scopeUnit === 'day') {
    end = new Date(year, month, day);
  } else if (cadence.scopeUnit === 'week') {
    const daysToEndOfWeek = 6 - start.getDay();
    end = new Date(year, month, day + daysToEndOfWeek);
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
        const offset = c * Math.max(1, Math.floor(7 / cadence.count));
        addDate(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + offset));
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

function runTaskCommand(text, isRecurring, feedId) {
  const trimmed = text.trim();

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
        const rKey = `${r.title.toLowerCase()}::${(r.targetDays || []).slice().sort().join(',')}`;
        if (!state.clearedRecurringKeys.includes(rKey)) state.clearedRecurringKeys.push(rKey);
      }
      state.tasks = state.tasks.filter(t => !t.isRecurring);
      state.schedule = state.schedule.filter(s => !removedIds.has(s.taskId) && !s.isRecurringAnchor);
      state.completedRecurringByDate = {};
      saveState(true);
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
      for (const t of state.tasks) {
        if (!state.clearedTaskIds.includes(t.id)) state.clearedTaskIds.push(t.id);
      }
      state.tasks = [];
      state.schedule = [];
      state.gcalSyncMap = {};
      state.completedGCalSlots = [];
      state.completedRecurringByDate = {};
      saveState(true);
      renderProfileHub();
      renderScheduleLedger();
      deleteAllCloudTasksAndSlots();
      appendBubble(feedId, 'Cleared all tasks, schedule slots, and calendar sync mappings.', 'left');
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
    saveState(true);
    renderProfileHub();
    renderScheduleLedger();
    deleteAllCloudTasksAndSlots();
    appendBubble(feedId, 'Cleared tasks, schedule slots, and calendar sync mappings.', 'left');
    return;
  }

  const regenMatch = trimmed.match(/^regenerate(?:\s*-\s*(.+))?$/i);
  if (regenMatch) {
    const rawArg = (regenMatch[1] || '').trim();
    const dayDates = rawArg ? resolveDayTokensToDates(rawArg) : null;
    state.shuffleSeed = (state.shuffleSeed || 1) + 1;
    generateSchedule({ targetDatesSet: dayDates, preserveExisting: false, shuffleFloating: true });
    appendBubble(feedId, `Regenerated and shuffled non-recurring tasks for ${rawArg || 'all days'}.`, 'left');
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
      const chosenDate = targetDates ? Array.from(targetDates)[0] : localDateISO(0);
      const matchedIds = new Set(matchedRecurring.map(m => m.id));
      const matchedSlots = state.schedule.filter(s => matchedIds.has(s.taskId) && (!targetDates || targetDates.has(s.date)));

      for (const s of matchedSlots) archiveCompletedSlot(s);
      for (const rTask of matchedRecurring) markRecurringDoneOnDate(rTask.title, chosenDate);

      state.schedule = state.schedule.filter(s => !matchedSlots.includes(s));
      saveState(true);
      syncCompletedSlotsToGCalIfConnected();
      renderProfileHub();
      renderScheduleLedger();
      pushAllToCloud();
      appendBubble(
        feedId,
        `Marked recurring "${matchedRecurring.map(m => m.title).join(', ')}" as done for ${chosenDate} (synced with Google Calendar on update).`,
        'left'
      );
      return;
    }

    const matched = state.tasks.filter(t => t.status === 'pending' && t.title.toLowerCase().includes(query));
    const matchedIds = new Set(matched.map(m => m.id));
    const matchedSlots = state.schedule.filter(s => matchedIds.has(s.taskId));
    for (const s of matchedSlots) archiveCompletedSlot(s);

    const targetDates = new Set(matchedSlots.map(s => s.date));
    matched.forEach(t => { t.status = 'done'; t.deferredAfterOthers = false; });
    state.schedule = state.schedule.filter(s => !matchedIds.has(s.taskId));
    otherTasksCompletedSinceMiss += matched.length;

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
