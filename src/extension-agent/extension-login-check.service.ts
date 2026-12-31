import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { CredentialsService } from '../credentials/credentials.service';
import { freshTotp } from '../auth/totp-provider';
import { isRegistrationPage, loginName, movedUrl, object, sessionOf, sessionScope, type ExtensionSession } from './extension-account-session.service';
import type { AuthenticatedDevice } from './extension-agent.service';
import { ExtensionAuthStepDto } from './extension-agent.dto';
import { extensionFlowAudit } from '../connectors/extension/extension-flow-audit';
import { defaultExtensionDelivery } from './extension-delivery-defaults';
import { SessionKeepAliveService } from './session-keepalive.service';

// Each attempt has its own credential namespace. A Google password must never
// be offered to a social login form when trying the alternative method.
export function loginSession(settings: unknown, method = 'configured') {
  const base = sessionOf(settings);
  if (!base || method === 'configured') return base;
  if (method !== 'password' && method !== 'google') return undefined;
  const config = object(object(object(settings).extensionLoginMethods)[method]);
  return { ...base, provider: method as 'password' | 'google', autoLogin: base.autoLogin && config.available === true,
    autoTotp: config.autoTotp === true, loginUsername: String(config.username ?? ''),
    loginUrl: movedUrl(String(config.loginUrl || base.loginUrl || base.origin)) };
}

/** What the extension saw at the end of a login check. */
export interface LoginResult {
  outcome: string;
  message?: string;
  detectedUsername?: string;
  /** Signed in as `detectedUsername`, which is not the account this entry was set up for. */
  otherAccount?: boolean;
  /** Own profile page of that account, when the page links to it. */
  detectedProfileUrl?: string;
  /** Signed in for certain, but the page shows no account name. */
  sessionOnly?: boolean;
  googleBlocked?: boolean;
}

const handleOf = (value: unknown) => typeof value === 'string' ? value.normalize('NFKC').trim().replace(/^@/, '').toLowerCase() : '';

/** The signed-in account's own page, kept only when it is on this account's site. */
function ownProfileUrl(session: ExtensionSession, raw?: string): string {
  try {
    const url = new URL(raw ?? '');
    return url.protocol === 'https:' && !url.username && !url.password && [session.origin, ...(session.allowedOrigins ?? [])].includes(url.origin)
      ? `${url.origin}${url.pathname}` : '';
  } catch { return ''; }
}

@Injectable()
export class ExtensionLoginCheckService {
  constructor(private readonly prisma: PrismaService, private readonly credentials: CredentialsService,
    @Optional() private readonly config?: ConfigService, @Optional() private readonly keepAlive?: SessionKeepAliveService) {}

  async deviceStatus(device: AuthenticatedDevice) {
    const checks = await this.prisma.extensionLoginCheck.findMany({ where: { deviceId: device.id, account: { ownerId: device.ownerId } },
      orderBy: { createdAt: 'desc' }, take: 250, select: { id: true, status: true, message: true, account: { select: { platform: { select: { name: true } } } } } });
    return { pending: checks.filter(c => c.status === 'QUEUED' || c.status === 'RUNNING').length, checks };
  }

  async list(ownerId: string) {
    const accounts = await this.prisma.platformAccount.findMany({ where: { ownerId },
      select: { id: true, name: true, status: true, enabled: true, settings: true, platform: { select: { name: true, slug: true } },
        extensionLoginChecks: { orderBy: { createdAt: 'desc' }, take: 50 } }, orderBy: { name: 'asc' } });
    const formFill = this.config?.get<boolean>('EXTENSION_AI_FORM_FILL_ENABLED') === true;
    const listed = accounts.filter(a => object(object(a.settings).extensionImport).selected !== false && (object(a.settings).extensionImport || sessionOf(a.settings)));
    // Next automatic keep-alive run and held posts, for the accounts it looks after.
    const keepAlive = await this.keepAlive?.describe(ownerId, listed.map(a => ({ ...a, checks: a.extensionLoginChecks })));
    return listed.map(a => ({
      id: a.id, name: a.name, platform: a.platform.name, configured: Boolean(sessionOf(a.settings)), autoLogin: Boolean(sessionOf(a.settings)?.autoLogin),
      issues: object(object(a.settings).extensionImport).issues ?? [],
      deviceId: sessionOf(a.settings)?.deviceId, check: a.extensionLoginChecks[0] ?? null,
      keepAlive: keepAlive?.get(a.id) ?? null,
      posting: extensionFlowAudit(a.platform.slug, a.settings, { formFill }),
      attempts: ['password', 'google'].map(method => ({ method,
        available: object(object(object(a.settings).extensionLoginMethods)[method]).available === true,
        check: a.extensionLoginChecks.find(c => !c.verifyOnly && c.method === method) ?? null,
      })),
    }));
  }

  /**
   * Queues login checks. With `skipAuthenticated` (bulk runs) an account whose
   * latest check succeeded is left alone: it is already signed in, and signing
   * in again only risks CAPTCHAs and lockouts. A single account is always checked.
   */
  async queue(ownerId: string, accountIds?: string[], verifyOnly = false, tryBoth = false, skipAuthenticated = false) {
    const batchId = randomUUID();
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ownerId}, 7302))::text`;
      const accounts = await tx.platformAccount.findMany({ where: { ownerId, ...(accountIds ? { id: { in: accountIds } } : {}) } });
      const activeDevices = new Set((await tx.extensionDevice.findMany({ where: { ownerId, revokedAt: null }, select: { id: true } })).map(d => d.id));
      const pending = await tx.extensionLoginCheck.findMany({ where: { account: { ownerId }, status: { in: ['QUEUED', 'RUNNING'] } }, select: { id: true, platformAccountId: true, status: true, source: true } });
      // A keep-alive run still waiting (Chrome is busy posting) gives way to this Test, which runs first.
      const waitingKeepAlive = (c: { status: string; source: string }) => c.status === 'QUEUED' && c.source === 'keepalive';
      const automatic = new Map(pending.filter(waitingKeepAlive).map(c => [c.platformAccountId, c.id]));
      const active = new Set(pending.filter(c => !waitingKeepAlive(c)).map(c => c.platformAccountId));
      const signedIn = new Set<string>();
      if (skipAuthenticated) {
        const latest = await tx.extensionLoginCheck.findMany({
          where: { account: { ownerId }, ...(accountIds ? { platformAccountId: { in: accountIds } } : {}) },
          orderBy: { createdAt: 'desc' }, distinct: ['platformAccountId'], select: { platformAccountId: true, status: true },
        });
        for (const check of latest) if (check.status === 'AUTHENTICATED') signedIn.add(check.platformAccountId);
      }
      let queued = 0;
      let skipped = 0;
      for (const account of accounts) {
        const auth = sessionOf(account.settings);
        if (!auth || object(object(account.settings).extensionImport).selected === false || !activeDevices.has(auth.deviceId) || active.has(account.id)) continue;
        if (signedIn.has(account.id)) { skipped++; continue; }
        const waitingRun = automatic.get(account.id);
        if (waitingRun && !(await tx.extensionLoginCheck.deleteMany({ where: { id: waitingRun, status: 'QUEUED', source: 'keepalive' } })).count) continue;
        const methods = object(object(account.settings).extensionLoginMethods);
        const method = tryBoth && !verifyOnly ? (object(methods.password).available === true ? 'password' : object(methods.google).available === true ? 'google' : 'configured') : 'configured';
        await tx.extensionLoginCheck.create({ data: { batchId, platformAccountId: account.id, deviceId: auth.deviceId, verifyOnly,
          method, tryFallback: tryBoth && !verifyOnly && method === 'password' && object(methods.google).available === true } });
        queued++;
      }
      return { batchId, queued, skipped };
    });
  }

  async claim(device: AuthenticatedDevice, allowedOrigins?: string[]) {
    return this.prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${device.id}, 7303))::text`;
    const interrupted = await tx.extensionLoginCheck.findMany({ where: { deviceId: device.id, status: 'RUNNING', startedAt: { lt: new Date(Date.now() - 2 * 60_000) } } });
    await tx.extensionLoginCheck.updateMany({ where: { id: { in: interrupted.map(c => c.id) }, status: 'RUNNING' },
      data: { status: 'NEEDS_ACTION', message: 'Phiên kiểm tra bị gián đoạn; không tự thử lại mật khẩu.', finishedAt: new Date() } });
    for (const check of interrupted) if (check.tryFallback && check.method === 'password') {
      await tx.extensionLoginCheck.create({ data: { batchId: check.batchId, deviceId: check.deviceId, platformAccountId: check.platformAccountId, method: 'google', tryFallback: false, verifyOnly: false } });
    }
    const running = await tx.extensionLoginCheck.findMany({ where: { deviceId: device.id, status: 'RUNNING' }, include: { account: { select: { settings: true } } } });
    if (running.length >= 3) return null;
    const scopes = (settings: unknown, verifyOnly = false, method = 'configured') => {
      const session = loginSession(settings, method);
      if (!session) return [];
      return [sessionScope(settings), ...(session.allowedOrigins ?? []), ...(!verifyOnly && session.autoLogin && session.provider === 'google' ? ['https://accounts.google.com'] : [])];
    };
    const busyScopes = new Set(running.flatMap(check => scopes(check.account.settings, check.verifyOnly, check.method)));
    const pending = await tx.extensionLoginCheck.findMany({ where: { deviceId: device.id, status: 'QUEUED', account: { ownerId: device.ownerId } },
      include: { account: { include: { platform: true } } }, orderBy: { createdAt: 'asc' }, take: 200 });
    // A Test asked from the web goes first. A keep-alive run waits while this Chrome has a post to publish.
    const manual = pending.filter(candidate => candidate.source !== 'keepalive');
    const automatic = pending.filter(candidate => candidate.source === 'keepalive');
    const candidates = automatic.length && !(await this.keepAlive?.devicePostWork(device)) ? [...manual, ...automatic] : manual;
    const check = candidates.find(candidate => {
      const session = loginSession(candidate.account.settings, candidate.method);
      if (scopes(candidate.account.settings, candidate.verifyOnly, candidate.method).some(scope => busyScopes.has(scope))) return false;
      if (!session || allowedOrigins === undefined) return true;
      const required = [session.origin, ...(session.allowedOrigins ?? []), ...(!candidate.verifyOnly && session.autoLogin && session.provider === 'google' ? ['https://accounts.google.com'] : [])];
      return required.every(origin => allowedOrigins.includes(origin));
    });
    if (!check) return null;
    const auth = loginSession(check.account.settings, check.method);
    if (!auth || object(object(check.account.settings).extensionImport).selected === false || auth.deviceId !== device.id) {
      // Nobody asked for a keep-alive run: drop it rather than report a failed sign-in.
      if (check.source === 'keepalive') await tx.extensionLoginCheck.deleteMany({ where: { id: check.id, status: 'QUEUED' } });
      else await tx.extensionLoginCheck.update({ where: { id: check.id }, data: { status: 'NEEDS_ACTION', message: 'Cấu hình phiên đã thay đổi.', finishedAt: new Date() } });
      return null;
    }
    const won = await tx.extensionLoginCheck.updateMany({ where: { id: check.id, status: 'QUEUED' }, data: { status: 'RUNNING', startedAt: new Date() } });
    if (!won.count) return null;
    const target = object(object(check.account.settings).extensionLoginTarget);
    return { kind: 'LOGIN_CHECK', jobId: check.id, source: check.source, targetOrigin: auth.origin, openUrl: movedUrl(typeof target.url === 'string' ? target.url : auth.origin),
      // Any signed-in account counts as connected (see `result`). The flag tells the extension
      // that this server takes the fields for it; every check looks for the account name again.
      auth: { ...auth, ...(check.verifyOnly ? { autoLogin: false, autoTotp: false } : {}), acceptAnyAccount: true, sessionOnly: false },
      account: { id: check.account.id, name: check.account.name, platform: check.account.platform.name },
      recipe: { engine: target.engine ?? object(check.account.settings).extensionEngine ?? 'generic', workflow: 'login' },
      uiRecovery: { enabled: this.config?.get<boolean>('EXTENSION_UI_RECOVERY_ENABLED') === true } };
    });
  }

  private async active(device: AuthenticatedDevice, id: string) {
    const check = await this.prisma.extensionLoginCheck.findFirst({ where: { id, deviceId: device.id, status: 'RUNNING', account: { ownerId: device.ownerId } }, include: { account: { include: { platform: { select: { slug: true } } } } } });
    const auth = check && loginSession(check.account.settings, check.method);
    if (!check || !auth || auth.deviceId !== device.id) throw new NotFoundException('Active login check for this Chrome profile not found');
    return { check, auth };
  }

  async authStep(device: AuthenticatedDevice, id: string, dto: ExtensionAuthStepDto) {
    const { check, auth } = await this.active(device, id);
    if (check.verifyOnly) throw new BadRequestException('Session verification cannot request login credentials');
    let url: URL;
    try { url = new URL(dto.pageUrl); } catch { throw new BadRequestException('Invalid login URL'); }
    const allowed = auth.provider === 'google' ? ['https://accounts.google.com'] : [auth.origin, ...(auth.allowedOrigins ?? [])];
    if (!auth.autoLogin || url.username || url.password || !allowed.includes(url.origin)) throw new BadRequestException('Login origin does not match this account');
    if (isRegistrationPage(url)) throw new BadRequestException('This page is a sign-up form, not a login form; sign in manually in this Chrome profile');
    if (dto.step === 'totp' && !auth.autoTotp) throw new BadRequestException('No TOTP configured');
    const stored = await this.credentials.resolve(check.platformAccountId);
    const secret = !check.method || check.method === 'configured' ? object(stored.extensionLogin) : object(object(stored.extensionLoginMethods)[check.method]);
    if (typeof secret.username !== 'string' || secret.username !== auth.loginUsername) throw new BadRequestException('Login method has no matching credential');
    const username = loginName(url, secret.username, auth.expectedUsername);
    if (dto.step === 'identifier') return { username };
    const field = dto.step === 'password' ? 'passwordIssuedAt' : 'totpIssuedAt';
    const reserved = await this.prisma.extensionLoginCheck.updateMany({ where: { id, deviceId: device.id, status: 'RUNNING', [field]: null }, data: { [field]: new Date() } });
    if (!reserved.count) throw new BadRequestException('Login step already attempted');
    if (dto.step === 'password') return { username, password: secret.password };
    if (typeof secret.totpSecret !== 'string') throw new BadRequestException('No TOTP configured');
    return freshTotp(secret.totpSecret);
  }

  /**
   * Records what a login check found. A platform this Chrome is signed in to is
   * connected, whichever account it is: the entry then takes over the account that
   * was found, so posts are checked against it. The exception is an account another
   * active entry of the platform already uses: every campaign would be posted twice.
   */
  async result(device: AuthenticatedDevice, id: string, dto: LoginResult) {
    const { check, auth } = await this.active(device, id);
    const signedIn = dto.outcome === 'AUTHENTICATED';
    const detected = dto.detectedUsername?.trim() ?? '';
    const otherAccount = signedIn && dto.otherAccount === true && detected !== '';
    const unnamed = signedIn && dto.sessionOnly === true && detected === '';
    if (signedIn && auth.discoverIdentity && !auth.profileUrl && !detected && !unnamed) throw new BadRequestException('No account identity was detected');
    const status = await this.prisma.$transaction(async tx => {
      const holder = otherAccount || unnamed ? await this.entryHolding(tx, device, check, unnamed ? undefined : detected) : undefined;
      const success = signedIn && !holder;
      const status = success ? 'AUTHENTICATED' : 'NEEDS_ACTION';
      const message = this.resultMessage(dto, { detected, expected: auth.expectedUsername, verifyOnly: check.verifyOnly, otherAccount, unnamed, holder });
      const won = await tx.extensionLoginCheck.updateMany({ where: { id, status: 'RUNNING' }, data: { status, message: message?.slice(0, 500) ?? null,
        detectedUsername: dto.detectedUsername?.slice(0, 200), finishedAt: new Date() } });
      if (!won.count) throw new BadRequestException('Login check already completed');
      if (!success && check.tryFallback && check.method === 'password') {
        await tx.extensionLoginCheck.create({ data: { batchId: check.batchId, deviceId: check.deviceId,
          platformAccountId: check.platformAccountId, method: 'google', tryFallback: false, verifyOnly: false } });
      }
      // A Chrome login verifies only the Chrome delivery route. Never turn an
      // API/manual account green using a browser session check.
      let settings = object(check.account.settings);
      // An account meant to connect by itself (imported) that signed in but never got a
      // posting route (its flow came later, or the flow now has a default page) gets the
      // flow's default now; one that still cannot post records why, replacing a stale reason.
      let routed = false;
      if (success && settings.delivery !== 'extension' && settings.extensionAutoConnect === true && sessionOf(settings)
        && object(settings.extensionSetup).status !== 'ACCESS_RESTRICTED') {
        const route = defaultExtensionDelivery(check.account.platform.slug, settings);
        if (route.status === 'READY') { settings = { ...settings, ...route.settings }; routed = true; }
        else if (route.status !== 'INVALID' && object(settings.extensionSetup).status !== route.status) {
          settings = { ...settings, extensionSetup: { status: route.status } };
          await tx.platformAccount.update({ where: { id: check.platformAccountId }, data: { settings: settings as Prisma.InputJsonObject } });
        }
      }
      const autoConnect = settings.extensionAutoConnect === true && settings.extensionAutoSubmit === true && object(settings.extensionSetup).status === 'READY';
      if (settings.delivery === 'extension' && object(settings.extensionSetup).status === 'ACCESS_RESTRICTED') {
        await tx.platformAccount.update({ where: { id: check.platformAccountId }, data: { enabled: false, status: 'ERROR', lastTestedAt: new Date() } });
      } else if (settings.delivery === 'extension' && (check.account.enabled || autoConnect)) {
        await tx.platformAccount.update({ where: { id: check.platformAccountId }, data: {
          status: success ? 'CONNECTED' : 'RECONNECT_REQUIRED', lastTestedAt: new Date(),
          ...(success && autoConnect ? { enabled: true } : {}),
          ...(routed ? { settings: settings as Prisma.InputJsonObject } : {}),
        } });
      }
      if (success && (auth.discoverIdentity || auth.allowIdentityByEmail || otherAccount) && detected) {
        // An account that posts another way (API, by hand) keeps its own username: only its Chrome session changed.
        await tx.platformAccount.update({ where: { id: check.platformAccountId }, data: { ...(otherAccount && settings.delivery !== 'extension' ? {} : { username: detected }),
          settings: { ...settings, extensionSession: { ...sessionOf(settings), expectedUsername: detected, discoverIdentity: false, sessionOnly: false,
            profileUrl: otherAccount ? ownProfileUrl(auth, dto.detectedProfileUrl) : detected.toLowerCase() === auth.expectedUsername.toLowerCase() ? auth.profileUrl : '' } } } });
      } else if (success && unnamed !== (auth.sessionOnly === true)) {
        await tx.platformAccount.update({ where: { id: check.platformAccountId }, data: {
          settings: { ...settings, extensionSession: { ...sessionOf(settings), sessionOnly: unnamed } } } });
      }
      if (!success && dto.googleBlocked && auth.provider === 'google') {
        const pending = await tx.extensionLoginCheck.findMany({ where: { batchId: check.batchId, deviceId: device.id, status: 'QUEUED' }, include: { account: { select: { settings: true } } } });
        const shared = pending.filter(candidate => {
          const session = loginSession(candidate.account.settings, candidate.method);
          return session?.provider === 'google' && session.loginUsername.toLowerCase() === auth.loginUsername.toLowerCase();
        }).map(candidate => candidate.id);
        await tx.extensionLoginCheck.updateMany({ where: { id: { in: shared }, status: 'QUEUED' },
          data: { status: 'NEEDS_ACTION', message: 'Google cần xác minh ở một lần kiểm tra trước; đã dừng các lần đăng nhập dùng chung Google trong đợt này.', finishedAt: new Date() } });
      }
      return status;
    });
    return { status };
  }

  /**
   * The other active entry of the same platform that already posts as the signed-in
   * account: by name, or (no name to read) any entry signed in on the same Chrome,
   * which holds one account per site.
   */
  private async entryHolding(tx: Prisma.TransactionClient, device: AuthenticatedDevice,
    check: { platformAccountId: string; account: { platformId: string; settings: unknown } }, detected?: string) {
    // Two Chrome devices can report at the same moment: the second has to see what the first took over.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${device.ownerId}, 7302))::text`;
    const others = await tx.platformAccount.findMany({ where: { ownerId: device.ownerId, platformId: check.account.platformId, enabled: true, id: { not: check.platformAccountId } },
      select: { name: true, username: true, settings: true } });
    return others.find(other => {
      const session = sessionOf(other.settings);
      if (detected !== undefined) return [other.username, session?.expectedUsername].some(name => handleOf(name) === handleOf(detected));
      return session?.deviceId === device.id && sessionScope(other.settings) === sessionScope(check.account.settings);
    });
  }

  private resultMessage(dto: LoginResult, found: { detected: string; expected: string; verifyOnly: boolean; otherAccount: boolean; unnamed: boolean; holder?: { name: string } }) {
    const at = (name: string) => `@${name.trim().replace(/^@/, '').slice(0, 80)}`;
    if (found.holder) {
      return `${found.unnamed ? `Chrome đã đăng nhập nhưng trang không hiện tên tài khoản, mà mục “${found.holder.name}” của cùng nền tảng cũng dùng Chrome này.` : `Chrome đang đăng nhập ${at(found.detected)}, là tài khoản mục “${found.holder.name}” đang dùng.`} Hai mục chung một tài khoản thì mỗi chiến dịch sẽ đăng hai lần. Muốn dùng cả hai, gán mục này cho hồ sơ Chrome khác đã đăng nhập một tài khoản khác; không thì tắt một mục.`;
    }
    if (found.otherAccount) return `Đã đăng nhập bằng ${at(found.detected)}${handleOf(found.expected) && handleOf(found.expected) !== handleOf(found.detected) ? ` (trước đây mục này ghi ${at(found.expected)})` : ''}. Từ giờ bài của mục này đăng bằng ${at(found.detected)}. Chưa kiểm tra quyền đăng bài.`;
    if (found.unnamed) return 'Đã đăng nhập, nhưng trang không hiện tên tài khoản. Bài của mục này sẽ đăng bằng tài khoản đang đăng nhập trong Chrome. Chưa kiểm tra quyền đăng bài.';
    return found.verifyOnly && dto.message?.includes('chưa bật tự đăng nhập hoặc còn thiếu thông tin xác thực')
      ? 'Chưa nhận diện được phiên đăng nhập sẵn có trong Chrome này. Mở nền tảng, đăng nhập (tài khoản nào cũng được) rồi bấm “Tôi đã đăng nhập · Kiểm tra”. Lượt kiểm tra này không thử mật khẩu hoặc mã 2FA.'
      : dto.message;
  }
}
