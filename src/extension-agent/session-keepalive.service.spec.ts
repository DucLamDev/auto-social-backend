import { AccountStatus } from '@prisma/client';
import { KEEPALIVE_RETRY_MS, SessionKeepAliveService, keepAlivePlan, type KeepAliveCheck } from './session-keepalive.service';

const HOUR = 3_600_000;
const now = new Date('2026-12-19T12:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const check = (status: string, at: Date, verifyOnly = false): KeepAliveCheck => ({ status, createdAt: at, verifyOnly });

describe('keepAlivePlan', () => {
  it('visits a signed-in account one interval after it was last seen signed in', () => {
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('AUTHENTICATED', ago(13 * HOUR))] })).toMatchObject({ due: true, verifyOnly: false, failing: false });
    const recent = keepAlivePlan({ now, intervalHours: 12, checks: [check('AUTHENTICATED', ago(2 * HOUR))] });
    expect(recent).toMatchObject({ due: false, failing: false });
    expect(recent.dueAt?.toISOString()).toBe(new Date(now.getTime() + 10 * HOUR).toISOString());
    // A published post proves the session as well as a check does.
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('AUTHENTICATED', ago(20 * HOUR))], lastPublishedAt: ago(HOUR) }).due).toBe(false);
    // Never checked: due at once.
    expect(keepAlivePlan({ now, intervalHours: 6, checks: [] })).toMatchObject({ due: true, verifyOnly: false });
  });

  it('queues nothing while a check is queued or running, nor when the keep-alive is off', () => {
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('QUEUED', ago(1)), check('AUTHENTICATED', ago(30 * HOUR))] })).toMatchObject({ due: false, dueAt: null });
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('RUNNING', ago(1))] }).due).toBe(false);
    expect(keepAlivePlan({ now, intervalHours: 0, checks: [] })).toMatchObject({ due: false, dueAt: null });
  });

  it('retries a failed sign-in after an hour, then after an interval, then only looks for a session restored by hand', () => {
    const first = [check('NEEDS_ACTION', ago(30 * 60_000)), check('AUTHENTICATED', ago(40 * HOUR))];
    expect(keepAlivePlan({ now, intervalHours: 12, checks: first })).toMatchObject({ due: false, failing: true, verifyOnly: false });
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('NEEDS_ACTION', ago(KEEPALIVE_RETRY_MS + 1))] })).toMatchObject({ due: true, verifyOnly: false });

    const second = [check('NEEDS_ACTION', ago(2 * HOUR)), check('NEEDS_ACTION', ago(4 * HOUR))];
    expect(keepAlivePlan({ now, intervalHours: 12, checks: second }).due).toBe(false);
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('NEEDS_ACTION', ago(13 * HOUR)), check('NEEDS_ACTION', ago(15 * HOUR))] })).toMatchObject({ due: true, verifyOnly: false });

    const exhausted = [check('NEEDS_ACTION', ago(2 * HOUR)), check('NEEDS_ACTION', ago(14 * HOUR)), check('NEEDS_ACTION', ago(15 * HOUR))];
    // Posts are waiting: an hourly look for a session restored by hand, never a password.
    expect(keepAlivePlan({ now, intervalHours: 12, checks: exhausted, postsWaiting: true })).toMatchObject({ due: true, verifyOnly: true, failing: true });
    expect(keepAlivePlan({ now, intervalHours: 12, checks: exhausted, postsWaiting: false })).toMatchObject({ due: false, verifyOnly: true });
    // Session-only looks do not count as sign-in attempts.
    const looked = [check('NEEDS_ACTION', ago(2 * HOUR), true), check('NEEDS_ACTION', ago(3 * HOUR), true), check('NEEDS_ACTION', ago(14 * HOUR))];
    expect(keepAlivePlan({ now, intervalHours: 12, checks: looked })).toMatchObject({ due: true, verifyOnly: false });
  });

  it('counts a post published after the failure as signed in, and a signed-out account as failing', () => {
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('NEEDS_ACTION', ago(3 * HOUR))], lastPublishedAt: ago(2 * HOUR) })).toMatchObject({ failing: false, due: false });
    expect(keepAlivePlan({ now, intervalHours: 12, checks: [check('AUTHENTICATED', ago(2 * HOUR))], signedOut: true })).toMatchObject({ failing: true, due: true, verifyOnly: false });
  });
});

const deviceSession = (deviceId = 'dev-1') => ({ deviceId, expectedUsername: 'vpsttt', origin: 'https://forum.test', autoLogin: true });
const kept = (id: string, extra: Record<string, unknown> = {}, status: AccountStatus = AccountStatus.CONNECTED) => ({
  id, status, enabled: true, settings: { delivery: 'extension', extensionEngine: 'discourse', extensionTargetUrl: 'https://forum.test/new-topic', extensionSession: deviceSession(), ...extra },
});

function setup(intervalHours?: number) {
  const tx = { $queryRaw: jest.fn(), extensionLoginCheck: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) } };
  const prisma = {
    systemSetting: { findUnique: jest.fn().mockResolvedValue(intervalHours === undefined ? null : { key: 'extension.sessionKeepAlive', value: { intervalHours }, secret: false, updatedAt: now }),
      upsert: jest.fn().mockResolvedValue({}) },
    extensionDevice: { findMany: jest.fn().mockResolvedValue([{ id: 'dev-1', ownerId: 'owner-1' }]), count: jest.fn().mockResolvedValue(1) },
    platformAccount: { findMany: jest.fn().mockResolvedValue([]) },
    extensionLoginCheck: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0), deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    publishedPost: { groupBy: jest.fn().mockResolvedValue([]) },
    publishJob: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    publishAttempt: { update: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)),
  };
  const audit = { recordBestEffort: jest.fn() };
  const service = new SessionKeepAliveService(prisma as never, undefined, audit as never);
  return { service, prisma, tx, audit };
}

describe('SessionKeepAliveService.queueDue', () => {
  it('queues one run per online Chrome, for its most overdue account, as an automatic sign-in check', async () => {
    const { service, prisma, tx } = setup();
    prisma.platformAccount.findMany.mockResolvedValue([
      kept('fresh'), kept('stale'), kept('older'),
      kept('not-selected', { extensionImport: { selected: false } }),
      kept('restricted', { extensionSetup: { status: 'ACCESS_RESTRICTED' } }),
      kept('other-chrome', { extensionSession: deviceSession('dev-2') }),
    ]);
    prisma.extensionLoginCheck.findMany.mockResolvedValue([
      { platformAccountId: 'fresh', status: 'AUTHENTICATED', verifyOnly: false, createdAt: ago(HOUR), message: null },
      { platformAccountId: 'stale', status: 'AUTHENTICATED', verifyOnly: false, createdAt: ago(13 * HOUR), message: null },
      { platformAccountId: 'older', status: 'AUTHENTICATED', verifyOnly: false, createdAt: ago(20 * HOUR), message: null },
    ]);

    await expect(service.queueDue(now)).resolves.toBe(1);

    const devices = (prisma.extensionDevice.findMany.mock.calls[0] as [{ where: Record<string, unknown> }])[0];
    expect(devices.where).toMatchObject({ revokedAt: null, lastSeenAt: { gte: ago(10 * 60_000) } });
    expect(tx.extensionLoginCheck.create).toHaveBeenCalledTimes(1);
    const created = (tx.extensionLoginCheck.create.mock.calls[0] as [{ data: Record<string, unknown> }])[0];
    expect(created.data).toMatchObject({ platformAccountId: 'older', deviceId: 'dev-1', source: 'keepalive', verifyOnly: false, method: 'configured', tryFallback: false });
  });

  it('waits while this Chrome has a check queued or running, and does nothing when turned off', async () => {
    const { service, prisma, tx } = setup();
    prisma.platformAccount.findMany.mockResolvedValue([kept('stale')]);
    prisma.extensionLoginCheck.count.mockResolvedValue(1);
    await expect(service.queueDue(now)).resolves.toBe(0);
    expect(tx.extensionLoginCheck.create).not.toHaveBeenCalled();

    const off = setup(0);
    await expect(off.service.queueDue(now)).resolves.toBe(0);
    expect(off.prisma.extensionDevice.findMany).not.toHaveBeenCalled();
  });

  it('keeps going with the other Chromes when one of them fails', async () => {
    const { service, prisma, tx } = setup();
    prisma.extensionDevice.findMany.mockResolvedValue([{ id: 'dev-1', ownerId: 'owner-1' }, { id: 'dev-2', ownerId: 'owner-1' }]);
    prisma.platformAccount.findMany
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce([kept('second', { extensionSession: deviceSession('dev-2') })]);

    await expect(service.queueDue(now)).resolves.toBe(1);
    const created = (tx.extensionLoginCheck.create.mock.calls[0] as [{ data: Record<string, unknown> }])[0];
    expect(created.data).toMatchObject({ platformAccountId: 'second', deviceId: 'dev-2', source: 'keepalive' });
  });

  it('never queues a second run when a Test got there first', async () => {
    const { service, prisma, tx } = setup();
    prisma.platformAccount.findMany.mockResolvedValue([kept('stale')]);
    tx.extensionLoginCheck.count.mockResolvedValue(1);
    await expect(service.queueDue(now)).resolves.toBe(0);
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.extensionLoginCheck.create).not.toHaveBeenCalled();
  });

  it('only looks for a restored session after three failed sign-ins, and says on each held post why it waits', async () => {
    const { service, prisma, tx } = setup(12);
    prisma.platformAccount.findMany.mockResolvedValue([kept('signed-out', {}, AccountStatus.RECONNECT_REQUIRED)]);
    prisma.extensionLoginCheck.findMany.mockResolvedValue([2, 14, 15].map((hours) => ({
      platformAccountId: 'signed-out', status: 'NEEDS_ACTION', verifyOnly: false, createdAt: ago(hours * HOUR), message: 'Nền tảng yêu cầu email, điện thoại, passkey hoặc xác nhận thiết bị; đây không phải mã TOTP.',
    })));
    prisma.publishJob.findMany.mockResolvedValue([{ platformAccountId: 'signed-out', attempts: [{ id: 'att-1', responseMetadata: { extensionQueued: true } }] }]);

    await service.queueDue(now);

    const created = (tx.extensionLoginCheck.create.mock.calls[0] as [{ data: Record<string, unknown> }])[0];
    expect(created.data).toMatchObject({ platformAccountId: 'signed-out', verifyOnly: true, source: 'keepalive' });
    const noted = (prisma.publishAttempt.update.mock.calls[0] as [{ where: { id: string }; data: { responseMetadata: Record<string, unknown> } }])[0];
    expect(noted.where).toEqual({ id: 'att-1' });
    expect(noted.data.responseMetadata).toEqual({ extensionQueued: true, extensionHeld: {
      at: now.toISOString(), checkedAt: ago(2 * HOUR).toISOString(), message: 'Nền tảng yêu cầu email, điện thoại, passkey hoặc xác nhận thiết bị; đây không phải mã TOTP.',
    } });

    // A recent identical note is kept as it is.
    prisma.publishJob.findMany.mockResolvedValue([{ platformAccountId: 'signed-out', attempts: [{ id: 'att-1', responseMetadata: noted.data.responseMetadata }] }]);
    await service.queueDue(new Date(now.getTime() + 60_000));
    expect(prisma.publishAttempt.update).toHaveBeenCalledTimes(1);
  });
});

describe('SessionKeepAliveService holding and yielding', () => {
  it('holds only signed-out, Chrome-bound accounts, and nothing while the keep-alive is off', async () => {
    const { service } = setup();
    const accounts = [kept('signed-out', {}, AccountStatus.RECONNECT_REQUIRED), kept('fine'),
      { id: 'legacy', status: AccountStatus.RECONNECT_REQUIRED, settings: { delivery: 'extension' } }];
    await expect(service.heldAccountIds(accounts)).resolves.toEqual(new Set(['signed-out']));
    await expect(setup(0).service.heldAccountIds(accounts)).resolves.toEqual(new Set());
  });

  it('counts a post in progress or one this Chrome can take as work, not a held post or one its extension cannot take', async () => {
    const { service, prisma } = setup();
    prisma.publishJob.count.mockResolvedValue(1);
    await expect(service.devicePostWork({ id: 'dev-1', ownerId: 'owner-1' }, now)).resolves.toBe(true);

    prisma.publishJob.count.mockResolvedValue(0);
    prisma.platformAccount.findMany.mockResolvedValue([kept('fine'), kept('signed-out', {}, AccountStatus.RECONNECT_REQUIRED)]);
    prisma.publishJob.findMany.mockResolvedValue([{ attempts: [{ responseMetadata: { extensionQueued: true } }] }]);
    await expect(service.devicePostWork({ id: 'dev-1', ownerId: 'owner-1' }, now)).resolves.toBe(true);
    const waiting = (prisma.publishJob.findMany.mock.calls[0] as [{ where: Record<string, unknown> }])[0];
    expect(waiting.where).toMatchObject({ platformAccountId: { in: ['fine'] }, lockedAt: null, lastErrorCode: null });

    prisma.publishJob.findMany.mockResolvedValue([{ attempts: [{ responseMetadata: { extensionQueued: true, extensionUnsupported: { deviceId: 'dev-1', engine: 'discourse', at: ago(60_000).toISOString() } } }] }]);
    await expect(service.devicePostWork({ id: 'dev-1', ownerId: 'owner-1' }, now)).resolves.toBe(false);

    prisma.platformAccount.findMany.mockResolvedValue([kept('signed-out', {}, AccountStatus.RECONNECT_REQUIRED)]);
    prisma.publishJob.findMany.mockClear();
    await expect(service.devicePostWork({ id: 'dev-1', ownerId: 'owner-1' }, now)).resolves.toBe(false);
    expect(prisma.publishJob.findMany).not.toHaveBeenCalled();
  });

  it('describes the next run and the held posts of each account it looks after', async () => {
    const { service, prisma } = setup(12);
    prisma.publishJob.findMany.mockResolvedValue([{ platformAccountId: 'signed-out' }, { platformAccountId: 'signed-out' }, { platformAccountId: 'fine' }]);
    const info = await service.describe('owner-1', [
      { ...kept('fine'), checks: [check('AUTHENTICATED', ago(2 * HOUR))] },
      { ...kept('signed-out', {}, AccountStatus.RECONNECT_REQUIRED), checks: [check('NEEDS_ACTION', ago(30 * 60_000))] },
      { id: 'api-only', status: AccountStatus.CONNECTED, enabled: true, settings: {}, checks: [] },
    ], now);
    expect(info.get('fine')).toEqual({ nextAt: new Date(now.getTime() + 10 * HOUR).toISOString(), verifyOnly: false, failing: false, heldPosts: 0 });
    expect(info.get('signed-out')).toEqual({ nextAt: new Date(now.getTime() + 30 * 60_000).toISOString(), verifyOnly: false, failing: true, heldPosts: 2 });
    expect(info.has('api-only')).toBe(false);
  });
});

describe('SessionKeepAliveService settings', () => {
  it('runs every 12 hours unless an admin chose another interval', async () => {
    await expect(setup().service.settings()).resolves.toMatchObject({ intervalHours: 12, options: [0, 6, 12, 24], updatedAt: null });
    await expect(setup(6).service.settings()).resolves.toMatchObject({ intervalHours: 6 });
    const { service, prisma } = setup();
    prisma.systemSetting.findUnique.mockResolvedValue({ value: { intervalHours: 5 }, secret: false, updatedAt: now });
    await expect(service.settings()).resolves.toMatchObject({ intervalHours: 12 });
  });

  it('accepts only the offered intervals, and drops runs not started yet when turned off', async () => {
    const { service, prisma, audit } = setup();
    await expect(service.update(3, 'admin-1')).rejects.toThrow('Chu kỳ tự giữ đăng nhập');
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();

    await service.update(0, 'admin-1');
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: 'extension.sessionKeepAlive' }, update: { value: { intervalHours: 0 }, secret: false } }));
    expect(prisma.extensionLoginCheck.deleteMany).toHaveBeenCalledWith({ where: { source: 'keepalive', status: 'QUEUED' } });
    expect(audit.recordBestEffort).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'admin-1', action: 'EXTENSION_KEEPALIVE_UPDATED', before: { intervalHours: 12 }, after: { intervalHours: 0 } }));

    prisma.extensionLoginCheck.deleteMany.mockClear();
    await service.update(24, 'admin-1');
    expect(prisma.extensionLoginCheck.deleteMany).not.toHaveBeenCalled();
  });
});
