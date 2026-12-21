import { useCallback, useEffect, useState } from 'react';
import { Clock, Loader2, Power, RefreshCw, AlertTriangle } from 'lucide-react';
import { workerApi, type WorkerQuotaSnapshot } from '../services/api';
import { useToast } from '../hooks/useToast';
import './WorkerQuotaCard.css';

const REFRESH_INTERVAL_MS = 30_000;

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

export function WorkerQuotaCard() {
  const toast = useToast();
  const [quota, setQuota] = useState<WorkerQuotaSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<'start' | 'stop' | null>(null);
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
              Auto routine: <strong>{quota.schedule.startIst} – {quota.schedule.stopIst} IST</strong> daily
              ({quota.dailyRoutineHours}h/day, ~{quota.schedule.jitterMinutes}m jitter)
            </span>
          </p>
        </div>

        <div className="worker-quota-actions">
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
                  : 'Start worker now (uses extra testing buffer outside 9–9 IST)'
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
            redeploy to enable live tracking &amp; one-click ON/OFF control.
          </span>
        </div>
      )}

      <div className="worker-quota-highlight">
        <div>
          <span className="worker-highlight-label">Extra Testing Hours Left (excluding 9–9 daily routine)</span>
          <div className={`worker-highlight-value ${quota.extraTestingHoursOverrun > 0 ? 'overrun' : ''}`}>
            {quota.extraTestingHoursOverrun > 0
              ? `-${formatHours(quota.extraTestingHoursOverrun)} over budget`
              : formatHours(quota.extraTestingHoursLeft)}
          </div>
        </div>
        <div className="worker-reset-info">
          <span>Monthly Limit: {quota.monthlyQuotaHours}h ({quota.memoryGb} GB)</span>
          <span>Resets: {formatResetDate(quota.monthEndUtc)} (UTC)</span>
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
          title={`Reserved for remaining 9–9 routine: ${formatHours(quota.remainingRoutineHours)}`}
        />
      </div>

      <div className="worker-quota-legend">
        <span>
          <i className="dot used" /> Used: <strong>{formatHours(quota.usedThisMonthHours)}</strong>
        </span>
        <span>
          <i className="dot routine" /> Reserved Routine: <strong>{formatHours(quota.remainingRoutineHours)}</strong>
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
