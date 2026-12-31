import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AccountStatus, Prisma, PublishJobStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../queue/redis.service';
import { AuditService } from '../audit/audit.service';
import { EXTENSION_CONNECTOR_KEY } from '../connectors/extension/extension-delivery';
import { deviceCanRunAccount, object, sessionOf } from './extension-account-session.service';
import { EXTENSION_ACCOUNT, claimableExtensionJobs } from './stale-claims';
import { DEFAULT_KEEPALIVE_HOURS, KEEPALIVE_INTERVALS, SESSION_KEEPALIVE_SETTING_KEY, keepAliveHoursOf, parseKeepAliveHours } from './session-keepalive-setting';

/**
 * Keeps every Chrome-delivered account signed in. Every few hours the extension opens each
 * site once while it has no post to publish: an ordinary visit renews most sessions, and only
 * a session that has ended is signed in again with the saved password, Google account or 2FA
 * key. The runs are ordinary login checks (source "keepalive"), one at a time per Chrome.
 *
 * An account whose sign-in needs a person (CAPTCHA, a phone or e-mail prompt, a wrong password)
 * is RECONNECT_REQUIRED: its posts wait instead of failing one by one, the web and the chat say
 * so, and they go out by themselves once a check signs in again.
 */
export { SESSION_KEEPALIVE_SETTING_KEY, KEEPALIVE_INTERVALS, DEFAULT_KEEPALIVE_HOURS, parseKeepAliveHours };
/** First automatic retry after a failed sign-in, and the re-check while posts wait for a person. */
export const KEEPALIVE_RETRY_MS = 60 * 60_000;
/**
 * Failed sign-ins in a row (a manual Test included) after which automatic runs only look for a
 * session restored by hand: they no longer send a password or a 2FA code, so a wrong password
 * or a site that keeps asking for a CAPTCHA never locks the account.
 */
export const KEEPALIVE_MAX_LOGINS = 3;
/** A Chrome that has not polled for this long is offline: nothing is queued for it. */
const DEVICE_ONLINE_MS = 10 * 60_000;
/** The "waiting for a sign-in" note on a held post is refreshed this often; the web shows it while recent. */
const HOLD_NOTE_REFRESH_MS = 5 * 60_000;
/** A post an older extension cannot take (see ExtensionAgentService.noteUnsupported) is not work for that Chrome. */
const UNSUPPORTED_NOTE_MS = 15 * 60_000;
/** Checks read per run to know each account's recent results. */
const CHECK_HISTORY_DAYS = 30;
const MAX_HOLD_NOTES_PER_RUN = 50;
const LOCK_KEY = 'maintenance:extension-session-keepalive';
const HOUR_MS = 3_600_000;

export type KeepAliveSource = 'manual' | 'keepalive';

export interface KeepAliveCheck {
  status: string;
  verifyOnly: boolean;
  createdAt: Date;
}

export interface KeepAlivePlan {
  /** A run should be queued now. */
  due: boolean;
  /** When the next run is due; null while a check is queued or running, or when the keep-alive is off. */
  dueAt: Date | null;
  /** The next run only looks for a session restored by hand (no password or 2FA code). */
  verifyOnly: boolean;
  /** The account is signed out as far as the server knows. */
  failing: boolean;
}

const FINISHED = new Set(['AUTHENTICATED', 'NEEDS_ACTION']);
const PENDING = new Set(['QUEUED', 'RUNNING']);

/**
 * When the next keep-alive run of one account is due. `checks` are its login checks, newest
 * first. A signed-in account is visited one interval after it was last seen signed in (a check
 * or a published post). A failing one is tried again after an hour, then after an interval;
 * after KEEPALIVE_MAX_LOGINS failed sign-ins it is only re-checked, hourly while posts wait.
 */
export function keepAlivePlan(input: {
  now: Date;
  intervalHours: number;
  checks: KeepAliveCheck[];
  lastPublishedAt?: Date | null;
  signedOut?: boolean;
  postsWaiting?: boolean;
}): KeepAlivePlan {
  const { now, intervalHours, checks } = input;
  const finished = checks.filter((check) => FINISHED.has(check.status));
  const last = finished[0];
  const publishedSince = Boolean(input.lastPublishedAt && last && input.lastPublishedAt > last.createdAt);
  const failing = input.signedOut === true || (last?.status === 'NEEDS_ACTION' && !publishedSince);
  if (!intervalHours) return { due: false, dueAt: null, verifyOnly: false, failing };
  const interval = intervalHours * HOUR_MS;
  let dueAt: number;
  let verifyOnly = false;
  if (!failing) {
    dueAt = Math.max(last?.createdAt.getTime() ?? 0, input.lastPublishedAt?.getTime() ?? 0) + interval;
  } else {
    const streak = finished.findIndex((check) => check.status !== 'NEEDS_ACTION');
    const failures = streak === -1 ? finished : finished.slice(0, streak);
    const logins = failures.filter((check) => !check.verifyOnly).length;
    verifyOnly = logins >= KEEPALIVE_MAX_LOGINS;
    const wait = verifyOnly ? (input.postsWaiting ? KEEPALIVE_RETRY_MS : interval) : logins <= 1 ? KEEPALIVE_RETRY_MS : interval;
    dueAt = (last?.createdAt.getTime() ?? 0) + wait;
  }
  if (checks.some((check) => PENDING.has(check.status))) return { due: false, dueAt: null, verifyOnly, failing };
  return { due: dueAt <= now.getTime(), dueAt: new Date(dueAt), verifyOnly, failing };
}

type AccountLike = { id: string; status?: string; enabled?: boolean; settings: unknown };

/** Chrome-delivered, bound to a Chrome profile, selected for import and allowed to post: the keep-alive looks after it. */
export function keptAlive(account: AccountLike): boolean {
  const settings = object(account.settings);
  return account.enabled !== false && settings.delivery === EXTENSION_CONNECTOR_KEY && Boolean(sessionOf(settings))
    && object(settings.extensionImport).selected !== false && object(settings.extensionSetup).status !== 'ACCESS_RESTRICTED';
}

/** Signed out as far as the server knows: the last sign-in check of this Chrome session failed. */
function signedOut(account: AccountLike): boolean {
  return account.status === AccountStatus.RECONNECT_REQUIRED && keptAlive(account);
}

/** The latest "this Chrome's extension cannot take this post" note names this device and is recent. */
function unsupportedHere(metadata: unknown, deviceId: string, now: number): boolean {
  const note = object(object(metadata).extensionUnsupported);
  const at = typeof note.at === 'string' ? Date.parse(note.at) : Number.NaN;
  return note.deviceId === deviceId && now - at < UNSUPPORTED_NOTE_MS;
}

export interface KeepAliveInfo {
  nextAt: string | null;
  verifyOnly: boolean;
  failing: boolean;
  /** Posts of this account waiting for a sign-in (only while the keep-alive is on). */
  heldPosts: number;
}

@Injectable()
export class SessionKeepAliveService {
  private readonly logger = new Logger(SessionKeepAliveService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  // ---- settings ----------------------------------------------------------------

  async settings() {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: SESSION_KEEPALIVE_SETTING_KEY } });
    return {
      intervalHours: keepAliveHoursOf(row),
      options: [...KEEPALIVE_INTERVALS],
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  async intervalHours(): Promise<number> {
    return (await this.settings()).intervalHours;
  }

  async update(intervalHours: number, actorId?: string) {
    if (!(KEEPALIVE_INTERVALS as readonly number[]).includes(intervalHours)) {
      throw new BadRequestException(`Chu kỳ tự giữ đăng nhập chỉ nhận ${KEEPALIVE_INTERVALS.filter(Boolean).join(', ')} giờ hoặc 0 (tắt).`);
    }
    const before = await this.intervalHours();
    const value = { intervalHours } as Prisma.InputJsonObject;
    await this.prisma.systemSetting.upsert({
      where: { key: SESSION_KEEPALIVE_SETTING_KEY },
      create: { key: SESSION_KEEPALIVE_SETTING_KEY, value, secret: false, description: 'Tự giữ đăng nhập các tài khoản đăng bằng tiện ích Chrome' },
      update: { value, secret: false },
    });
    // Turned off: runs not started yet are dropped; one already running finishes as usual.
    if (!intervalHours) await this.prisma.extensionLoginCheck.deleteMany({ where: { source: 'keepalive', status: 'QUEUED' } });
    await this.audit?.recordBestEffort({ actorId, action: 'EXTENSION_KEEPALIVE_UPDATED', entityType: 'system_setting',
      entityId: SESSION_KEEPALIVE_SETTING_KEY, before: { intervalHours: before }, after: { intervalHours } });
    return this.settings();
  }

  // ---- holding posts and yielding to them ---------------------------------------

  /** Accounts whose posts wait for a sign-in instead of being handed to Chrome (none while the keep-alive is off). */
  async heldAccountIds(accounts: AccountLike[]): Promise<Set<string>> {
    const held = accounts.filter(signedOut);
    if (!held.length || !(await this.intervalHours())) return new Set();
    return new Set(held.map((account) => account.id));
  }

  /**
   * True while this Chrome has a post to publish: one it is working on, or one waiting that it
   * can take. Keep-alive runs wait for these; a manual Test does not.
   */
  async devicePostWork(device: { id: string; ownerId: string }, now = new Date()): Promise<boolean> {
    const inFlight = await this.prisma.publishJob.count({ where: {
      status: PublishJobStatus.NEEDS_ACTION, lockedAt: { not: null }, lastErrorCode: null, extensionClaimDeviceId: device.id,
    } });
    if (inFlight) return true;
    const [accounts, deviceCount] = await Promise.all([
      this.prisma.platformAccount.findMany({ where: { ownerId: device.ownerId, enabled: true, ...EXTENSION_ACCOUNT }, select: { id: true, status: true, settings: true } }),
      this.prisma.extensionDevice.count({ where: { ownerId: device.ownerId, revokedAt: null } }),
    ]);
    const runnable = accounts.filter((account) => deviceCanRunAccount(account, device.id, accounts, deviceCount, 1));
    const held = await this.heldAccountIds(runnable);
    const ids = runnable.filter((account) => !held.has(account.id)).map((account) => account.id);
    if (!ids.length) return false;
    const jobs = await this.prisma.publishJob.findMany({
      where: { ...claimableExtensionJobs(device.ownerId), platformAccountId: { in: ids } },
      take: 50,
      select: { attempts: { orderBy: { attemptNumber: 'desc' }, take: 1, select: { responseMetadata: true } } },
    });
    return jobs.some((job) => !unsupportedHere(job.attempts[0]?.responseMetadata, device.id, now.getTime()));
  }

  // ---- what the web shows ---------------------------------------------------------

  /** Next run and held posts of each account the keep-alive looks after (others are left out). */
  async describe(ownerId: string, accounts: Array<AccountLike & { checks: KeepAliveCheck[] }>, now = new Date()): Promise<Map<string, KeepAliveInfo>> {
    const kept = accounts.filter(keptAlive);
    const result = new Map<string, KeepAliveInfo>();
    if (!kept.length) return result;
    const ids = kept.map((account) => account.id);
    const [intervalHours, published, waiting] = await Promise.all([
      this.intervalHours(),
      this.lastPublished(ids),
      this.waitingPosts(ownerId, ids),
    ]);
    for (const account of kept) {
      const posts = waiting.get(account.id) ?? 0;
      const plan = keepAlivePlan({ now, intervalHours, checks: account.checks, lastPublishedAt: published.get(account.id),
        signedOut: signedOut(account), postsWaiting: posts > 0 });
      result.set(account.id, {
        nextAt: plan.dueAt && plan.dueAt < now ? now.toISOString() : plan.dueAt?.toISOString() ?? null,
        verifyOnly: plan.verifyOnly,
        failing: plan.failing,
        heldPosts: intervalHours && signedOut(account) ? posts : 0,
      });
    }
    return result;
  }

  // ---- the run --------------------------------------------------------------------

  @Cron('0 */2 * * * *', { name: 'extension-session-keepalive', waitForCompletion: true })
  async keepAliveJob(): Promise<void> {
    let token: string | null = null;
    try {
      token = this.redis ? await this.redis.acquireLock(LOCK_KEY, 110_000) : randomUUID();
      if (!token) return;
      await this.queueDue();
    } catch (error) {
      this.logger.error(`Session keep-alive failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      if (token && this.redis) await this.redis.releaseLock(LOCK_KEY, token).catch(() => undefined);
    }
  }

  /**
   * For each Chrome that is online and has no check queued or running: notes why held posts wait,
   * then queues the run of its most overdue account. One run at a time per Chrome keeps sign-ins
   * spread out (many at once draw CAPTCHAs). Returns how many runs were queued.
   */
  async queueDue(now = new Date()): Promise<number> {
    const intervalHours = await this.intervalHours();
    if (!intervalHours) return 0;
    const devices = await this.prisma.extensionDevice.findMany({
      where: { revokedAt: null, lastSeenAt: { gte: new Date(now.getTime() - DEVICE_ONLINE_MS) }, owner: { enabled: true } },
      select: { id: true, ownerId: true },
    });
    let queued = 0;
    for (const device of devices) {
      try {
        if (await this.queueForDevice(device, intervalHours, now)) queued += 1;
      } catch (error) {
        // One Chrome's failure (a bad row, a lost connection) must not stop the others.
        this.logger.warn(`Session keep-alive skipped Chrome ${device.id}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    return queued;
  }

  /** One Chrome: notes on its held posts, then the run of its most overdue account. True when a run was queued. */
  private async queueForDevice(device: { id: string; ownerId: string }, intervalHours: number, now: Date): Promise<boolean> {
    const accounts = (await this.prisma.platformAccount.findMany({
      where: { ownerId: device.ownerId, enabled: true, AND: [EXTENSION_ACCOUNT, { settings: { path: ['extensionSession', 'deviceId'], equals: device.id } }] },
      select: { id: true, status: true, enabled: true, settings: true },
    })).filter((account) => keptAlive(account) && sessionOf(account.settings)?.deviceId === device.id);
    if (!accounts.length) return false;
    const ids = accounts.map((account) => account.id);
    const [checks, published, waiting] = await Promise.all([
      this.prisma.extensionLoginCheck.findMany({
        where: { platformAccountId: { in: ids }, createdAt: { gte: new Date(now.getTime() - CHECK_HISTORY_DAYS * 24 * HOUR_MS) } },
        orderBy: { createdAt: 'desc' },
        select: { platformAccountId: true, status: true, verifyOnly: true, createdAt: true, message: true },
      }),
      this.lastPublished(ids),
      this.waitingPosts(device.ownerId, ids),
    ]);
    const history = new Map<string, typeof checks>();
    for (const check of checks) history.set(check.platformAccountId, [...(history.get(check.platformAccountId) ?? []), check]);
    await this.noteHeld(device.ownerId, accounts.filter(signedOut).map((account) => ({ id: account.id, last: history.get(account.id)?.find((check) => FINISHED.has(check.status)) })), now);
    if (await this.prisma.extensionLoginCheck.count({ where: { deviceId: device.id, status: { in: [...PENDING] } } })) return false;
    const next = accounts
      .map((account) => ({ account, plan: keepAlivePlan({ now, intervalHours, checks: history.get(account.id) ?? [],
        lastPublishedAt: published.get(account.id), signedOut: signedOut(account), postsWaiting: (waiting.get(account.id) ?? 0) > 0 }) }))
      .filter(({ plan }) => plan.due)
      .sort((a, b) => a.plan.dueAt!.getTime() - b.plan.dueAt!.getTime())[0];
    return Boolean(next && await this.queueRun(device, next.account.id, next.plan.verifyOnly));
  }

  /** Queues one run under the same lock as a manual Test, unless a check got there first. */
  private async queueRun(device: { id: string; ownerId: string }, accountId: string, verifyOnly: boolean): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${device.ownerId}, 7302))::text`;
      const active = await tx.extensionLoginCheck.count({ where: { OR: [{ platformAccountId: accountId }, { deviceId: device.id }], status: { in: [...PENDING] } } });
      if (active) return false;
      await tx.extensionLoginCheck.create({ data: { batchId: randomUUID(), platformAccountId: accountId, deviceId: device.id,
        source: 'keepalive', verifyOnly, method: 'configured', tryFallback: false } });
      return true;
    });
  }

  /**
   * Says on each held post why it waits (the last sign-in check's message), in the details of its
   * latest attempt, like the "extension too old" note. Refreshed every few minutes; the web
   * shows it while it is recent and the post is not claimed.
   */
  private async noteHeld(ownerId: string, held: Array<{ id: string; last?: { message: string | null; createdAt: Date } }>, now: Date) {
    if (!held.length) return;
    const lastOf = new Map(held.map((account) => [account.id, account.last]));
    const jobs = await this.prisma.publishJob.findMany({
      where: { ...claimableExtensionJobs(ownerId), platformAccountId: { in: [...lastOf.keys()] } },
      orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
      take: MAX_HOLD_NOTES_PER_RUN,
      select: { platformAccountId: true, attempts: { orderBy: { attemptNumber: 'desc' }, take: 1, select: { id: true, responseMetadata: true } } },
    });
    for (const job of jobs) {
      const attempt = job.attempts[0];
      if (!attempt) continue;
      const last = lastOf.get(job.platformAccountId);
      const message = last?.message?.trim().slice(0, 300) || null;
      const metadata = object(attempt.responseMetadata);
      const previous = object(metadata.extensionHeld);
      const notedAt = typeof previous.at === 'string' ? Date.parse(previous.at) : Number.NaN;
      if (previous.message === message && now.getTime() - notedAt < HOLD_NOTE_REFRESH_MS) continue;
      await this.prisma.publishAttempt.update({ where: { id: attempt.id }, data: { responseMetadata: { ...metadata,
        extensionHeld: { at: now.toISOString(), message, checkedAt: last?.createdAt.toISOString() ?? null } } } });
    }
  }

  private async lastPublished(ids: string[]): Promise<Map<string, Date>> {
    const rows = await this.prisma.publishedPost.groupBy({ by: ['platformAccountId'], where: { platformAccountId: { in: ids } }, _max: { publishedAt: true } });
    return new Map(rows.flatMap((row) => row._max.publishedAt ? [[row.platformAccountId, row._max.publishedAt] as const] : []));
  }

  private async waitingPosts(ownerId: string, ids: string[]): Promise<Map<string, number>> {
    const jobs = await this.prisma.publishJob.findMany({ where: { ...claimableExtensionJobs(ownerId), platformAccountId: { in: ids } }, select: { platformAccountId: true } });
    const counts = new Map<string, number>();
    for (const job of jobs) counts.set(job.platformAccountId, (counts.get(job.platformAccountId) ?? 0) + 1);
    return counts;
  }
}
