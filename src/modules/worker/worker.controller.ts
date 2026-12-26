import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Put,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Max, Min } from 'class-validator';
import { RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import {
  buildDefaultScheduleConfig,
  buildEmptyQuotaSnapshot,
  type DaemonPowerAction,
  getWorkerQuotaSnapshot,
  getWorkerSchedule,
  type QueryFn,
  recordPowerEvent,
  saveWorkerSchedule,
  scaleVercelDaemon,
  type WorkerScheduleMode,
} from './daemon-control';

const ALLOWED_COMMAND_TYPES = [
  'ping',
  'start_session',
  'stop_session',
  'logout_session',
  'get_qr',
  'request_pairing_code',
  'send_text',
  'send_media',
  'check_number',
  'get_contact_lid',
  'get_profile_picture',
  'get_groups',
  'get_group_info',
  'check_group_member',
  'get_chats',
  'get_contacts',
] as const;

export type WorkerCommandType = (typeof ALLOWED_COMMAND_TYPES)[number];

export class EnqueueWorkerCommandDto {
  @IsString()
  @IsIn(ALLOWED_COMMAND_TYPES)
  type!: WorkerCommandType;

  @IsOptional()
  @IsString()
  sessionId?: string;

  @IsOptional()
  @IsObject()
  payload?: Record<string, unknown>;
}

export class WorkerPowerDto {
  @IsString()
  @IsIn(['start', 'stop'])
  action!: DaemonPowerAction;
}

export class UpdateWorkerScheduleDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @IsIn(['off', 'daily', 'weekly', 'date_range'])
  mode?: WorkerScheduleMode;

  @IsOptional()
  @IsString()
  timezone?: string;

  @IsOptional()
  @IsString()
  startTime?: string;

  @IsOptional()
  @IsString()
  stopTime?: string;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  daysOfWeek?: number[];

  @IsOptional()
  @IsString()
  rangeStartDate?: string | null;

  @IsOptional()
  @IsString()
  rangeEndDate?: string | null;

  @IsOptional()
  @IsBoolean()
  rangeAllDay?: boolean;
}

function resolveSchema(): string {
  const raw = process.env.POSTGRES_SCHEMA?.trim() || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(raw)) {
    throw new BadRequestException('Invalid POSTGRES_SCHEMA');
  }
  return raw;
}

@ApiTags('worker')
@Controller('worker')
@RequireRole(ApiKeyRole.OPERATOR)
export class WorkerController {
  private ensured = false;

  constructor(@InjectDataSource('data') private readonly dataSource: DataSource) {}

  private isPostgres(): boolean {
    return this.dataSource.options.type === 'postgres';
  }

  private readonly queryFn: QueryFn = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    this.dataSource.query<T[]>(sql, params);

  private async ensureTables(): Promise<void> {
    if (!this.isPostgres()) {
      throw new ServiceUnavailableException(
        'Worker command queue requires PostgreSQL (DATABASE_TYPE=postgres or DATABASE_URL).',
      );
    }
    if (this.ensured) return;
    const s = resolveSchema();
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS "${s}"."openwa_worker_commands" (
        id           UUID PRIMARY KEY,
        session_id   TEXT,
        type         TEXT NOT NULL,
        payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
        status       TEXT NOT NULL DEFAULT 'pending',
        result       JSONB,
        error        TEXT,
        worker_id    TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at   TIMESTAMPTZ,
        completed_at TIMESTAMPTZ
      )
    `);
    await this.dataSource.query(`
      CREATE INDEX IF NOT EXISTS "IDX_openwa_worker_commands_status_created"
      ON "${s}"."openwa_worker_commands" (status, created_at)
    `);
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS "${s}"."openwa_worker_heartbeats" (
        worker_id       TEXT PRIMARY KEY,
        status          TEXT NOT NULL,
        active_sessions JSONB NOT NULL DEFAULT '[]'::jsonb,
        uptime_sec      INTEGER NOT NULL DEFAULT 0,
        memory_mb       INTEGER NOT NULL DEFAULT 0,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    this.ensured = true;
  }

  @Get('quota')
  @ApiOperation({ summary: 'Get live worker daemon state, active schedule, and monthly Hobby quota breakdown' })
  @ApiResponse({ status: 200, description: 'Worker quota snapshot' })
  async getQuota() {
    if (!this.isPostgres()) {
      return buildEmptyQuotaSnapshot(false);
    }
    await this.ensureTables();
    return getWorkerQuotaSnapshot(this.queryFn, resolveSchema());
  }

  @Get('schedule')
  @ApiOperation({ summary: 'Get the current custom worker auto-ON/OFF schedule' })
  @ApiResponse({ status: 200, description: 'Current worker schedule configuration' })
  async getSchedule() {
    if (!this.isPostgres()) {
      return buildDefaultScheduleConfig();
    }
    await this.ensureTables();
    return getWorkerSchedule(this.queryFn, resolveSchema());
  }

  @Put('schedule')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save custom worker auto-ON/OFF schedule (daily, weekly, date range, or off)' })
  @ApiResponse({ status: 200, description: 'Updated schedule and recalculated quota snapshot' })
  async updateSchedule(@Body() dto: UpdateWorkerScheduleDto) {
    await this.ensureTables();
    const s = resolveSchema();
    try {
      const schedule = await saveWorkerSchedule(this.queryFn, s, dto);
      const quota = await getWorkerQuotaSnapshot(this.queryFn, s);
      return { schedule, quota };
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  @Post('power')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manually start or stop the background Baileys worker daemon via Vercel API' })
  @ApiResponse({ status: 200, description: 'Daemon scaled and quota snapshot refreshed' })
  async setPower(@Body() dto: WorkerPowerDto) {
    let scaled: { ok: boolean; count: number; status: number };
    try {
      scaled = await scaleVercelDaemon(dto.action);
    } catch (err) {
      throw new ServiceUnavailableException(err instanceof Error ? err.message : String(err));
    }

    if (this.isPostgres()) {
      await this.ensureTables();
      const s = resolveSchema();
      await recordPowerEvent(
        this.queryFn,
        s,
        dto.action,
        'manual',
        dto.action === 'start' ? 'Manual ON from dashboard/API' : 'Manual OFF from dashboard/API',
      );
      const quota = await getWorkerQuotaSnapshot(this.queryFn, s);
      return { ...scaled, action: dto.action, quota };
    }

    return {
      ...scaled,
      action: dto.action,
      quota: {
        ...buildEmptyQuotaSnapshot(false),
        currentState: dto.action === 'start' ? 'running' : 'stopped',
      },
    };
  }

  @Get('status')
  @ApiOperation({ summary: 'List active background Baileys worker heartbeats and queue counts' })
  @ApiResponse({ status: 200, description: 'Worker status summary' })
  async getStatus() {
    await this.ensureTables();
    const s = resolveSchema();
    const [workers, counts] = await Promise.all([
      this.dataSource.query<
        Array<{
          worker_id: string;
          status: string;
          active_sessions: unknown;
          uptime_sec: number;
          memory_mb: number;
          updated_at: string;
        }>
      >(
        `SELECT worker_id, status, active_sessions, uptime_sec, memory_mb, updated_at FROM "${s}"."openwa_worker_heartbeats" ORDER BY updated_at DESC`,
      ),
      this.dataSource.query<Array<{ status: string; count: string }>>(
        `SELECT status, COUNT(*)::text AS count FROM "${s}"."openwa_worker_commands" GROUP BY status`,
      ),
    ]);

    const queueCounts: Record<string, number> = { pending: 0, processing: 0, completed: 0, failed: 0 };
    for (const row of counts) {
      queueCounts[row.status] = Number(row.count);
    }

    return {
      workers: workers.map(w => ({
        workerId: w.worker_id,
        status: w.status,
        activeSessions: w.active_sessions,
        uptimeSec: w.uptime_sec,
        memoryMb: w.memory_mb,
        updatedAt: w.updated_at,
        healthy: w.status === 'online' && Date.now() - new Date(w.updated_at).getTime() < 60_000,
      })),
      queue: queueCounts,
    };
  }

  @Post('commands')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Enqueue a command for the background Baileys worker daemon' })
  @ApiResponse({ status: 202, description: 'Command queued' })
  async enqueueCommand(@Body() dto: EnqueueWorkerCommandDto) {
    await this.ensureTables();
    const s = resolveSchema();
    const id = randomUUID();
    await this.dataSource.query(
      `INSERT INTO "${s}"."openwa_worker_commands" (id, session_id, type, payload, status)
       VALUES ($1, $2, $3, $4::jsonb, 'pending')`,
      [id, dto.sessionId ?? null, dto.type, JSON.stringify(dto.payload ?? {})],
    );
    return { id, status: 'pending', type: dto.type, sessionId: dto.sessionId ?? null };
  }

  @Get('commands/:id')
  @ApiOperation({ summary: 'Check the status and result of a queued worker command' })
  @ApiResponse({ status: 200, description: 'Command state' })
  async getCommand(@Param('id') id: string) {
    await this.ensureTables();
    const s = resolveSchema();
    const rows = await this.dataSource.query<
      Array<{
        id: string;
        session_id: string | null;
        type: string;
        status: string;
        result: unknown;
        error: string | null;
        worker_id: string | null;
        created_at: string;
        started_at: string | null;
        completed_at: string | null;
      }>
    >(
      `SELECT id, session_id, type, status, result, error, worker_id, created_at, started_at, completed_at
       FROM "${s}"."openwa_worker_commands" WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Worker command ${id} not found`);
    }
    const r = rows[0];
    return {
      id: r.id,
      sessionId: r.session_id,
      type: r.type,
      status: r.status,
      result: r.result,
      error: r.error,
      workerId: r.worker_id,
      createdAt: r.created_at,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    };
  }
}
