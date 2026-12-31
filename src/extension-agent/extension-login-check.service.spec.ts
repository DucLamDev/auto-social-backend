import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LoginResultDto } from './extension-login-check.controller';
import { ExtensionLoginCheckService, loginSession } from './extension-login-check.service';

describe('separate login methods', () => {
  const settings = { extensionSession: { deviceId: 'device', expectedUsername: 'brand', origin: 'https://social.test', provider: 'google', loginUsername: 'google@example.test', autoLogin: true },
    extensionLoginMethods: { password: { available: true, username: 'social-user' }, google: { available: true, username: 'google@example.test' } } };
  it('uses the social identity for password attempts without changing the Google config', () => {
    expect(loginSession(settings, 'password')).toMatchObject({ provider: 'password', loginUsername: 'social-user', autoLogin: true });
    expect(settings.extensionSession.loginUsername).toBe('google@example.test');
  });
  it('does not release Google credentials to a password attempt with no method secret', async () => {
    const prisma = { extensionLoginCheck: { findFirst: jest.fn().mockResolvedValue({ id: 'check', platformAccountId: 'account', method: 'password', account: { settings } }) } };
    const service = new ExtensionLoginCheckService(prisma as never, { resolve: jest.fn().mockResolvedValue({ extensionLogin: { username: 'google@example.test', password: 'not-a-social-password' } }) } as never);
    await expect(service.authStep({ id: 'device' } as never, 'check', { step: 'password', pageUrl: 'https://social.test/login' })).rejects.toThrow('no matching credential');
  });
  it('refuses credentials to a sign-up page during a login check', async () => {
    const passwordSettings = { ...settings, extensionSession: { ...settings.extensionSession, provider: 'password', loginUsername: 'social-user' } };
    const prisma = { extensionLoginCheck: { findFirst: jest.fn().mockResolvedValue({ id: 'check', platformAccountId: 'account', method: 'configured', account: { settings: passwordSettings } }), updateMany: jest.fn() } };
    const resolve = jest.fn().mockResolvedValue({ extensionLogin: { username: 'social-user', password: 'secret' } });
    const service = new ExtensionLoginCheckService(prisma as never, { resolve } as never);
    await expect(service.authStep({ id: 'device' } as never, 'check', { step: 'password', pageUrl: 'https://social.test/signup' })).rejects.toThrow('sign-up form');
    expect(resolve).not.toHaveBeenCalled();
    expect(prisma.extensionLoginCheck.updateMany).not.toHaveBeenCalled();
  });
  it('queues Google only after a failed password attempt and keeps the first result', async () => {
    const check = { id: 'check', deviceId: 'device', platformAccountId: 'account', batchId: 'batch', method: 'password', tryFallback: true, account: { settings } };
    const tx = { extensionLoginCheck: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn() } };
    const prisma = { extensionLoginCheck: { findFirst: jest.fn().mockResolvedValue(check) }, $transaction: jest.fn(fn => fn(tx)) };
    const service = new ExtensionLoginCheckService(prisma as never, {} as never);
    await service.result({ id: 'device' } as never, 'check', { outcome: 'NEEDS_ACTION', message: 'Password not accepted' });
    expect(tx.extensionLoginCheck.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'NEEDS_ACTION', message: 'Password not accepted' }) }));
    expect(tx.extensionLoginCheck.create).toHaveBeenCalledWith({ data: expect.objectContaining({ method: 'google', batchId: 'batch', platformAccountId: 'account', tryFallback: false }) });
  });
});

describe('login completion and automatic connection', () => {
  it('never supplies credentials for a session-only check', async () => {
    const resolve = jest.fn();
    const prisma = { extensionLoginCheck: { findFirst: jest.fn().mockResolvedValue({
      verifyOnly: true, account: { settings: { extensionSession: { deviceId: 'device', expectedUsername: 'brand', autoLogin: true, autoTotp: true, origin: 'https://example.test' } } },
    }) } };
    const service = new ExtensionLoginCheckService(prisma as never, { resolve } as never);
    await expect(service.authStep({ id: 'device', ownerId: 'owner' } as never, 'check', { step: 'password', pageUrl: 'https://example.test/login' })).rejects.toThrow('Session verification cannot request login credentials');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('claims session-only checks without Google permission or automatic login', async () => {
    const settings = { extensionLoginTarget: { url: 'https://example.test', engine: 'generic' }, extensionSession: {
      deviceId: 'device', expectedUsername: 'brand', origin: 'https://example.test', provider: 'google', autoLogin: true, autoTotp: true,
    } };
    const check = { id: 'check', verifyOnly: true, account: { id: 'account', name: 'Brand', settings, platform: { name: 'Social' } } };
    const tx = { $queryRaw: jest.fn(), extensionLoginCheck: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([check]),
    } };
    const prisma = { $transaction: jest.fn(fn => fn(tx)) };
    const service = new ExtensionLoginCheckService(prisma as never, {} as never);
    const task = await service.claim({ id: 'device', ownerId: 'owner' } as never, ['https://example.test']);
    expect(task?.auth).toMatchObject({ autoLogin: false, autoTotp: false, expectedUsername: 'brand' });
    expect(settings.extensionSession.autoLogin).toBe(true);
  });

  function fixture(settings: Record<string, unknown>, enabled = false, verifyOnly = false, slug = 'dailymotion') {
    const auth = { deviceId: 'device', expectedUsername: 'brand', loginUsername: 'owner@example.test', provider: 'google', allowIdentityByEmail: true, profileUrl: 'https://example.test/u/brand' };
    const check = { id: 'check', platformAccountId: 'account', verifyOnly, account: { enabled, settings: { ...settings, extensionSession: auth }, platform: { slug } } };
    const tx = { extensionLoginCheck: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) }, platformAccount: { update: jest.fn() } };
    const prisma = { extensionLoginCheck: { findFirst: jest.fn().mockResolvedValue(check) }, $transaction: jest.fn(async fn => fn(tx)) };
    const service = new ExtensionLoginCheckService(prisma as never, {} as never);
    return { service, tx };
  }
  it('enables a configured imported route only after successful authentication', async () => {
    const { service, tx } = fixture({ delivery: 'extension', extensionAutoConnect: true, extensionAutoSubmit: true, extensionSetup: { status: 'READY' } });
    await service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'AUTHENTICATED', detectedUsername: 'real-handle' });
    expect(tx.platformAccount.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ enabled: true, status: 'CONNECTED' }) }));
    expect(tx.platformAccount.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ settings: expect.objectContaining({ extensionSession: expect.objectContaining({ expectedUsername: 'real-handle', profileUrl: '' }) }) }) }));
  });
  it('does not turn a known posting restriction into a connected account after login', async () => {
    const { service, tx } = fixture({ delivery: 'extension', extensionSetup: { status: 'ACCESS_RESTRICTED' } }, true);
    await service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'AUTHENTICATED' });
    expect(tx.platformAccount.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ enabled: false, status: 'ERROR' }) }));
  });
  it('explains an unverified existing session without claiming credentials are missing', async () => {
    const { service, tx } = fixture({}, false, true);
    await service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'NEEDS_ACTION', message: 'Chưa nhận diện được phiên sẵn có và tài khoản này chưa bật tự đăng nhập hoặc còn thiếu thông tin xác thực.' });
    expect(tx.extensionLoginCheck.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ message: expect.stringContaining('phiên đăng nhập sẵn có') }) }));
  });
  type Update = [{ data: { enabled?: boolean; status?: string; settings?: Record<string, unknown> } }];
  const updates = (tx: ReturnType<typeof fixture>['tx']) => (tx.platformAccount.update.mock.calls as Update[]).map(([call]) => call.data);

  it.each([
    ['daily-dev', 'https://daily.dev/squads/create'],
    ['cloudpanel-forum', 'https://www.cloudpanelforum.org/forums/install-config/post-thread'],
    ['directadmin-forums', 'https://forum.directadmin.com/forums/general-technical-discussion-troubleshooting.32/post-thread'],
    ['tinhte', 'https://tinhte.vn/editorv2/create/795/'],
    ['disqus', 'https://disqus.com/home/discuss/channel-discussdisqus/'],
    ['mewe', 'https://mewe.com/myworld'],
    ['blogger', 'https://www.blogger.com/blog/posts/_'],
    ['hugging-face', 'https://huggingface.co/posts?post=true'],
    ['ubiquiti-community', 'https://community.ui.com/questions/create'],
    ['linux-foundation-forum', 'https://forum.linuxfoundation.org/post/discussion/system-management'],
  ])('connects a signed-in imported %s account that never got a posting route, using the flow default page', async (slug, page) => {
    // daily.dev still carries the reason saved before its flow existed.
    const { service, tx } = fixture({ extensionAutoConnect: true, extensionSetup: { status: 'FLOW_REQUIRED' } }, false, true, slug);
    await service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'AUTHENTICATED' });
    const connected = updates(tx).find((data) => data.enabled === true);
    expect(connected).toMatchObject({ status: 'CONNECTED', settings: { delivery: 'extension', extensionTargetUrl: page, extensionAutoSubmit: true, extensionSetup: { status: 'READY' } } });
  });

  it('records why a signed-in account still cannot post, without switching it on', async () => {
    const { service, tx } = fixture({ extensionAutoConnect: true, extensionSetup: { status: 'DESTINATION_REQUIRED' } }, false, false, 'dailymotion');
    await service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'AUTHENTICATED' });
    expect(updates(tx)).toEqual([expect.objectContaining({ settings: expect.objectContaining({ extensionSetup: { status: 'FLOW_REQUIRED' } }) as unknown }) as unknown]);
    expect(updates(tx).some((data) => data.enabled)).toBe(false);
  });

  it('gives no route after a failed login, nor to an account not meant to connect by itself', async () => {
    const failed = fixture({ extensionAutoConnect: true }, false, false, 'daily-dev');
    await failed.service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'NEEDS_ACTION' });
    expect(failed.tx.platformAccount.update).not.toHaveBeenCalled();
    const manual = fixture({}, false, false, 'daily-dev');
    await manual.service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'AUTHENTICATED' });
    expect(manual.tx.platformAccount.update).not.toHaveBeenCalled();
  });

  it.each([
    { delivery: 'extension', extensionAutoConnect: false },
    { extensionAutoConnect: true, extensionSetup: { status: 'FLOW_REQUIRED' } },
    { delivery: 'extension', extensionAutoConnect: true, extensionSetup: { status: 'DESTINATION_REQUIRED' } },
  ])('does not enable a disabled, incomplete or API account using login alone', async settings => {
    const { service, tx } = fixture(settings);
    await service.result({ id: 'device', ownerId: 'owner' } as never, 'check', { outcome: 'AUTHENTICATED' });
    expect(tx.platformAccount.update).not.toHaveBeenCalled();
  });
});

describe('bulk login checks', () => {
  const session = (deviceId = 'device') => ({ extensionSession: { deviceId, expectedUsername: 'brand', origin: 'https://social.test', provider: 'password', loginUsername: 'brand', autoLogin: true },
    extensionLoginMethods: { password: { available: true, username: 'brand' } } });
  function setup(latest: Array<{ platformAccountId: string; status: string }>) {
    const accounts = ['signed-in', 'needs-action', 'never-checked', 'running'].map((id) => ({ id, settings: session() }));
    const tx = {
      $queryRaw: jest.fn(),
      platformAccount: { findMany: jest.fn().mockResolvedValue(accounts) },
      extensionDevice: { findMany: jest.fn().mockResolvedValue([{ id: 'device' }]) },
      extensionLoginCheck: {
        findMany: jest.fn((args: { where: { status?: unknown } }) => Promise.resolve(args.where.status ? [{ platformAccountId: 'running' }] : latest)),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new ExtensionLoginCheckService({ $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)) } as never, {} as never);
    return { service, tx };
  }
  const queuedIds = (tx: ReturnType<typeof setup>['tx']) => (tx.extensionLoginCheck.create.mock.calls as Array<[{ data: { platformAccountId: string } }]>).map(([call]) => call.data.platformAccountId);

  it('leaves out accounts whose latest check signed in, and checks every other status', async () => {
    const { service, tx } = setup([{ platformAccountId: 'signed-in', status: 'AUTHENTICATED' }, { platformAccountId: 'needs-action', status: 'NEEDS_ACTION' }]);
    await expect(service.queue('owner', undefined, false, true, true)).resolves.toMatchObject({ queued: 2, skipped: 1 });
    expect(queuedIds(tx)).toEqual(['needs-action', 'never-checked']);
    // Only the latest check of each account decides.
    expect(tx.extensionLoginCheck.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { createdAt: 'desc' }, distinct: ['platformAccountId'] }));
  });

  it('checks an account again when its latest check failed after an earlier success', async () => {
    // The query returns the latest check per account: here NEEDS_ACTION, newer than an old success.
    const { service, tx } = setup([{ platformAccountId: 'signed-in', status: 'NEEDS_ACTION' }]);
    await service.queue('owner', undefined, false, true, true);
    expect(queuedIds(tx)).toContain('signed-in');
  });

  it('still checks signed-in accounts when the caller asks for them (one account, import)', async () => {
    const { service, tx } = setup([{ platformAccountId: 'signed-in', status: 'AUTHENTICATED' }]);
    await expect(service.queue('owner', undefined, false, true)).resolves.toMatchObject({ queued: 3, skipped: 0 });
    expect(queuedIds(tx)).toContain('signed-in');
  });
});

describe('posting readiness in the login check list', () => {
  it('keeps a Lemmy account without a community ready while AI form filling can choose one', async () => {
    const lemmy = { id: 'lemmy', name: 'Lemmy', platform: { name: 'Lemmy.world', slug: 'lemmy-world' }, extensionLoginChecks: [],
      settings: { extensionImport: {}, delivery: 'extension', extensionEngine: 'lemmy', extensionTargetUrl: 'https://lemmy.world/create_post', extensionAutoSubmit: true } };
    const prisma = { platformAccount: { findMany: jest.fn().mockResolvedValue([lemmy]) } };
    const config = (enabled: boolean) => ({ get: (key: string) => (key === 'EXTENSION_AI_FORM_FILL_ENABLED' ? enabled : undefined) });
    const [withAi] = await new ExtensionLoginCheckService(prisma as never, {} as never, config(true) as never).list('owner');
    expect(withAi?.posting).toMatchObject({ status: 'CONFIGURED', engine: 'lemmy' });
    expect(withAi?.posting.message).toContain('AI sẽ chọn community');
    const [withoutAi] = await new ExtensionLoginCheckService(prisma as never, {} as never, config(false) as never).list('owner');
    expect(withoutAi?.posting).toMatchObject({ status: 'DESTINATION_REQUIRED' });
  });
});

describe('automatic keep-alive runs', () => {
  const settings = { extensionLoginTarget: { url: 'https://forum.test', engine: 'discourse' }, extensionSession: {
    deviceId: 'device', expectedUsername: 'brand', origin: 'https://forum.test', provider: 'password', loginUsername: 'brand', autoLogin: true,
  } };
  const queued = (id: string, source: string, accountId = id) => ({ id, source, verifyOnly: false, method: 'configured', createdAt: new Date(),
    account: { id: accountId, name: accountId, settings: { ...settings, extensionLoginTarget: { url: `https://${accountId}.test`, engine: 'discourse' },
      extensionSession: { ...settings.extensionSession, origin: `https://${accountId}.test` } }, platform: { name: 'Forum' } } });
  function claimSetup(pending: unknown[], postWork: boolean) {
    const tx = { $queryRaw: jest.fn(), extensionLoginCheck: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn(), deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(pending),
    } };
    const keepAlive = { devicePostWork: jest.fn().mockResolvedValue(postWork) };
    const prisma = { $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)) };
    const service = new ExtensionLoginCheckService(prisma as never, {} as never, undefined, keepAlive as never);
    return { service, tx, keepAlive };
  }

  it('runs a Test from the web before an older keep-alive run', async () => {
    const { service } = claimSetup([queued('auto', 'keepalive'), queued('manual', 'manual')], false);
    const task = await service.claim({ id: 'device', ownerId: 'owner' } as never);
    expect(task).toMatchObject({ jobId: 'manual', source: 'manual', kind: 'LOGIN_CHECK' });
  });

  it('keeps a keep-alive run waiting while this Chrome has a post to publish', async () => {
    const busy = claimSetup([queued('auto', 'keepalive')], true);
    await expect(busy.service.claim({ id: 'device', ownerId: 'owner' } as never)).resolves.toBeNull();
    expect(busy.keepAlive.devicePostWork).toHaveBeenCalledWith({ id: 'device', ownerId: 'owner' });
    expect(busy.tx.extensionLoginCheck.updateMany).toHaveBeenCalledTimes(1); // the interrupted-check sweep only

    const idle = claimSetup([queued('auto', 'keepalive')], false);
    const task = await idle.service.claim({ id: 'device', ownerId: 'owner' } as never);
    expect(task).toMatchObject({ jobId: 'auto', source: 'keepalive' });
    expect(task?.auth).toMatchObject({ autoLogin: true });
  });

  it('takes any signed-in account in an automatic run too, like a Test', async () => {
    const { service } = claimSetup([queued('auto', 'keepalive')], false);
    const task = await service.claim({ id: 'device', ownerId: 'owner' } as never);
    expect(task).toMatchObject({ source: 'keepalive', auth: { acceptAnyAccount: true, sessionOnly: false } });
  });

  it('drops a keep-alive run whose Chrome binding changed instead of reporting a failed sign-in', async () => {
    const moved = { ...queued('auto', 'keepalive'), account: { ...queued('auto', 'keepalive').account, settings: { ...settings, extensionSession: { ...settings.extensionSession, deviceId: 'other' } } } };
    const { service, tx } = claimSetup([moved], false);
    await expect(service.claim({ id: 'device', ownerId: 'owner' } as never)).resolves.toBeNull();
    expect(tx.extensionLoginCheck.deleteMany).toHaveBeenCalledWith({ where: { id: 'auto', status: 'QUEUED' } });
    expect(tx.extensionLoginCheck.update).not.toHaveBeenCalled();
  });

  it('lets a Test replace a keep-alive run still waiting for the same account', async () => {
    const account = { id: 'account', settings: { ...settings, extensionLoginMethods: { password: { available: true, username: 'brand' } } } };
    const tx = {
      $queryRaw: jest.fn(),
      platformAccount: { findMany: jest.fn().mockResolvedValue([account]) },
      extensionDevice: { findMany: jest.fn().mockResolvedValue([{ id: 'device' }]) },
      extensionLoginCheck: {
        findMany: jest.fn().mockResolvedValue([{ id: 'auto', platformAccountId: 'account', status: 'QUEUED', source: 'keepalive' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma = { $transaction: jest.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)) };
    const service = new ExtensionLoginCheckService(prisma as never, {} as never);
    await expect(service.queue('owner', ['account'])).resolves.toMatchObject({ queued: 1 });
    expect(tx.extensionLoginCheck.deleteMany).toHaveBeenCalledWith({ where: { id: 'auto', status: 'QUEUED', source: 'keepalive' } });
    const created = (tx.extensionLoginCheck.create.mock.calls[0] as [{ data: Record<string, unknown> }])[0];
    expect(created.data).toMatchObject({ platformAccountId: 'account', verifyOnly: false });

    // Already started: the Test waits for it like for any running check.
    tx.extensionLoginCheck.deleteMany.mockResolvedValue({ count: 0 });
    tx.extensionLoginCheck.create.mockClear();
    await expect(service.queue('owner', ['account'])).resolves.toMatchObject({ queued: 0 });
    expect(tx.extensionLoginCheck.create).not.toHaveBeenCalled();
  });
});

describe('any signed-in account counts as connected', () => {
  const device = { id: 'device', ownerId: 'owner' } as never;
  const session = { deviceId: 'device', expectedUsername: 'VPSTTT', loginUsername: 'owner@example.test', provider: 'password', origin: 'https://www.quora.com',
    allowedOrigins: ['https://fr.quora.com'], profileUrl: 'https://fr.quora.com/profile/VPSTTT', autoLogin: true };
  interface Other { name: string; username: string | null; settings: Record<string, unknown> }
  function fixture({ others = [] as Other[], auth = {}, settings = {}, enabled = true } = {}) {
    const account = { id: 'account', platformId: 'quora', enabled, platform: { slug: 'quora' },
      settings: { delivery: 'extension', extensionLoginTarget: { url: 'https://www.quora.com/' }, extensionSetup: { status: 'READY' }, ...settings, extensionSession: { ...session, ...auth } } };
    const tx = {
      $queryRaw: jest.fn(),
      extensionLoginCheck: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn() },
      platformAccount: { update: jest.fn(), findMany: jest.fn().mockResolvedValue(others) },
    };
    const prisma = { extensionLoginCheck: { findFirst: jest.fn().mockResolvedValue({ id: 'check', platformAccountId: 'account', method: 'configured', verifyOnly: true, account }) },
      $transaction: jest.fn((fn: (client: typeof tx) => unknown) => Promise.resolve(fn(tx))) };
    const updates = () => (tx.platformAccount.update.mock.calls as Array<[{ data: { username?: string; status?: string; settings?: { extensionSession?: Record<string, unknown> } } }]>).map(([call]) => call.data);
    return { service: new ExtensionLoginCheckService(prisma as never, {} as never), tx, updates,
      recorded: () => (tx.extensionLoginCheck.updateMany.mock.calls as Array<[{ data: { status: string; message: string; detectedUsername?: string } }]>)[0]![0].data };
  }
  const bob = { outcome: 'AUTHENTICATED', message: 'Đã xác nhận phiên đăng nhập.', otherAccount: true, detectedUsername: 'Tài-Khoản-Khác-12-1', detectedProfileUrl: 'https://www.quora.com/profile/T%C3%A0i-Kho%E1%BA%A3n-Kh%C3%A1c-12-1?ref=menu' };

  it('takes over the account Chrome is signed in to: connected, and posts are checked against it', async () => {
    const { service, updates, recorded } = fixture();
    await expect(service.result(device, 'check', bob)).resolves.toEqual({ status: 'AUTHENTICATED' });
    expect(updates()).toContainEqual(expect.objectContaining({ status: 'CONNECTED' }));
    const taken = updates().find(data => data.settings);
    expect(taken?.username).toBe('Tài-Khoản-Khác-12-1');
    expect(taken?.settings?.extensionSession).toMatchObject({ expectedUsername: 'Tài-Khoản-Khác-12-1', profileUrl: 'https://www.quora.com/profile/T%C3%A0i-Kho%E1%BA%A3n-Kh%C3%A1c-12-1',
      loginUsername: 'owner@example.test', discoverIdentity: false, sessionOnly: false });
    expect(recorded().message).toBe('Đã đăng nhập bằng @Tài-Khoản-Khác-12-1 (trước đây mục này ghi @VPSTTT). Từ giờ bài của mục này đăng bằng @Tài-Khoản-Khác-12-1. Chưa kiểm tra quyền đăng bài.');
  });

  it('looks for another entry with that account only once it holds the owner lock', async () => {
    const { service, tx } = fixture();
    await service.result(device, 'check', bob);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(tx.platformAccount.findMany.mock.invocationCallOrder[0]!);
  });

  it.each(['https://evil.test/profile/bob', 'http://www.quora.com/profile/bob', 'https://user:pass@www.quora.com/profile/bob', 'not a url', undefined])('keeps no profile page outside the site (%s)', async (detectedProfileUrl) => {
    const { service, updates } = fixture();
    await service.result(device, 'check', { ...bob, detectedProfileUrl });
    expect(updates().find(data => data.settings)?.settings?.extensionSession?.profileUrl).toBe('');
  });

  it('still refuses an unexpected name that the extension did not vouch for (older versions)', async () => {
    const { service, updates, recorded } = fixture();
    await expect(service.result(device, 'check', { outcome: 'NEEDS_ACTION', message: 'Chrome đang đăng nhập tài khoản khác (@Vivaldi)', detectedUsername: 'Vivaldi' })).resolves.toEqual({ status: 'NEEDS_ACTION' });
    expect(updates()).toEqual([expect.objectContaining({ status: 'RECONNECT_REQUIRED' })]);
    expect(recorded().message).toContain('@Vivaldi');
  });

  it('does not connect a second entry to an account another active entry posts as', async () => {
    const others = [{ name: 'Quora chính', username: '@tài-khoản-khác-12-1', settings: {} }];
    const { service, tx, updates, recorded } = fixture({ others });
    await expect(service.result(device, 'check', bob)).resolves.toEqual({ status: 'NEEDS_ACTION' });
    expect(tx.platformAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: 'owner', platformId: 'quora', enabled: true, id: { not: 'account' } } }));
    expect(updates()).toEqual([expect.objectContaining({ status: 'RECONNECT_REQUIRED' })]);
    expect(recorded().message).toMatch(/“Quora chính” đang dùng.*đăng hai lần/);
    expect(recorded().message.length).toBeLessThanOrEqual(500);
  });

  it('leaves the username of an account that posts through an API alone', async () => {
    const { service, updates } = fixture({ settings: { delivery: 'api' } });
    await service.result(device, 'check', bob);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).not.toHaveProperty('username');
    expect(updates()[0]?.settings?.extensionSession).toMatchObject({ expectedUsername: 'Tài-Khoản-Khác-12-1' });
  });

  it('connects a session without a readable name, keeps the configured name and marks the entry', async () => {
    const { service, updates, recorded } = fixture({ auth: { expectedUsername: '', profileUrl: '', discoverIdentity: true } });
    await expect(service.result(device, 'check', { outcome: 'AUTHENTICATED', sessionOnly: true })).resolves.toEqual({ status: 'AUTHENTICATED' });
    expect(updates()).toContainEqual(expect.objectContaining({ status: 'CONNECTED' }));
    const marked = updates().find(data => data.settings);
    expect(marked).not.toHaveProperty('username');
    expect(marked?.settings?.extensionSession).toMatchObject({ sessionOnly: true, expectedUsername: '', discoverIdentity: true });
    expect(recorded().message).toContain('trang không hiện tên tài khoản');
  });

  it('needs a name when another entry of the site is signed in on the same Chrome', async () => {
    const other = (deviceId: string) => ({ name: 'Quora chính', username: 'someone', settings: { extensionLoginTarget: { url: 'https://fr.quora.com/' }, extensionSession: { ...session, deviceId, expectedUsername: 'someone' } } });
    const same = fixture({ others: [other('device')] });
    await expect(same.service.result(device, 'check', { outcome: 'AUTHENTICATED', sessionOnly: true })).resolves.toEqual({ status: 'NEEDS_ACTION' });
    expect(same.recorded().message).toContain('“Quora chính”');
    const elsewhere = fixture({ others: [other('another-chrome')] });
    await expect(elsewhere.service.result(device, 'check', { outcome: 'AUTHENTICATED', sessionOnly: true })).resolves.toEqual({ status: 'AUTHENTICATED' });
  });

  it('goes back to checking the name once a check reads it', async () => {
    const { service, updates } = fixture({ auth: { sessionOnly: true } });
    await service.result(device, 'check', { outcome: 'AUTHENTICATED', detectedUsername: 'VPSTTT' });
    expect(updates().find(data => data.settings)?.settings?.extensionSession).toMatchObject({ sessionOnly: false, expectedUsername: 'VPSTTT', profileUrl: session.profileUrl });
  });

  it('tells the extension in every check that any account will do, without storing it', async () => {
    const settings = { extensionLoginTarget: { url: 'https://www.quora.com/', engine: 'quora' }, extensionSession: { ...session, sessionOnly: true } };
    const check = { id: 'check', verifyOnly: false, method: 'configured', account: { id: 'account', name: 'Quora', settings, platform: { name: 'Quora' } } };
    const tx = { $queryRaw: jest.fn(), extensionLoginCheck: { updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([check]) } };
    const service = new ExtensionLoginCheckService({ $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)) } as never, {} as never);
    const task = await service.claim(device);
    expect(task?.auth).toMatchObject({ acceptAnyAccount: true, sessionOnly: false, autoLogin: true, expectedUsername: 'VPSTTT' });
    expect(settings.extensionSession).not.toHaveProperty('acceptAnyAccount');
  });

  it('accepts the new result fields and still refuses unknown ones', async () => {
    const errors = (body: object) => validate(plainToInstance(LoginResultDto, body), { whitelist: true, forbidNonWhitelisted: true });
    await expect(errors(bob)).resolves.toEqual([]);
    await expect(errors({ outcome: 'AUTHENTICATED', sessionOnly: true })).resolves.toEqual([]);
    await expect(errors({ outcome: 'AUTHENTICATED', otherAccount: 'yes' })).resolves.toHaveLength(1);
    await expect(errors({ outcome: 'AUTHENTICATED', enabled: true })).resolves.toHaveLength(1);
  });
});
