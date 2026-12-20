import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../src/i18n';
import { buildPlist } from '../../src/apple/plist';
import { authenticate, Authenticator } from '../../src/apple/authenticate';
import { connectSAP } from '../../src/apple/sap';
import { appleRequest } from '../../src/apple/request';
import { fetchBag } from '../../src/apple/bag';

vi.mock('../../src/apple/sap', () => ({
  connectSAP: vi.fn(async () => ({ sign: async () => Uint8Array.of(1, 2, 3) })),
}));

vi.mock('../../src/apple/request', () => ({
  appleRequest: vi.fn(),
}));

vi.mock('../../src/apple/bag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/apple/bag')>()),
  fetchBag: vi.fn(),
}));

describe('apple/authenticate transient responses', () => {
  const accountReply = () => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    rawHeaders: [],
    body: buildPlist({
      accountInfo: { address: {} },
      passwordToken: 'token',
      dsPersonId: '123',
    }),
  });
  const transientReply = (status: number, headers: Record<string, string> = {}) => ({
    status,
    statusText: '',
    headers,
    rawHeaders: [],
    body: '',
  });
  const login = (onRetry?: Parameters<typeof authenticate>[5]) =>
    authenticate('test@example.com', 'password', undefined, undefined, 'aabbccddeeff', onRetry);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(fetchBag).mockResolvedValue({
      authURL: 'https://buy.itunes.apple.com/WebObjects/MZFinance.woa/wa/authenticate/',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const saved = [{ name: 'old', value: 'saved', path: '/', httpOnly: true, secure: true }];

  it('restarts a saved login on the last attempt and keeps the new session for 2FA', async () => {
    const auth = new Authenticator('aabbccddeeff', saved);
    vi.mocked(appleRequest)
      .mockResolvedValueOnce(transientReply(204))
      .mockResolvedValueOnce(transientReply(404))
      .mockResolvedValueOnce({
        ...accountReply(),
        body: buildPlist({ failureType: '', customerMessage: 'MZFinance.BadLogin.Configurator_message' }),
        rawHeaders: [['Set-Cookie', 'fresh=ok; Path=/; Secure']],
      })
      .mockResolvedValueOnce(accountReply());
    const challenge = expect(auth.authenticate('test@example.com', 'password')).rejects.toMatchObject({
      codeRequired: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await challenge;
    await auth.authenticate('test@example.com', 'password', '123456');
    expect(vi.mocked(appleRequest).mock.calls.map(([r]) => r.cookies?.map((c) => c.name))).toEqual([
      ['old'], ['old'], [], ['fresh'],
    ]);
    expect(fetchBag).toHaveBeenCalledTimes(2);
    expect(connectSAP).toHaveBeenCalledTimes(2);
  });

  it('preserves the original error and stops after 204, 404, 503', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce(transientReply(204))
      .mockResolvedValueOnce(transientReply(404))
      .mockResolvedValueOnce(transientReply(503));
    const auth = new Authenticator('aabbccddeeff', saved);
    const failure = expect(auth.authenticate('test@example.com', 'password')).rejects.toThrow('204, 404, 503');
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(appleRequest).toHaveBeenCalledTimes(3);
    expect(connectSAP).toHaveBeenCalledTimes(2);
  });

  it('replays a 204 after 10s and reports the wait', async () => {
    vi.mocked(appleRequest).mockResolvedValueOnce(transientReply(204)).mockResolvedValueOnce(accountReply());
    const onRetry = vi.fn();

    const account = login(onRetry);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(account).resolves.toMatchObject({ passwordToken: 'token' });
    expect(appleRequest).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledWith({
      status: 204,
      attempt: 2,
      attempts: 3,
      delayMs: 10_000,
    });
  });

  it('gives up after three transient responses without stacking retries', async () => {
    vi.mocked(appleRequest).mockResolvedValue(transientReply(204));

    const account = login();
    const assertion = expect(account).rejects.toThrow('204, 204, 204');
    await vi.advanceTimersByTimeAsync(30_000);

    await assertion;
    expect(appleRequest).toHaveBeenCalledTimes(3);
  });

  it('waits as long as Retry-After asks, within 30s', async () => {
    vi.mocked(appleRequest)
      .mockResolvedValueOnce(transientReply(429, { 'retry-after': '5' }))
      .mockResolvedValueOnce(accountReply());
    const onRetry = vi.fn();

    const account = login(onRetry);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(account).resolves.toBeDefined();
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ status: 429, delayMs: 5_000 }));
  });

  it('stops when Apple asks to wait longer than 30s', async () => {
    vi.mocked(appleRequest).mockResolvedValue(transientReply(503, { 'retry-after': '120' }));

    await expect(login()).rejects.toThrow(i18n.t('errors.auth.retryLater', { seconds: 120 }));
    expect(appleRequest).toHaveBeenCalledTimes(1);
  });
});
