import { randomUUID } from 'crypto';

export type DaemonPowerAction = 'start' | 'stop';
export type PowerEventSource = 'schedule' | 'manual';
export type WorkerScheduleMode = 'off' | 'daily' | 'weekly' | 'date_range';

export interface PowerEventRow {
  id: string;
  action: DaemonPowerAction;
  source: PowerEventSource;
  note: string | null;
  created_at: string | Date;
}

export interface WorkerScheduleConfig {
  enabled: boolean;
  mode: WorkerScheduleMode;
  timezone: string;
  startTime: string;
  stopTime: string;
  daysOfWeek: number[];
  rangeStartDate: string | null;
  rangeEndDate: string | null;
  rangeAllDay: boolean;
  updatedAt: string;
}

export interface WorkerScheduleInput {
  enabled?: boolean;
  mode?: WorkerScheduleMode;
  timezone?: string;
  startTime?: string;
  stopTime?: string;
  daysOfWeek?: number[];
  rangeStartDate?: string | null;
  rangeEndDate?: string | null;
  rangeAllDay?: boolean;
}

export interface WorkerQuotaSnapshot {
  dbConfigured: boolean;
  tokenConfigured: boolean;
  daemonName: string;
  region: string;
  currentState: 'running' | 'stopped' | 'standby' | 'unknown';
  memoryGb: number;
  monthlyQuotaHours: number;
  dailyRoutineHours: number;
  usedThisMonthHours: number;
  remainingTotalHours: number;
  remainingRoutineHours: number;
  extraTestingHoursLeft: number;
  extraTestingHoursOverrun: number;
  monthStartUtc: string;
  monthEndUtc: string;
  schedule: {
    enabled: boolean;
    mode: WorkerScheduleMode;
    startIst: string;
    stopIst: string;
    startTime: string;
    stopTime: string;
    daysOfWeek: number[];
    rangeStartDate: string | null;
    rangeEndDate: string | null;
    rangeAllDay: boolean;
    timezone: string;
    jitterMinutes: number;
    updatedAt: string;
  };
  recentEvents: Array<{
    id: string;
    action: DaemonPowerAction;
    source: PowerEventSource;
    note: string | null;
    createdAt: string;
  }>;
}

export type QueryFn = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const DEFAULT_DAEMON_NAME = 'baileys-worker';
export const DEFAULT_DAEMON_REGION = 'iad1';
export const DEFAULT_MONTHLY_QUOTA_HOURS = 420;
export const DEFAULT_MEMORY_GB = 1;
export const DEFAULT_ROUTINE_START_HOUR_IST = 9;
export const DEFAULT_ROUTINE_STOP_HOUR_IST = 21;
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function resolveWorkerEnv() {
  const token = process.env.VERCEL_TOKEN?.trim() || '';
  const projectId =
    process.env.VERCEL_WORKER_PROJECT_ID?.trim() ||
    process.env.VERCEL_PROJECT_ID?.trim() ||
    'prj_106hN0BIAjzi7ceV2Ih6bqV0m9Af';
  const teamId =
    process.env.VERCEL_WORKER_TEAM_ID?.trim() ||
    process.env.VERCEL_TEAM_ID?.trim() ||
    'team_1Vib9s2BGyfRVtE1MkFIbFwT';
  const daemonName = process.env.VERCEL_DAEMON_NAME?.trim() || DEFAULT_DAEMON_NAME;
  const region = process.env.VERCEL_DAEMON_REGION?.trim() || DEFAULT_DAEMON_REGION;
  const memoryGb = Math.max(1, Number(process.env.WORKER_MEMORY_GB || DEFAULT_MEMORY_GB) || DEFAULT_MEMORY_GB);
  const monthlyQuotaHours = Math.max(
    1,
    Number(process.env.WORKER_MONTHLY_QUOTA_HOURS || DEFAULT_MONTHLY_QUOTA_HOURS) || DEFAULT_MONTHLY_QUOTA_HOURS,
  );
  const startHourIst = Math.min(
    23,
    Math.max(0, Number(process.env.WORKER_ROUTINE_START_HOUR_IST || DEFAULT_ROUTINE_START_HOUR_IST)),
  );
  const stopHourIst = Math.min(
    24,
    Math.max(startHourIst + 1, Number(process.env.WORKER_ROUTINE_STOP_HOUR_IST || DEFAULT_ROUTINE_STOP_HOUR_IST)),
  );
  return { token, projectId, teamId, daemonName, region, memoryGb, monthlyQuotaHours, startHourIst, stopHourIst };
}

export function buildDefaultScheduleConfig(): WorkerScheduleConfig {
  const cfg = resolveWorkerEnv();
  const stopHour = cfg.stopHourIst >= 24 ? 23 : cfg.stopHourIst;
  const stopMin = cfg.stopHourIst >= 24 ? 59 : 0;
  return {
    enabled: true,
    mode: 'daily',
    timezone: DEFAULT_TIMEZONE,
    startTime: `${String(cfg.startHourIst).padStart(2, '0')}:00`,
    stopTime: `${String(stopHour).padStart(2, '0')}:${String(stopMin).padStart(2, '0')}`,
    daysOfWeek: [1, 2, 3, 4, 5],
    rangeStartDate: null,
    rangeEndDate: null,
    rangeAllDay: true,
    updatedAt: new Date(0).toISOString(),
  };
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseTimeToMinutes(hhmm: string): number {
  const match = TIME_RE.exec(hhmm.trim());
  if (!match) {
    throw new Error(`Invalid time "${hhmm}". Expected HH:MM (00:00–23:59).`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function validateScheduleInput(
  input: WorkerScheduleInput,
  base: WorkerScheduleConfig = buildDefaultScheduleConfig(),
): WorkerScheduleConfig {
  const mode = input.mode ?? base.mode;
  if (!['off', 'daily', 'weekly', 'date_range'].includes(mode)) {
    throw new Error(`Invalid schedule mode "${String(mode)}".`);
  }

  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : mode !== 'off' && base.enabled;
  const timezone = (input.timezone ?? base.timezone).trim() || DEFAULT_TIMEZONE;
  if (!isValidTimezone(timezone)) {
    throw new Error(`Invalid IANA timezone "${timezone}".`);
  }

  const startTime = (input.startTime ?? base.startTime).trim();
  const stopTime = (input.stopTime ?? base.stopTime).trim();
  parseTimeToMinutes(startTime);
  parseTimeToMinutes(stopTime);

  const rawDays = input.daysOfWeek ?? base.daysOfWeek;
  const daysOfWeek = Array.from(
    new Set(rawDays.map(d => Number(d)).filter(d => Number.isInteger(d) && d >= 0 && d <= 6)),
  ).sort((a, b) => a - b);

  if (mode === 'weekly' && enabled && daysOfWeek.length === 0) {
    throw new Error('Weekly schedule requires at least one day of the week.');
  }

  const rangeStartDate = input.rangeStartDate !== undefined ? input.rangeStartDate?.trim() || null : base.rangeStartDate;
  const rangeEndDate = input.rangeEndDate !== undefined ? input.rangeEndDate?.trim() || null : base.rangeEndDate;
  const rangeAllDay = input.rangeAllDay !== undefined ? Boolean(input.rangeAllDay) : base.rangeAllDay;

  if (rangeStartDate !== null && !DATE_RE.test(rangeStartDate)) {
    throw new Error(`Invalid start date "${rangeStartDate}". Expected YYYY-MM-DD.`);
  }
  if (rangeEndDate !== null && !DATE_RE.test(rangeEndDate)) {
    throw new Error(`Invalid end date "${rangeEndDate}". Expected YYYY-MM-DD.`);
  }
  if (mode === 'date_range' && enabled) {
    if (!rangeStartDate || !rangeEndDate) {
      throw new Error('Date range schedule requires both start date and end date.');
    }
    if (rangeStartDate > rangeEndDate) {
      throw new Error('Start date must be on or before end date.');
    }
  }

  return {
    enabled,
    mode,
    timezone,
    startTime,
    stopTime,
    daysOfWeek,
    rangeStartDate,
    rangeEndDate,
    rangeAllDay,
    updatedAt: new Date().toISOString(),
  };
}

function getZonedParts(
  date: Date,
  timeZone: string,
): { dateStr: string; dayOfWeek: number; minuteOfDay: number; second: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(date);
  let year = '';
  let month = '';
  let day = '';
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayOfWeek = 0;
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
    else if (p.type === 'weekday') dayOfWeek = WEEKDAY_MAP[p.value] ?? 0;
  }
  return {
    dateStr: `${year}-${month}-${day}`,
    dayOfWeek,
    minuteOfDay: hour * 60 + minute,
    second,
  };
}

function shiftDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function isDayEligible(schedule: WorkerScheduleConfig, dateStr: string, dayOfWeek: number): boolean {
  switch (schedule.mode) {
    case 'off':
      return false;
    case 'daily':
      return true;
    case 'weekly':
      return schedule.daysOfWeek.includes(dayOfWeek);
    case 'date_range':
      if (!schedule.rangeStartDate || !schedule.rangeEndDate) return false;
      return dateStr >= schedule.rangeStartDate && dateStr <= schedule.rangeEndDate;
  }
}

export function isScheduleActiveAt(schedule: WorkerScheduleConfig, at: Date): boolean {
  if (!schedule.enabled || schedule.mode === 'off') return false;

  const { dateStr, dayOfWeek, minuteOfDay } = getZonedParts(at, schedule.timezone);
  const todayEligible = isDayEligible(schedule, dateStr, dayOfWeek);

  if (schedule.mode === 'date_range' && schedule.rangeAllDay) {
    return todayEligible;
  }

  const startMin = parseTimeToMinutes(schedule.startTime);
  const stopMin = parseTimeToMinutes(schedule.stopTime);

  if (startMin === stopMin) {
    return todayEligible;
  }

  if (stopMin > startMin) {
    return todayEligible && minuteOfDay >= startMin && minuteOfDay < stopMin;
  }

  // Overnight window: [startMin, 24:00) on eligible day OR [00:00, stopMin) when yesterday was eligible.
  if (todayEligible && minuteOfDay >= startMin) {
    return true;
  }
  const yesterdayStr = shiftDateStr(dateStr, -1);
  const yesterdayDow = (dayOfWeek + 6) % 7;
  return isDayEligible(schedule, yesterdayStr, yesterdayDow) && minuteOfDay < stopMin;
}

export function computeDailyHoursForSchedule(schedule: WorkerScheduleConfig): number {
  if (!schedule.enabled || schedule.mode === 'off') return 0;
  if (schedule.mode === 'date_range' && schedule.rangeAllDay) return 24;
  const startMin = parseTimeToMinutes(schedule.startTime);
  const stopMin = parseTimeToMinutes(schedule.stopTime);
  if (startMin === stopMin) return 24;
  if (stopMin > startMin) return (stopMin - startMin) / 60;
  return (1440 - startMin + stopMin) / 60;
}

/**
 * Calculate how many scheduled hours remain between `now` and `endUtc` under the given schedule.
 */
export function computeRemainingScheduledHours(
  now: Date,
  endUtc: Date,
  schedule: WorkerScheduleConfig,
): number {
  if (!schedule.enabled || schedule.mode === 'off') return 0;
  const nowMs = now.getTime();
  const endMs = endUtc.getTime();
  if (nowMs >= endMs) return 0;

  const isAllDay =
    (schedule.mode === 'date_range' && schedule.rangeAllDay) ||
    parseTimeToMinutes(schedule.startTime) === parseTimeToMinutes(schedule.stopTime);
  const startMin = isAllDay ? 0 : parseTimeToMinutes(schedule.startTime);
  const stopMin = isAllDay ? 1440 : parseTimeToMinutes(schedule.stopTime);

  let totalMs = 0;
  let cursorMs = nowMs;

  while (cursorMs < endMs) {
    const parts = getZonedParts(new Date(cursorMs), schedule.timezone);
    const dayStartMs = cursorMs - parts.minuteOfDay * MINUTE_MS - parts.second * 1000 - (cursorMs % 1000);
    // Approximate next midnight; adjust by checking zoned parts in case of DST shift.
    let nextDayStartMs = dayStartMs + 24 * HOUR_MS;
    const nextParts = getZonedParts(new Date(nextDayStartMs), schedule.timezone);
    if (nextParts.minuteOfDay !== 0) {
      const diff = nextParts.minuteOfDay > 720 ? nextParts.minuteOfDay - 1440 : nextParts.minuteOfDay;
      nextDayStartMs -= diff * MINUTE_MS;
    }

    const todayEligible = isDayEligible(schedule, parts.dateStr, parts.dayOfWeek);
    const yesterdayStr = shiftDateStr(parts.dateStr, -1);
    const yesterdayDow = (parts.dayOfWeek + 6) % 7;
    const yesterdayEligible = isDayEligible(schedule, yesterdayStr, yesterdayDow);

    const intervals: Array<[number, number]> = [];
    if (isAllDay) {
      if (todayEligible) intervals.push([dayStartMs, nextDayStartMs]);
    } else if (stopMin > startMin) {
      if (todayEligible) intervals.push([dayStartMs + startMin * MINUTE_MS, dayStartMs + stopMin * MINUTE_MS]);
    } else {
      if (yesterdayEligible) intervals.push([dayStartMs, dayStartMs + stopMin * MINUTE_MS]);
      if (todayEligible) intervals.push([dayStartMs + startMin * MINUTE_MS, nextDayStartMs]);
    }

    for (const [wStart, wEnd] of intervals) {
      const overlapStart = Math.max(cursorMs, wStart);
      const overlapEnd = Math.min(endMs, wEnd);
      if (overlapEnd > overlapStart) {
        totalMs += overlapEnd - overlapStart;
      }
    }

    cursorMs = nextDayStartMs;
  }

  return totalMs / HOUR_MS;
}

/**
 * Legacy helper kept for compatibility: computes remaining hours for a daily [startHourIst, stopHourIst) window.
 */
export function computeRemainingRoutineHours(
  now: Date,
  monthEndUtc: Date,
  startHourIst: number,
  stopHourIst: number,
): number {
  const stopH = stopHourIst >= 24 ? 23 : stopHourIst;
  const stopM = stopHourIst >= 24 ? 59 : 0;
  return computeRemainingScheduledHours(now, monthEndUtc, {
    ...buildDefaultScheduleConfig(),
    startTime: `${String(startHourIst).padStart(2, '0')}:00`,
    stopTime: `${String(stopH).padStart(2, '0')}:${String(stopM).padStart(2, '0')}`,
  });
}

function hasScheduleBoundaryBetween(schedule: WorkerScheduleConfig, fromMs: number, toMs: number): boolean {
  if (toMs <= fromMs) return false;
  const initial = isScheduleActiveAt(schedule, new Date(fromMs));
  if (isScheduleActiveAt(schedule, new Date(toMs)) !== initial) return true;

  const isAllDay =
    (schedule.mode === 'date_range' && schedule.rangeAllDay) ||
    parseTimeToMinutes(schedule.startTime) === parseTimeToMinutes(schedule.stopTime);
  const startMin = isAllDay ? 0 : parseTimeToMinutes(schedule.startTime);
  const stopMin = isAllDay ? 1440 : parseTimeToMinutes(schedule.stopTime);

  let cursorMs = fromMs;
  while (cursorMs < toMs) {
    const parts = getZonedParts(new Date(cursorMs), schedule.timezone);
    const dayStartMs = cursorMs - parts.minuteOfDay * MINUTE_MS - parts.second * 1000 - (cursorMs % 1000);
    const candidateMs = [
      dayStartMs + startMin * MINUTE_MS + 1000,
      dayStartMs + stopMin * MINUTE_MS + 1000,
      dayStartMs + 24 * HOUR_MS + 1000,
    ];
    for (const c of candidateMs) {
      if (c > fromMs && c <= toMs) {
        if (isScheduleActiveAt(schedule, new Date(c)) !== initial) {
          return true;
        }
      }
    }
    cursorMs = dayStartMs + 24 * HOUR_MS;
  }
  return false;
}

export async function ensurePowerLogTable(query: QueryFn, schema: string): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."openwa_worker_power_log" (
      id         UUID PRIMARY KEY,
      action     TEXT NOT NULL,
      source     TEXT NOT NULL,
      note       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS "IDX_openwa_worker_power_log_created"
    ON "${schema}"."openwa_worker_power_log" (created_at DESC)
  `);
}

export async function ensureScheduleTable(query: QueryFn, schema: string): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."openwa_worker_schedule" (
      id               TEXT PRIMARY KEY,
      enabled          BOOLEAN NOT NULL DEFAULT TRUE,
      mode             TEXT NOT NULL DEFAULT 'daily',
      timezone         TEXT NOT NULL DEFAULT 'Asia/Kolkata',
      start_time       TEXT NOT NULL DEFAULT '09:00',
      stop_time        TEXT NOT NULL DEFAULT '21:00',
      days_of_week     JSONB NOT NULL DEFAULT '[1,2,3,4,5]'::jsonb,
      range_start_date TEXT,
      range_end_date   TEXT,
      range_all_day    BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

interface ScheduleRow {
  id: string;
  enabled: boolean;
  mode: WorkerScheduleMode;
  timezone: string;
  start_time: string;
  stop_time: string;
  days_of_week: number[] | string;
  range_start_date: string | null;
  range_end_date: string | null;
  range_all_day: boolean;
  updated_at: string | Date;
}

export async function getWorkerSchedule(query: QueryFn, schema: string): Promise<WorkerScheduleConfig> {
  await ensureScheduleTable(query, schema);
  const rows = await query<ScheduleRow>(
    `SELECT id, enabled, mode, timezone, start_time, stop_time, days_of_week, range_start_date, range_end_date, range_all_day, updated_at
     FROM "${schema}"."openwa_worker_schedule"
     WHERE id = 'default'
     LIMIT 1`,
  );
  if (rows.length === 0) {
    return buildDefaultScheduleConfig();
  }
  const r = rows[0];
  const parsedDays = Array.isArray(r.days_of_week)
    ? r.days_of_week
    : typeof r.days_of_week === 'string'
      ? (JSON.parse(r.days_of_week) as number[])
      : [1, 2, 3, 4, 5];
  return {
    enabled: Boolean(r.enabled),
    mode: (['off', 'daily', 'weekly', 'date_range'].includes(r.mode) ? r.mode : 'daily') as WorkerScheduleMode,
    timezone: r.timezone || DEFAULT_TIMEZONE,
    startTime: r.start_time || '09:00',
    stopTime: r.stop_time || '21:00',
    daysOfWeek: parsedDays,
    rangeStartDate: r.range_start_date ?? null,
    rangeEndDate: r.range_end_date ?? null,
    rangeAllDay: Boolean(r.range_all_day),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function saveWorkerSchedule(
  query: QueryFn,
  schema: string,
  input: WorkerScheduleInput,
): Promise<WorkerScheduleConfig> {
  const current = await getWorkerSchedule(query, schema);
  const next = validateScheduleInput(input, current);
  await query(
    `INSERT INTO "${schema}"."openwa_worker_schedule"
       (id, enabled, mode, timezone, start_time, stop_time, days_of_week, range_start_date, range_end_date, range_all_day, updated_at)
     VALUES ('default', $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, NOW())
     ON CONFLICT (id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       mode = EXCLUDED.mode,
       timezone = EXCLUDED.timezone,
       start_time = EXCLUDED.start_time,
       stop_time = EXCLUDED.stop_time,
       days_of_week = EXCLUDED.days_of_week,
       range_start_date = EXCLUDED.range_start_date,
       range_end_date = EXCLUDED.range_end_date,
       range_all_day = EXCLUDED.range_all_day,
       updated_at = NOW()`,
    [
      next.enabled,
      next.mode,
      next.timezone,
      next.startTime,
      next.stopTime,
      JSON.stringify(next.daysOfWeek),
      next.rangeStartDate,
      next.rangeEndDate,
      next.rangeAllDay,
    ],
  );
  return getWorkerSchedule(query, schema);
}

export async function recordPowerEvent(
  query: QueryFn,
  schema: string,
  action: DaemonPowerAction,
  source: PowerEventSource,
  note?: string,
): Promise<void> {
  await ensurePowerLogTable(query, schema);
  await query(
    `INSERT INTO "${schema}"."openwa_worker_power_log" (id, action, source, note)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), action, source, note ?? null],
  );
}

/**
 * Call Vercel's official Daemons scaling endpoint to start (count=1) or stop (count=0)
 * the `baileys-worker` daemon without triggering a redeploy.
 */
export async function scaleVercelDaemon(action: DaemonPowerAction): Promise<{ ok: boolean; count: number; status: number }> {
  const cfg = resolveWorkerEnv();
  if (!cfg.token) {
    throw new Error('VERCEL_TOKEN is not configured in environment variables.');
  }
  const count = action === 'start' ? 1 : 0;
  const url = new URL(
    `https://api.vercel.com/v1/projects/${encodeURIComponent(cfg.projectId)}/daemons/${encodeURIComponent(cfg.daemonName)}/instances`,
  );
  url.searchParams.set('target', 'production');
  if (cfg.teamId) {
    url.searchParams.set('teamId', cfg.teamId);
  }

  const resp = await fetch(url.toString(), {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ [cfg.region]: count }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => '');
    throw new Error(`Vercel Daemon API returned HTTP ${resp.status}: ${bodyText.slice(0, 300)}`);
  }

  return { ok: true, count, status: resp.status };
}

/**
 * Compute total running hours inside `[monthStartUtc, now]` from recorded ON/OFF events.
 */
export function computeUsedHoursFromEvents(
  events: Array<{ action: DaemonPowerAction; atMs: number }>,
  priorAction: DaemonPowerAction | null,
  monthStartMs: number,
  nowMs: number,
): { usedHours: number; activeAtNow: boolean } {
  let running = priorAction === 'start';
  let activeSince = running ? monthStartMs : null;
  let totalMs = 0;

  const sorted = [...events].sort((a, b) => a.atMs - b.atMs);
  for (const ev of sorted) {
    const t = Math.max(monthStartMs, Math.min(nowMs, ev.atMs));
    if (ev.action === 'start' && !running) {
      running = true;
      activeSince = t;
    } else if (ev.action === 'stop' && running) {
      if (activeSince !== null && t > activeSince) {
        totalMs += t - activeSince;
      }
      running = false;
      activeSince = null;
    }
  }

  if (running && activeSince !== null && nowMs > activeSince) {
    totalMs += nowMs - activeSince;
  }

  return { usedHours: totalMs / HOUR_MS, activeAtNow: running };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function buildEmptyQuotaSnapshot(dbConfigured: boolean): WorkerQuotaSnapshot {
  const cfg = resolveWorkerEnv();
  const schedule = buildDefaultScheduleConfig();
  const now = new Date();
  const monthStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEndUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const dailyRoutineHours = computeDailyHoursForSchedule(schedule);
  const remainingRoutineHours = computeRemainingScheduledHours(now, monthEndUtc, schedule);
  const effectiveQuotaHours = cfg.monthlyQuotaHours / cfg.memoryGb;
  const extraTestingHoursLeft = Math.max(0, effectiveQuotaHours - remainingRoutineHours);

  return {
    dbConfigured,
    tokenConfigured: Boolean(cfg.token),
    daemonName: cfg.daemonName,
    region: cfg.region,
    currentState: dbConfigured ? 'unknown' : 'standby',
    memoryGb: cfg.memoryGb,
    monthlyQuotaHours: round2(effectiveQuotaHours),
    dailyRoutineHours: round2(dailyRoutineHours),
    usedThisMonthHours: 0,
    remainingTotalHours: round2(effectiveQuotaHours),
    remainingRoutineHours: round2(remainingRoutineHours),
    extraTestingHoursLeft: round2(extraTestingHoursLeft),
    extraTestingHoursOverrun: 0,
    monthStartUtc: monthStartUtc.toISOString(),
    monthEndUtc: monthEndUtc.toISOString(),
    schedule: {
      enabled: schedule.enabled,
      mode: schedule.mode,
      startIst: schedule.startTime,
      stopIst: schedule.stopTime,
      startTime: schedule.startTime,
      stopTime: schedule.stopTime,
      daysOfWeek: schedule.daysOfWeek,
      rangeStartDate: schedule.rangeStartDate,
      rangeEndDate: schedule.rangeEndDate,
      rangeAllDay: schedule.rangeAllDay,
      timezone: schedule.timezone,
      jitterMinutes: 15,
      updatedAt: schedule.updatedAt,
    },
    recentEvents: [],
  };
}

export async function getWorkerQuotaSnapshot(query: QueryFn, schema: string): Promise<WorkerQuotaSnapshot> {
  await ensurePowerLogTable(query, schema);
  const cfg = resolveWorkerEnv();
  const now = new Date();
  const monthStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEndUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const effectiveQuotaHours = cfg.monthlyQuotaHours / cfg.memoryGb;

  const [schedule, priorRows, monthRows, recentRows, heartbeatRows] = await Promise.all([
    getWorkerSchedule(query, schema),
    query<{ action: DaemonPowerAction }>(
      `SELECT action FROM "${schema}"."openwa_worker_power_log"
       WHERE created_at < $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [monthStartUtc.toISOString()],
    ),
    query<PowerEventRow>(
      `SELECT id, action, source, note, created_at FROM "${schema}"."openwa_worker_power_log"
       WHERE created_at >= $1
       ORDER BY created_at ASC`,
      [monthStartUtc.toISOString()],
    ),
    query<PowerEventRow>(
      `SELECT id, action, source, note, created_at FROM "${schema}"."openwa_worker_power_log"
       ORDER BY created_at DESC
       LIMIT 10`,
    ),
    query<{ status: string; updated_at: string }>(
      `SELECT status, updated_at FROM "${schema}"."openwa_worker_heartbeats"
       ORDER BY updated_at DESC
       LIMIT 1`,
    ).catch(() => []),
  ]);

  const priorAction = priorRows[0]?.action ?? null;
  const { usedHours, activeAtNow } = computeUsedHoursFromEvents(
    monthRows.map(r => ({
      action: r.action,
      atMs: new Date(r.created_at).getTime(),
    })),
    priorAction,
    monthStartUtc.getTime(),
    now.getTime(),
  );

  // Heartbeat check refines live state if a worker is actively reporting online.
  const hb = heartbeatRows[0];
  const hbFresh = hb && hb.status === 'online' && now.getTime() - new Date(hb.updated_at).getTime() < 90_000;
  let currentState: WorkerQuotaSnapshot['currentState'] = 'unknown';
  if (hbFresh) {
    currentState = 'running';
  } else if (monthRows.length > 0 || priorAction !== null) {
    currentState = activeAtNow ? 'running' : 'stopped';
  }

  const dailyRoutineHours = computeDailyHoursForSchedule(schedule);
  const remainingRoutineHours = computeRemainingScheduledHours(now, monthEndUtc, schedule);
  const remainingTotalHours = Math.max(0, effectiveQuotaHours - usedHours);
  const projectedTotal = usedHours + remainingRoutineHours;
  const extraTestingHoursLeft = Math.max(0, effectiveQuotaHours - projectedTotal);
  const extraTestingHoursOverrun = Math.max(0, projectedTotal - effectiveQuotaHours);

  return {
    dbConfigured: true,
    tokenConfigured: Boolean(cfg.token),
    daemonName: cfg.daemonName,
    region: cfg.region,
    currentState,
    memoryGb: cfg.memoryGb,
    monthlyQuotaHours: round2(effectiveQuotaHours),
    dailyRoutineHours: round2(dailyRoutineHours),
    usedThisMonthHours: round2(usedHours),
    remainingTotalHours: round2(remainingTotalHours),
    remainingRoutineHours: round2(remainingRoutineHours),
    extraTestingHoursLeft: round2(extraTestingHoursLeft),
    extraTestingHoursOverrun: round2(extraTestingHoursOverrun),
    monthStartUtc: monthStartUtc.toISOString(),
    monthEndUtc: monthEndUtc.toISOString(),
    schedule: {
      enabled: schedule.enabled,
      mode: schedule.mode,
      startIst: schedule.startTime,
      stopIst: schedule.stopTime,
      startTime: schedule.startTime,
      stopTime: schedule.stopTime,
      daysOfWeek: schedule.daysOfWeek,
      rangeStartDate: schedule.rangeStartDate,
      rangeEndDate: schedule.rangeEndDate,
      rangeAllDay: schedule.rangeAllDay,
      timezone: schedule.timezone,
      jitterMinutes: 15,
      updatedAt: schedule.updatedAt,
    },
    recentEvents: recentRows.map(r => ({
      id: r.id,
      action: r.action,
      source: r.source,
      note: r.note,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function evaluateAndApplyScheduleTick(
  query: QueryFn,
  schema: string,
  now: Date = new Date(),
): Promise<{
  action: 'start' | 'stop' | 'noop';
  desiredActive: boolean;
  reason: string;
  scheduleMode: WorkerScheduleMode;
}> {
  await ensurePowerLogTable(query, schema);
  const schedule = await getWorkerSchedule(query, schema);
  if (!schedule.enabled || schedule.mode === 'off') {
    return {
      action: 'noop',
      desiredActive: false,
      reason: 'Auto-schedule is disabled or set to off',
      scheduleMode: schedule.mode,
    };
  }

  const desiredActive = isScheduleActiveAt(schedule, now);

  const [latestRows, heartbeatRows] = await Promise.all([
    query<PowerEventRow>(
      `SELECT id, action, source, note, created_at FROM "${schema}"."openwa_worker_power_log"
       ORDER BY created_at DESC
       LIMIT 1`,
    ),
    query<{ status: string; updated_at: string }>(
      `SELECT status, updated_at FROM "${schema}"."openwa_worker_heartbeats"
       ORDER BY updated_at DESC
       LIMIT 1`,
    ).catch(() => []),
  ]);

  const latest = latestRows[0];
  if (latest?.source === 'manual') {
    const manualMs = new Date(latest.created_at).getTime();
    if (!hasScheduleBoundaryBetween(schedule, manualMs, now.getTime())) {
      return {
        action: 'noop',
        desiredActive,
        reason: 'Manual override active for current schedule window',
        scheduleMode: schedule.mode,
      };
    }
  }

  const hb = heartbeatRows[0];
  const hbFresh = hb && hb.status === 'online' && now.getTime() - new Date(hb.updated_at).getTime() < 90_000;
  const isRunning = hbFresh || latest?.action === 'start';

  if (desiredActive && !isRunning) {
    await scaleVercelDaemon('start');
    await recordPowerEvent(query, schema, 'start', 'schedule', `Auto-start (${schedule.mode})`);
    return {
      action: 'start',
      desiredActive,
      reason: `Started worker for ${schedule.mode} schedule`,
      scheduleMode: schedule.mode,
    };
  }

  if (!desiredActive && isRunning) {
    await scaleVercelDaemon('stop');
    await recordPowerEvent(query, schema, 'stop', 'schedule', `Auto-stop (${schedule.mode})`);
    return {
      action: 'stop',
      desiredActive,
      reason: `Stopped worker outside ${schedule.mode} schedule`,
      scheduleMode: schedule.mode,
    };
  }

  return {
    action: 'noop',
    desiredActive,
    reason: 'Worker already in desired state',
    scheduleMode: schedule.mode,
  };
}
