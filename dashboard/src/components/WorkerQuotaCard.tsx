import { useCallback, useEffect, useMemo, useState } from 'react';
import { Calendar, Clock, Loader2, Power, RefreshCw, AlertTriangle, SlidersHorizontal, Check } from 'lucide-react';
import { workerApi, type WorkerQuotaSnapshot, type WorkerScheduleMode } from '../services/api';
import { useToast } from '../hooks/useToast';
import './WorkerQuotaCard.css';

const REFRESH_INTERVAL_MS = 30_000;

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const COMMON_TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Singapore',
  'Australia/Sydney',
] as const;

interface ScheduleDraft {
  enabled: boolean;
  mode: WorkerScheduleMode;
  timezone: string;
  startTime: string;
  stopTime: string;
  daysOfWeek: number[];
  rangeStartDate: string;
  rangeEndDate: string;
  rangeAllDay: boolean;
}

function formatHours(value: number): string {
  if (!Number.isFinite(value)) return '0h';
  if (value >= 10) return `${value.toFixed(1)}h`;
  return `${value.toFixed(2)}h`;
}

function formatResetDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  } catch {
    return '1st UTC';
  }
}

function todayDateStr(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find(p => p.type === 'year')?.value ?? '2026';
    const m = parts.find(p => p.type === 'month')?.value ?? '01';
    const d = parts.find(p => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function addDaysToDateStr(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function countInclusiveDays(start: string, end: string): number {
  if (!start || !end || end < start) return 0;
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 0;
  return Math.round((e - s) / 86_400_000) + 1;
}

function parseHHMM(val: string): number {
  const [h, m] = val.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

function previewRemainingHours(draft: ScheduleDraft, monthEndUtcIso: string): number {
  if (!draft.enabled || draft.mode === 'off') return 0;
  const nowMs = Date.now();
  const endMs = Date.parse(monthEndUtcIso);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return 0;

  const isAllDay =
    (draft.mode === 'date_range' && draft.rangeAllDay) || parseHHMM(draft.startTime) === parseHHMM(draft.stopTime);
  const startMin = isAllDay ? 0 : parseHHMM(draft.startTime);
  const stopMin = isAllDay ? 1440 : parseHHMM(draft.stopTime);

  const dayFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: draft.timezone || 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const getParts = (ms: number) => {
    const ps = dayFmt.formatToParts(new Date(ms));
    const get = (t: string) => ps.find(p => p.type === t)?.value ?? '';
    return {
      dateStr: `${get('year')}-${get('month')}-${get('day')}`,
      dow: dowMap[get('weekday')] ?? 0,
      minOfDay: (Number(get('hour')) % 24) * 60 + Number(get('minute')),
      sec: Number(get('second')),
    };
  };
  const isEligible = (dateStr: string, dow: number) => {
    if (draft.mode === 'daily') return true;
    if (draft.mode === 'weekly') return draft.daysOfWeek.includes(dow);
    if (draft.mode === 'date_range') {
      return Boolean(draft.rangeStartDate && draft.rangeEndDate && dateStr >= draft.rangeStartDate && dateStr <= draft.rangeEndDate);
    }
    return false;
  };

  let totalMs = 0;
  let cursorMs = nowMs;
  const HOUR_MS = 3_600_000;
  const MIN_MS = 60_000;

  while (cursorMs < endMs) {
    const p = getParts(cursorMs);
    const dayStartMs = cursorMs - p.minOfDay * MIN_MS - p.sec * 1000 - (cursorMs % 1000);
    let nextDayStartMs = dayStartMs + 24 * HOUR_MS;
    const np = getParts(nextDayStartMs);
    if (np.minOfDay !== 0) {
      const diff = np.minOfDay > 720 ? np.minOfDay - 1440 : np.minOfDay;
      nextDayStartMs -= diff * MIN_MS;
    }

    const todayElig = isEligible(p.dateStr, p.dow);
    const yestElig = isEligible(addDaysToDateStr(p.dateStr, -1), (p.dow + 6) % 7);

    const intervals: Array<[number, number]> = [];
    if (isAllDay) {
      if (todayElig) intervals.push([dayStartMs, nextDayStartMs]);
    } else if (stopMin > startMin) {
      if (todayElig) intervals.push([dayStartMs + startMin * MIN_MS, dayStartMs + stopMin * MIN_MS]);
    } else {
      if (yestElig) intervals.push([dayStartMs, dayStartMs + stopMin * MIN_MS]);
      if (todayElig) intervals.push([dayStartMs + startMin * MIN_MS, nextDayStartMs]);
    }

    for (const [wS, wE] of intervals) {
      const s = Math.max(cursorMs, wS);
      const e = Math.min(endMs, wE);
      if (e > s) totalMs += e - s;
    }
    cursorMs = nextDayStartMs;
  }

  return Math.round((totalMs / HOUR_MS) * 100) / 100;
}

function scheduleToDraft(s: WorkerQuotaSnapshot['schedule']): ScheduleDraft {
  const tz = s.timezone || 'Asia/Kolkata';
  const today = todayDateStr(tz);
  return {
    enabled: s.enabled,
    mode: s.mode || 'daily',
    timezone: tz,
    startTime: s.startTime || s.startIst || '09:00',
    stopTime: s.stopTime || s.stopIst || '21:00',
    daysOfWeek: s.daysOfWeek?.length ? s.daysOfWeek : [1, 2, 3, 4, 5],
    rangeStartDate: s.rangeStartDate || today,
    rangeEndDate: s.rangeEndDate || addDaysToDateStr(today, 6),
    rangeAllDay: s.rangeAllDay ?? true,
  };
}

function formatScheduleSummary(s: WorkerQuotaSnapshot['schedule'], dailyHours: number): string {
  if (!s.enabled || s.mode === 'off') {
    return 'Auto-schedule: OFF (Manual ON/OFF only)';
  }
  const tzShort = s.timezone === 'Asia/Kolkata' ? 'IST' : s.timezone;
  const timeWindow = `${s.startTime || s.startIst} – ${s.stopTime || s.stopIst} ${tzShort}`;
  if (s.mode === 'daily') {
    return `Daily: ${timeWindow} (${formatHours(dailyHours)}/day)`;
  }
  if (s.mode === 'weekly') {
    const days = (s.daysOfWeek || []).map(d => DAY_LABELS[d]).filter(Boolean).join(', ') || 'No days';
    return `Weekly (${days}): ${timeWindow} (${formatHours(dailyHours)}/active day)`;
  }
  const daysCount = countInclusiveDays(s.rangeStartDate ?? '', s.rangeEndDate ?? '');
  const span = `${s.rangeStartDate ?? '?'} → ${s.rangeEndDate ?? '?'}${daysCount > 0 ? ` (${daysCount}d)` : ''}`;
  const hoursPart = s.rangeAllDay ? '24h (Days & Nights)' : timeWindow;
  return `Date Range: ${span} • ${hoursPart}`;
}

export function WorkerQuotaCard() {
  const toast = useToast();
  const [quota, setQuota] = useState<WorkerQuotaSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<'start' | 'stop' | null>(null);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState(false);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadQuota = useCallback(async () => {
    try {
      const data = await workerApi.getQuota();
      setQuota(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load worker quota');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadQuota();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadQuota();
      }
    }, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [loadQuota]);

  const draftPreview = useMemo(() => {
    if (!quota || !draft) return null;
    const plannedRemaining = previewRemainingHours(draft, quota.monthEndUtc);
    const projectedTotal = quota.usedThisMonthHours + plannedRemaining;
    const freeAfter = Math.max(0, quota.monthlyQuotaHours - projectedTotal);
    const overrun = Math.max(0, projectedTotal - quota.monthlyQuotaHours);
    return { plannedRemaining, projectedTotal, freeAfter, overrun };
  }, [quota, draft]);

  const handleToggle = async (action: 'start' | 'stop') => {
    setBusyAction(action);
    try {
      const res = await workerApi.setPower(action);
      setQuota(res.quota);
      setError(null);
      toast.success(
        action === 'start' ? 'WhatsApp worker turning ON' : 'WhatsApp worker turning OFF',
        action === 'start'
          ? 'Vercel daemon scaled to 1 instance (takes ~15-30s to reconnect).'
          : 'Vercel daemon scaled to 0 instances to save monthly quota.',
      );
    } catch (err) {
      toast.error(
        action === 'start' ? 'Failed to start worker' : 'Failed to stop worker',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const openScheduleEditor = () => {
    if (!quota) return;
    setDraft(scheduleToDraft(quota.schedule));
    setEditingSchedule(true);
  };

  const handleSaveSchedule = async () => {
    if (!draft) return;
    if (draft.mode === 'weekly' && draft.daysOfWeek.length === 0) {
      toast.error('Select at least one day for weekly schedule');
      return;
    }
    if (draft.mode === 'date_range') {
      if (!draft.rangeStartDate || !draft.rangeEndDate) {
        toast.error('Select both start and end dates');
        return;
      }
      if (draft.rangeStartDate > draft.rangeEndDate) {
        toast.error('Start date must be on or before end date');
        return;
      }
    }
    setSavingSchedule(true);
    try {
      const res = await workerApi.updateSchedule({
        enabled: draft.mode !== 'off',
        mode: draft.mode,
        timezone: draft.timezone,
        startTime: draft.startTime,
        stopTime: draft.stopTime,
        daysOfWeek: draft.daysOfWeek,
        rangeStartDate: draft.mode === 'date_range' ? draft.rangeStartDate : null,
        rangeEndDate: draft.mode === 'date_range' ? draft.rangeEndDate : null,
        rangeAllDay: draft.rangeAllDay,
      });
      setQuota(res.quota);
      setEditingSchedule(false);
      toast.success('Worker schedule saved', formatScheduleSummary(res.schedule, res.quota.dailyRoutineHours));
    } catch (err) {
      toast.error('Failed to save schedule', err instanceof Error ? err.message : undefined);
    } finally {
      setSavingSchedule(false);
    }
  };

  const toggleDay = (day: number) => {
    if (!draft) return;
    const exists = draft.daysOfWeek.includes(day);
    const next = exists ? draft.daysOfWeek.filter(d => d !== day) : [...draft.daysOfWeek, day].sort((a, b) => a - b);
    setDraft({ ...draft, daysOfWeek: next });
  };

  if (loading && !quota) {
    return (
      <section className="worker-quota-card">
        <div className="worker-quota-loading">
          <Loader2 size={18} className="animate-spin" />
          <span>Loading WhatsApp worker status &amp; quota…</span>
        </div>
      </section>
    );
  }

  if (error && !quota) {
    return (
      <section className="worker-quota-card">
        <div className="worker-quota-banner warning">
          <AlertTriangle size={16} />
          <span>{error}</span>
        </div>
      </section>
    );
  }

  if (!quota) return null;

  const isRunning = quota.currentState === 'running';
  const usedPct = Math.min(100, Math.round((quota.usedThisMonthHours / Math.max(1, quota.monthlyQuotaHours)) * 100));
  const reservedPct = Math.min(
    100 - usedPct,
    Math.round((quota.remainingRoutineHours / Math.max(1, quota.monthlyQuotaHours)) * 100),
  );
  const statusLabel =
    quota.currentState === 'running'
      ? 'ON (Active)'
      : quota.currentState === 'stopped'
        ? 'OFF (Paused)'
        : quota.currentState === 'standby'
          ? 'Standby (No DB)'
          : 'Unknown';

  const setupMissing: string[] = [];
  if (!quota.dbConfigured) setupMissing.push('DATABASE_URL (Supabase)');
  if (!quota.tokenConfigured) setupMissing.push('VERCEL_TOKEN');

  return (
    <section className="worker-quota-card" aria-label="WhatsApp Worker Control and Monthly Quota">
      <div className="worker-quota-header">
        <div className="worker-quota-title-group">
          <div className="worker-quota-heading">
            <h2>WhatsApp Worker</h2>
            <span className={`worker-state-pill ${quota.currentState}`}>{statusLabel}</span>
          </div>
          <p className="worker-quota-schedule">
            <Clock size={14} />
            <span>
              <strong>{formatScheduleSummary(quota.schedule, quota.dailyRoutineHours)}</strong>
              {quota.schedule.enabled && quota.schedule.mode !== 'off' && (
                <> (~{quota.schedule.jitterMinutes}m check interval)</>
              )}
            </span>
          </p>
        </div>

        <div className="worker-quota-actions">
          <button
            type="button"
            className="btn-sm worker-refresh-btn"
            onClick={() => (editingSchedule ? setEditingSchedule(false) : openScheduleEditor())}
            disabled={busyAction !== null || !quota.dbConfigured}
            title={!quota.dbConfigured ? 'Requires PostgreSQL (DATABASE_URL)' : 'Customize ON/OFF schedule'}
          >
            <SlidersHorizontal size={14} />
            <span>{editingSchedule ? 'Close Schedule' : 'Customize Schedule'}</span>
          </button>

          <button
            type="button"
            className="btn-sm worker-refresh-btn"
            onClick={() => void loadQuota()}
            disabled={busyAction !== null}
            title="Refresh worker status"
          >
            <RefreshCw size={14} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            className={`worker-power-btn ${isRunning ? 'is-on' : 'is-off'}`}
            onClick={() => void handleToggle(isRunning ? 'stop' : 'start')}
            disabled={busyAction !== null || !quota.tokenConfigured}
            title={
              !quota.tokenConfigured
                ? 'Add VERCEL_TOKEN in Vercel environment variables to enable manual ON/OFF'
                : isRunning
                  ? 'Stop worker now to save monthly quota'
                  : 'Start worker now'
            }
          >
            {busyAction ? <Loader2 size={16} className="animate-spin" /> : <Power size={16} />}
            <span>
              {busyAction === 'start'
                ? 'Starting…'
                : busyAction === 'stop'
                  ? 'Stopping…'
                  : isRunning
                    ? 'Turn OFF'
                    : 'Turn ON'}
            </span>
          </button>
        </div>
      </div>

      {setupMissing.length > 0 && (
        <div className="worker-quota-banner warning">
          <AlertTriangle size={16} />
          <span>
            Add <strong>{setupMissing.join(' & ')}</strong> in Vercel Project Settings → Environment Variables and
            redeploy to enable live tracking, custom scheduling &amp; one-click ON/OFF control.
          </span>
        </div>
      )}

      {editingSchedule && draft && (
        <div className="worker-schedule-editor" aria-label="Customize Worker Schedule">
          <div className="worker-schedule-modes" role="tablist" aria-label="Schedule mode">
            {(
              [
                { id: 'off', label: 'Off (Manual)' },
                { id: 'daily', label: 'Daily' },
                { id: 'weekly', label: 'Weekly Days' },
                { id: 'date_range', label: 'Date Range (N Days)' },
              ] as const
            ).map(m => (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={draft.mode === m.id}
                className={`worker-mode-tab ${draft.mode === m.id ? 'active' : ''}`}
                onClick={() => setDraft({ ...draft, mode: m.id, enabled: m.id !== 'off' })}
              >
                {m.label}
              </button>
            ))}
          </div>

          {draft.mode === 'off' && (
            <p className="worker-schedule-hint">
              Worker stays <strong>OFF</strong> automatically for the entire month. Use <strong>Turn ON / Turn OFF</strong>{' '}
              whenever you need it, or switch to Daily / Weekly / Date Range to automate.
            </p>
          )}

          {draft.mode === 'weekly' && (
            <div className="worker-schedule-field">
              <span className="worker-field-label">Active Days</span>
              <div className="worker-day-pills">
                {DAY_LABELS.map((label, idx) => {
                  const selected = draft.daysOfWeek.includes(idx);
                  return (
                    <button
                      key={label}
                      type="button"
                      className={`worker-day-pill ${selected ? 'selected' : ''}`}
                      onClick={() => toggleDay(idx)}
                      aria-pressed={selected}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {draft.mode === 'date_range' && (
            <div className="worker-schedule-row">
              <label className="worker-schedule-field">
                <span className="worker-field-label">
                  <Calendar size={12} /> Start Date
                </span>
                <input
                  type="date"
                  value={draft.rangeStartDate}
                  onChange={e => setDraft({ ...draft, rangeStartDate: e.target.value })}
                />
              </label>
              <label className="worker-schedule-field">
                <span className="worker-field-label">
                  <Calendar size={12} /> End Date
                </span>
                <input
                  type="date"
                  value={draft.rangeEndDate}
                  min={draft.rangeStartDate}
                  onChange={e => setDraft({ ...draft, rangeEndDate: e.target.value })}
                />
              </label>
              <label className="worker-schedule-checkbox">
                <input
                  type="checkbox"
                  checked={draft.rangeAllDay}
                  onChange={e => setDraft({ ...draft, rangeAllDay: e.target.checked })}
                />
                <span>
                  Keep ON 24h (entire working days &amp; nights)
                  {countInclusiveDays(draft.rangeStartDate, draft.rangeEndDate) > 0 && (
                    <> — {countInclusiveDays(draft.rangeStartDate, draft.rangeEndDate)} days</>
                  )}
                </span>
              </label>
            </div>
          )}

          {draft.mode !== 'off' && !(draft.mode === 'date_range' && draft.rangeAllDay) && (
            <div className="worker-schedule-row">
              <label className="worker-schedule-field">
                <span className="worker-field-label">Start Time</span>
                <input
                  type="time"
                  value={draft.startTime}
                  onChange={e => setDraft({ ...draft, startTime: e.target.value })}
                />
              </label>
              <label className="worker-schedule-field">
                <span className="worker-field-label">Stop Time</span>
                <input
                  type="time"
                  value={draft.stopTime}
                  onChange={e => setDraft({ ...draft, stopTime: e.target.value })}
                />
              </label>
              <label className="worker-schedule-field">
                <span className="worker-field-label">Timezone</span>
                <select
                  value={draft.timezone}
                  onChange={e => setDraft({ ...draft, timezone: e.target.value })}
                >
                  {COMMON_TIMEZONES.map(tz => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {draft.mode === 'date_range' && draft.rangeAllDay && (
            <div className="worker-schedule-row">
              <label className="worker-schedule-field">
                <span className="worker-field-label">Timezone</span>
                <select
                  value={draft.timezone}
                  onChange={e => setDraft({ ...draft, timezone: e.target.value })}
                >
                  {COMMON_TIMEZONES.map(tz => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {draftPreview && (
            <div className={`worker-schedule-preview ${draftPreview.overrun > 0 ? 'overrun' : ''}`}>
              <span>
                Planned for rest of month: <strong>{formatHours(draftPreview.plannedRemaining)}</strong>
              </span>
              <span>
                Used so far: <strong>{formatHours(quota.usedThisMonthHours)}</strong>
              </span>
              <span>
                {draftPreview.overrun > 0 ? (
                  <>
                    Over monthly limit by <strong>{formatHours(draftPreview.overrun)}</strong>
                  </>
                ) : (
                  <>
                    Buffer left after schedule: <strong>{formatHours(draftPreview.freeAfter)}</strong>
                  </>
                )}
              </span>
            </div>
          )}

          <div className="worker-schedule-footer">
            <button
              type="button"
              className="btn-sm"
              onClick={() => setEditingSchedule(false)}
              disabled={savingSchedule}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-sm worker-save-schedule-btn"
              onClick={() => void handleSaveSchedule()}
              disabled={savingSchedule}
            >
              {savingSchedule ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
              <span>{savingSchedule ? 'Saving…' : 'Save Schedule'}</span>
            </button>
          </div>
        </div>
      )}

      <div className="worker-quota-highlight">
        <div>
          <span className="worker-highlight-label">Hours Left in Monthly Limit</span>
          <div className={`worker-highlight-value ${quota.extraTestingHoursOverrun > 0 ? 'overrun' : ''}`}>
            {formatHours(quota.remainingTotalHours)}{' '}
            <span className="worker-highlight-sub">
              / {quota.monthlyQuotaHours}h ({formatHours(quota.usedThisMonthHours)} used)
            </span>
          </div>
        </div>
        <div className="worker-reset-info">
          <span>
            {quota.extraTestingHoursOverrun > 0 ? (
              <strong className="text-overrun">
                Schedule overruns limit by {formatHours(quota.extraTestingHoursOverrun)}
              </strong>
            ) : (
              <>Unscheduled buffer left: <strong>{formatHours(quota.extraTestingHoursLeft)}</strong></>
            )}
          </span>
          <span>Resets: {formatResetDate(quota.monthEndUtc)} (UTC) • {quota.memoryGb} GB</span>
        </div>
      </div>

      <div
        className="worker-quota-bar"
        role="progressbar"
        aria-valuenow={usedPct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Monthly daemon hours used"
      >
        <div className="worker-bar-used" style={{ width: `${usedPct}%` }} title={`Used: ${formatHours(quota.usedThisMonthHours)}`} />
        <div
          className="worker-bar-routine"
          style={{ width: `${reservedPct}%` }}
          title={`Scheduled remaining this month: ${formatHours(quota.remainingRoutineHours)}`}
        />
      </div>

      <div className="worker-quota-legend">
        <span>
          <i className="dot used" /> Used: <strong>{formatHours(quota.usedThisMonthHours)}</strong>
        </span>
        <span>
          <i className="dot routine" /> Scheduled Remaining: <strong>{formatHours(quota.remainingRoutineHours)}</strong>
        </span>
        <span>
          <i className="dot buffer" /> Free Buffer: <strong>{formatHours(quota.extraTestingHoursLeft)}</strong>
        </span>
        <span className="worker-total-rem">
          Total Left: <strong>{formatHours(quota.remainingTotalHours)}</strong> / {quota.monthlyQuotaHours}h
        </span>
      </div>
    </section>
  );
}
