import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { isRemoteWorkerMode } from '../../config/serverless';
import { chatKind } from '../../engine/identity/wa-id';
import type { ChatSummary, Contact, Group, MessageType } from '../../engine/interfaces/whatsapp-engine.interface';
import type { MessageResponseDto } from '../message/dto';

export interface WorkerSendMediaPayload {
  to: string;
  mediaType: 'image' | 'video' | 'audio' | 'document';
  url?: string;
  base64?: string;
  caption?: string;
  mimetype?: string;
  fileName?: string;
  ptt?: boolean;
  quotedMessageId?: string;
}

@Injectable()
export class WorkerBridgeService {
  constructor(@InjectDataSource('data') private readonly dataSource: DataSource) {}

  isActive(): boolean {
    return isRemoteWorkerMode() && this.dataSource.options.type === 'postgres';
  }

  private schema(): string {
    const raw = process.env.POSTGRES_SCHEMA?.trim() || 'public';
    return /^[a-z_][a-z0-9_]*$/.test(raw) ? raw : 'public';
  }

  async enqueueAndWait(
    type: string,
    sessionId: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 20_000,
  ): Promise<Record<string, unknown>> {
    const schema = this.schema();
    // Fail fast when the background daemon is powered off instead of hanging for 20-30s.
    const hb = (await this.dataSource.query(
      `SELECT status FROM "${schema}"."openwa_worker_heartbeats"
       WHERE status = 'online' AND updated_at > NOW() - INTERVAL '90 seconds'
       LIMIT 1`,
    )) as Array<{ status: string }>;
    if (hb.length === 0) {
      throw new ServiceUnavailableException(
        'WhatsApp worker is currently OFF (daily schedule: 9 AM–9 PM IST). Turn it ON from the Dashboard to use this feature.',
      );
    }

    const id = randomUUID();
    await this.dataSource.query(
      `INSERT INTO "${schema}"."openwa_worker_commands" (id, session_id, type, payload, status)
       VALUES ($1, $2, $3, $4::jsonb, 'pending')`,
      [id, sessionId, type, JSON.stringify(payload)],
    );

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = (await this.dataSource.query(
        `SELECT status, result, error FROM "${schema}"."openwa_worker_commands" WHERE id = $1`,
        [id],
      )) as Array<{ status: string; result?: Record<string, unknown> | null; error?: string | null }>;
      const row = rows[0];
      if (row?.status === 'completed') {
        return row.result ?? {};
      }
      if (row?.status === 'failed') {
        throw new BadRequestException(row.error || 'Worker command failed');
      }
      await new Promise<void>(resolve => globalThis.setTimeout(resolve, 500));
    }

    throw new ServiceUnavailableException(
      'WhatsApp worker did not respond in time. Check that the worker is turned ON.',
    );
  }

  async sendText(
    sessionId: string,
    payload: { to: string; text: string; mentions?: string[]; quotedMessageId?: string },
  ): Promise<MessageResponseDto> {
    const res = await this.enqueueAndWait('send_text', sessionId, payload, 25_000);
    return {
      messageId: typeof res.id === 'string' && res.id ? res.id : randomUUID(),
      timestamp: typeof res.timestamp === 'number' ? res.timestamp : Math.floor(Date.now() / 1000),
    };
  }

  async sendMedia(sessionId: string, payload: WorkerSendMediaPayload): Promise<MessageResponseDto> {
    const res = await this.enqueueAndWait('send_media', sessionId, { ...payload }, 30_000);
    return {
      messageId: typeof res.id === 'string' && res.id ? res.id : randomUUID(),
      timestamp: typeof res.timestamp === 'number' ? res.timestamp : Math.floor(Date.now() / 1000),
    };
  }

  async checkNumber(sessionId: string, digits: string): Promise<string | null> {
    const res = await this.enqueueAndWait('check_number', sessionId, { number: digits }, 20_000);
    if (!res.exists) return null;
    return typeof res.whatsappId === 'string' && res.whatsappId ? res.whatsappId : `${digits}@c.us`;
  }

  async getContactLid(sessionId: string, number: string): Promise<string | null> {
    const res = await this.enqueueAndWait('get_contact_lid', sessionId, { number }, 20_000);
    return typeof res.lid === 'string' && res.lid ? res.lid : null;
  }

  async getProfilePicture(sessionId: string, contactId: string): Promise<string | null> {
    const res = await this.enqueueAndWait('get_profile_picture', sessionId, { contactId }, 15_000);
    return typeof res.url === 'string' && res.url ? res.url : null;
  }

  async getGroups(sessionId: string): Promise<Group[]> {
    const res = await this.enqueueAndWait('get_groups', sessionId, {}, 25_000);
    const items = Array.isArray(res.groups) ? (res.groups as Array<Record<string, unknown>>) : [];
    return items.map(g => ({
      id: String(g.id || ''),
      name: String(g.name || g.id || ''),
      participantsCount: typeof g.participantsCount === 'number' ? g.participantsCount : undefined,
      linkedParentJID: typeof g.linkedParentJID === 'string' ? g.linkedParentJID : null,
    }));
  }

  async getGroupInfo(sessionId: string, groupId: string): Promise<Record<string, unknown>> {
    return this.enqueueAndWait('get_group_info', sessionId, { groupId }, 25_000);
  }

  async checkGroupMember(
    sessionId: string,
    groupId: string,
    number: string,
  ): Promise<{
    groupId: string;
    groupName: string;
    number: string;
    inGroup: boolean;
    isAdmin: boolean;
    isSuperAdmin: boolean;
    participantId: string | null;
    lid: string | null;
    matchedBy: 'phone' | 'lid' | null;
    participantsCount: number;
  }> {
    const res = await this.enqueueAndWait('check_group_member', sessionId, { groupId, number }, 25_000);
    return {
      groupId: String(res.groupId || groupId),
      groupName: String(res.groupName || groupId),
      number: String(res.number || number),
      inGroup: Boolean(res.inGroup),
      isAdmin: Boolean(res.isAdmin),
      isSuperAdmin: Boolean(res.isSuperAdmin),
      participantId: typeof res.participantId === 'string' ? res.participantId : null,
      lid: typeof res.lid === 'string' ? res.lid : null,
      matchedBy: res.matchedBy === 'phone' || res.matchedBy === 'lid' ? res.matchedBy : null,
      participantsCount: typeof res.participantsCount === 'number' ? res.participantsCount : 0,
    };
  }

  async getChats(sessionId: string): Promise<ChatSummary[]> {
    const res = await this.enqueueAndWait('get_chats', sessionId, {}, 20_000);
    const items = Array.isArray(res.chats) ? (res.chats as Array<Record<string, unknown>>) : [];
    return items
      .map(c => {
        const id = String(c.id || '');
        const kind = chatKind(id);
        return {
          id,
          name: String(c.name || id.split('@')[0] || id),
          isGroup: kind === 'group',
          kind,
          unreadCount: 0,
          timestamp: typeof c.timestamp === 'number' ? c.timestamp : 0,
          lastMessage: typeof c.lastMessage === 'string' ? c.lastMessage : undefined,
          lastMessageType: typeof c.lastMessageType === 'string' ? (c.lastMessageType as MessageType) : undefined,
          archived: false,
          pinned: false,
          muted: false,
        };
      })
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  async getContacts(sessionId: string): Promise<Contact[]> {
    const res = await this.enqueueAndWait('get_contacts', sessionId, {}, 20_000);
    const items = Array.isArray(res.contacts) ? (res.contacts as Array<Record<string, unknown>>) : [];
    return items.map(c => ({
      id: String(c.id || ''),
      name: typeof c.name === 'string' && c.name ? c.name : undefined,
      pushName: typeof c.pushName === 'string' && c.pushName ? c.pushName : undefined,
      number: String(c.number || ''),
      isMyContact: Boolean(c.isMyContact),
      isBlocked: Boolean(c.isBlocked),
    }));
  }
}
