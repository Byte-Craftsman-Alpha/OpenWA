import { randomUUID } from 'crypto';

export type DaemonPowerAction = 'start' | 'stop';
export type PowerEventSource = 'schedule' | 'manual';

export interface PowerEventRow {
  id: string;
  action: DaemonPowerAction;
  source: PowerEventSource;
  note: string | null;
  created_at: string | Date;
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
    startIst: string;
    stopIst: string;
    timezone: string;
    jitterMinutes: number;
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

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const DEFAULT_DAEMON_NAME = 'baileys-worker';
export const DEFAULT_DAEMON_REGION = 'iad1';
export const DEFAULT_MONTHLY_QUOTA_HOURS = 420;
export const DEFAULT_MEMORY_GB = 1;
export const DEFAULT_ROUTINE_START_HOUR_IST = 9;
export const DEFAULT_ROUTINE_STOP_HOUR_IST = 21;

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
 * Calculate how many scheduled routine hours (e.g. 09:00–21:00 IST daily) remain between `now`
 * and the end of the current UTC calendar month (when Vercel resets Hobby Daemon quota).
 */
export function computeRemainingRoutineHours(
  now: Date,
  monthEndUtc: Date,
  startHourIst: number,
  stopHourIst: number,
): number {
  const nowMs = now.getTime();
  const endMs = monthEndUtc.getTime();
  if (nowMs >= endMs) return 0;

  let totalMs = 0;
  // Walk IST calendar days overlapping [nowMs, endMs].
  const startIstMs = nowMs + IST_OFFSET_MS;
  const startIstDate = new Date(startIstMs);
  let cursorIstMidnightUtc =
    Date.UTC(startIstDate.getUTCFullYear(), startIstDate.getUTCMonth(), startIstDate.getUTCDate()) - IST_OFFSET_MS;

  while (cursorIstMidnightUtc < endMs) {
    const windowStart = cursorIstMidnightUtc + startHourIst * HOUR_MS;
    const windowEnd = cursorIstMidnightUtc + stopHourIst * HOUR_MS;
    const overlapStart = Math.max(nowMs, windowStart);
    const overlapEnd = Math.min(endMs, windowEnd);
    if (overlapEnd > overlapStart) {
      totalMs += overlapEnd - overlapStart;
    }
    cursorIstMidnightUtc += 24 * HOUR_MS;
  }

  return totalMs / HOUR_MS;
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
  const now = new Date();
  const monthStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEndUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const dailyRoutineHours = cfg.stopHourIst - cfg.startHourIst;
  const remainingRoutineHours = computeRemainingRoutineHours(now, monthEndUtc, cfg.startHourIst, cfg.stopHourIst);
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
    dailyRoutineHours,
    usedThisMonthHours: 0,
    remainingTotalHours: round2(effectiveQuotaHours),
    remainingRoutineHours: round2(remainingRoutineHours),
    extraTestingHoursLeft: round2(extraTestingHoursLeft),
    extraTestingHoursOverrun: 0,
    monthStartUtc: monthStartUtc.toISOString(),
    monthEndUtc: monthEndUtc.toISOString(),
    schedule: {
      enabled: true,
      startIst: `${String(cfg.startHourIst).padStart(2, '0')}:00`,
      stopIst: `${String(cfg.stopHourIst).padStart(2, '0')}:00`,
      timezone: 'Asia/Kolkata',
      jitterMinutes: 15,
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
  const dailyRoutineHours = cfg.stopHourIst - cfg.startHourIst;

  const [priorRows, monthRows, recentRows, heartbeatRows] = await Promise.all([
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

  const remainingRoutineHours = computeRemainingRoutineHours(now, monthEndUtc, cfg.startHourIst, cfg.stopHourIst);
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
    dailyRoutineHours,
    usedThisMonthHours: round2(usedHours),
    remainingTotalHours: round2(remainingTotalHours),
    remainingRoutineHours: round2(remainingRoutineHours),
    extraTestingHoursLeft: round2(extraTestingHoursLeft),
    extraTestingHoursOverrun: round2(extraTestingHoursOverrun),
    monthStartUtc: monthStartUtc.toISOString(),
    monthEndUtc: monthEndUtc.toISOString(),
    schedule: {
      enabled: true,
      startIst: `${String(cfg.startHourIst).padStart(2, '0')}:00`,
      stopIst: `${String(cfg.stopHourIst).padStart(2, '0')}:00`,
      timezone: 'Asia/Kolkata',
      jitterMinutes: 15,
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
