import {
  buildDefaultScheduleConfig,
  computeDailyHoursForSchedule,
  computeRemainingScheduledHours,
  computeUsedHoursFromEvents,
  evaluateAndApplyScheduleTick,
  isScheduleActiveAt,
  validateScheduleInput,
  type WorkerScheduleConfig,
} from './daemon-control';

describe('daemon-control schedule & quota', () => {
  const baseSchedule: WorkerScheduleConfig = {
    ...buildDefaultScheduleConfig(),
    enabled: true,
    mode: 'daily',
    timezone: 'Asia/Kolkata',
    startTime: '09:00',
    stopTime: '21:00',
    daysOfWeek: [1, 2, 3, 4, 5],
    rangeStartDate: null,
    rangeEndDate: null,
    rangeAllDay: true,
  };

  describe('isScheduleActiveAt', () => {
    it('returns false when disabled or mode is off', () => {
      const at = new Date('2026-12-26T06:00:00.000Z'); // 11:30 IST
      expect(isScheduleActiveAt({ ...baseSchedule, enabled: false }, at)).toBe(false);
      expect(isScheduleActiveAt({ ...baseSchedule, mode: 'off' }, at)).toBe(false);
    });

    it('handles daily same-day window in IST', () => {
      // 09:00 IST = 03:30 UTC, 21:00 IST = 15:30 UTC
      expect(isScheduleActiveAt(baseSchedule, new Date('2026-12-26T03:29:00.000Z'))).toBe(false);
      expect(isScheduleActiveAt(baseSchedule, new Date('2026-12-26T03:30:00.000Z'))).toBe(true);
      expect(isScheduleActiveAt(baseSchedule, new Date('2026-12-26T15:29:00.000Z'))).toBe(true);
      expect(isScheduleActiveAt(baseSchedule, new Date('2026-12-26T15:30:00.000Z'))).toBe(false);
    });

    it('handles weekly selected days with same-day hours', () => {
      const weekly: WorkerScheduleConfig = {
        ...baseSchedule,
        mode: 'weekly',
        daysOfWeek: [1, 3, 5], // Mon, Wed, Fri
        startTime: '10:00',
        stopTime: '18:00',
      };
      // 2026-12-28 is Monday in IST; 12:00 IST = 06:30 UTC
      expect(isScheduleActiveAt(weekly, new Date('2026-12-28T06:30:00.000Z'))).toBe(true);
      // 2026-12-29 is Tuesday in IST
      expect(isScheduleActiveAt(weekly, new Date('2026-12-29T06:30:00.000Z'))).toBe(false);
    });

    it('handles weekly overnight window across midnight into next day', () => {
      const weeklyNight: WorkerScheduleConfig = {
        ...baseSchedule,
        mode: 'weekly',
        daysOfWeek: [5], // Friday only
        startTime: '22:00',
        stopTime: '06:00',
      };
      // 2026-12-25 is Friday; 23:00 IST = 17:30 UTC
      expect(isScheduleActiveAt(weeklyNight, new Date('2026-12-25T17:30:00.000Z'))).toBe(true);
      // 2026-12-26 is Saturday; 03:00 IST = 2026-12-25T21:30:00Z (still Friday's overnight shift)
      expect(isScheduleActiveAt(weeklyNight, new Date('2026-12-25T21:30:00.000Z'))).toBe(true);
      // 2026-12-26 Saturday 23:00 IST = 17:30 UTC (Saturday is not selected)
      expect(isScheduleActiveAt(weeklyNight, new Date('2026-12-26T17:30:00.000Z'))).toBe(false);
    });

    it('handles custom date_range with 24h all-day mode (days and nights)', () => {
      const range: WorkerScheduleConfig = {
        ...baseSchedule,
        mode: 'date_range',
        rangeStartDate: '2026-12-26',
        rangeEndDate: '2026-12-28',
        rangeAllDay: true,
      };
      // 2026-12-26 00:05 IST = 2026-12-25T18:35:00Z
      expect(isScheduleActiveAt(range, new Date('2026-12-25T18:35:00.000Z'))).toBe(true);
      // 2026-12-28 23:55 IST = 2026-12-28T18:25:00Z
      expect(isScheduleActiveAt(range, new Date('2026-12-28T18:25:00.000Z'))).toBe(true);
      // 2026-12-29 00:05 IST = 2026-12-28T18:35:00Z
      expect(isScheduleActiveAt(range, new Date('2026-12-28T18:35:00.000Z'))).toBe(false);
    });

    it('handles custom date_range with specific active hours', () => {
      const rangeHours: WorkerScheduleConfig = {
        ...baseSchedule,
        mode: 'date_range',
        rangeStartDate: '2026-12-26',
        rangeEndDate: '2026-12-27',
        rangeAllDay: false,
        startTime: '08:00',
        stopTime: '20:00',
      };
      // 2026-12-26 08:30 IST = 03:00 UTC
      expect(isScheduleActiveAt(rangeHours, new Date('2026-12-26T03:00:00.000Z'))).toBe(true);
      // 2026-12-26 21:00 IST = 15:30 UTC
      expect(isScheduleActiveAt(rangeHours, new Date('2026-12-26T15:30:00.000Z'))).toBe(false);
    });
  });

  describe('computeRemainingScheduledHours', () => {
    it('returns exact 24h * days for all-day date_range within month', () => {
      const range: WorkerScheduleConfig = {
        ...baseSchedule,
        mode: 'date_range',
        rangeStartDate: '2026-12-10',
        rangeEndDate: '2026-12-16', // 7 days
        rangeAllDay: true,
      };
      const now = new Date('2026-12-01T00:00:00.000Z');
      const monthEnd = new Date('2027-01-01T00:00:00.000Z');
      expect(computeRemainingScheduledHours(now, monthEnd, range)).toBeCloseTo(7 * 24, 4);
      expect(computeDailyHoursForSchedule(range)).toBe(24);
    });

    it('returns 0 when mode is off', () => {
      const now = new Date('2026-12-01T00:00:00.000Z');
      const monthEnd = new Date('2027-01-01T00:00:00.000Z');
      expect(computeRemainingScheduledHours(now, monthEnd, { ...baseSchedule, mode: 'off' })).toBe(0);
    });

    it('calculates weekly hours accurately over a 7-day UTC span', () => {
      const weekly: WorkerScheduleConfig = {
        ...baseSchedule,
        mode: 'weekly',
        daysOfWeek: [1, 2, 3, 4, 5], // 5 weekdays * 10h = 50h
        startTime: '09:00',
        stopTime: '19:00',
      };
      // 2026-12-06T18:30:00Z = 2026-12-07 00:00 IST (Monday)
      // 2026-12-13T18:30:00Z = 2026-12-14 00:00 IST (next Monday)
      const hours = computeRemainingScheduledHours(
        new Date('2026-12-06T18:30:00.000Z'),
        new Date('2026-12-13T18:30:00.000Z'),
        weekly,
      );
      expect(hours).toBeCloseTo(50, 4);
    });
  });

  describe('validateScheduleInput', () => {
    it('validates date_range ordering and weekly days', () => {
      expect(() =>
        validateScheduleInput({ mode: 'date_range', rangeStartDate: '2026-12-20', rangeEndDate: '2026-12-10' }),
      ).toThrow(/on or before/i);

      expect(() =>
        validateScheduleInput({ mode: 'weekly', enabled: true, daysOfWeek: [] }),
      ).toThrow(/at least one day/i);

      expect(() =>
        validateScheduleInput({ mode: 'daily', startTime: '25:00' }),
      ).toThrow(/Invalid time/i);

      const valid = validateScheduleInput({
        mode: 'date_range',
        rangeStartDate: '2026-12-26',
        rangeEndDate: '2027-01-01',
        rangeAllDay: true,
      });
      expect(valid.mode).toBe('date_range');
      expect(valid.rangeAllDay).toBe(true);
    });
  });

  describe('computeUsedHoursFromEvents', () => {
    it('sums start/stop pairs and ongoing run up to now', () => {
      const mStart = Date.UTC(2026, 11, 1, 0, 0, 0);
      const t1 = mStart + 2 * 3600_000;
      const t2 = mStart + 5 * 3600_000; // 3h
      const t3 = mStart + 10 * 3600_000;
      const now = mStart + 12 * 3600_000; // +2h = 5h
      const res = computeUsedHoursFromEvents(
        [
          { action: 'start', atMs: t1 },
          { action: 'stop', atMs: t2 },
          { action: 'start', atMs: t3 },
        ],
        null,
        mStart,
        now,
      );
      expect(res.usedHours).toBeCloseTo(5, 4);
      expect(res.activeAtNow).toBe(true);
    });
  });

  describe('evaluateAndApplyScheduleTick', () => {
    it('skips auto-start when user manually stopped within the same active window', async () => {
      const mockQuery = jest.fn(async (sql: string) => {
        if (sql.includes('FROM "public"."openwa_worker_schedule"')) {
          return [
            {
              id: 'default',
              enabled: true,
              mode: 'daily',
              timezone: 'Asia/Kolkata',
              start_time: '09:00',
              stop_time: '21:00',
              days_of_week: [1, 2, 3, 4, 5],
              range_start_date: null,
              range_end_date: null,
              range_all_day: true,
              updated_at: '2026-12-26T00:00:00.000Z',
            },
          ];
        }
        if (sql.includes('FROM "public"."openwa_worker_power_log"')) {
          return [
            {
              id: 'ev1',
              action: 'stop',
              source: 'manual',
              note: 'Manual OFF',
              created_at: '2026-12-26T04:00:00.000Z', // 09:30 IST (inside 09:00-21:00)
            },
          ];
        }
        return [];
      }) as never;

      // 10:00 IST = 04:30 UTC (still same window as 09:30 IST)
      const res = await evaluateAndApplyScheduleTick(
        mockQuery,
        'public',
        new Date('2026-12-26T04:30:00.000Z'),
      );
      expect(res.action).toBe('noop');
      expect(res.reason).toMatch(/Manual override/i);
    });
  });
});
