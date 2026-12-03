import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BankAdapterError,
  BankRedirectError,
  BankSchemaMismatchError,
} from '../src/domain/errors.js';
import type {
  BankAccount,
  BankTransaction,
  Money,
  TransactionFilter,
} from '../src/domain/models.js';
import {
  GARANTI_READ_ONLY_POST_PATHS,
  GarantiBankAdapter,
} from '../src/infrastructure/adapters/garanti.adapter.js';
import {
  OAuthBankAdapterBase,
  type OAuthAdapterConfig,
  type ReadOnlyPostOptions,
} from '../src/infrastructure/adapters/oauth-bank-adapter.base.js';
import { Logger } from '../src/infrastructure/observability/logger.js';
import { CircuitBreaker, withRetry } from '../src/infrastructure/resilience.js';

const adapterConfig: OAuthAdapterConfig = {
  clientId: 'c1-client-id',
  clientSecret: 'c1-client-secret',
  baseUrl: 'https://apis.garantibbva.com.tr',
  tokenUrl: 'https://apis.garantibbva.com.tr/auth/oauth/v2/token',
  timeoutMs: 1000,
  failureThreshold: 2,
  resetTimeoutMs: 100,
  enableMockMode: false,
};

class TestOAuthAdapter extends OAuthBankAdapterBase {
  public constructor(
    config: OAuthAdapterConfig = adapterConfig,
    logger: Logger = new Logger('error'),
  ) {
    super('test-bank', 'Test Bank', config, logger);
  }

  public get(path: string, correlationId?: string): Promise<unknown> {
    return this.requestGet(path, undefined, correlationId);
  }

  public post(
    path: string,
    body: unknown,
    correlationId?: string,
    options?: ReadOnlyPostOptions,
  ): Promise<unknown> {
    return this.requestReadOnlyPost(path, body, correlationId, options);
  }

  protected override async fetchAccountsFromApi(): Promise<
    readonly BankAccount[]
  > {
    return [];
  }

  protected override async fetchAccountDetailsFromApi(): Promise<BankAccount> {
    throw new Error('Not used in this test adapter.');
  }

  protected override async fetchAccountBalanceFromApi(): Promise<Money> {
    return { amount: 0, currency: 'TRY' };
  }

  protected override async fetchTransactionsFromApi(
    _filter: TransactionFilter,
  ): Promise<readonly BankTransaction[]> {
    return [];
  }

  protected override async pingApi(): Promise<void> {}
}

class ExposedGarantiAdapter extends GarantiBankAdapter {
  public constructor(
    config: OAuthAdapterConfig = adapterConfig,
    logger: Logger = new Logger('error'),
  ) {
    super(config, logger);
  }

  public post(
    path: string,
    body: unknown,
    correlationId?: string,
    options?: ReadOnlyPostOptions,
  ): Promise<unknown> {
    return this.requestReadOnlyPost(path, body, correlationId, options);
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status });
}

function tokenPayload(accessToken: string): Response {
  return jsonResponse({ access_token: accessToken, expires_in: 3600 });
}

function isTokenRequest(input: RequestInfo | URL): boolean {
  return String(input) === adapterConfig.tokenUrl;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('Expected the promise to reject.');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('redirect: manual and 3xx fail-closed protection', () => {
  it('passes redirect: manual on OAuth token, GET, and read-only POST fetch calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          return tokenPayload('manual-redirect-token');
        }
        return jsonResponse({ ok: true });
      },
    );
    const adapter = new TestOAuthAdapter({
      ...adapterConfig,
      readOnlyPostPaths: ['/balancesandmovements/accountinformation/account/v1/'],
    });

    await expect(adapter.get('/accounts')).resolves.toEqual({ ok: true });
    await expect(
      adapter.post('/balancesandmovements/accountinformation/account/v1/', {
        page: 1,
      }),
    ).resolves.toEqual({ ok: true });

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init?.redirect).toBe('manual');
    }
  });

  it('fails closed on 301 bank_api GET without retrying, reading body, or leaking URL/body', async () => {
    const redirectLocation =
      'https://github.com/secret-path?access_token=canary-token-123#frag';
    const htmlBody = '<html><body>redirect-html-canary</body></html>';
    const redirectResponse = new Response(htmlBody, {
      status: 301,
      headers: { location: redirectLocation },
    });
    const cancelSpy =
      redirectResponse.body === null
        ? null
        : vi.spyOn(redirectResponse.body, 'cancel');
    const textSpy = vi.spyOn(redirectResponse, 'text');
    const jsonSpy = vi.spyOn(redirectResponse, 'json');

    let apiCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          return tokenPayload('redirect-test-token');
        }
        apiCalls += 1;
        return redirectResponse;
      },
    );

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const adapter = new TestOAuthAdapter();

    const error = await captureRejection(adapter.get('/accounts', 'corr-301'));
    const stderrOutput = stderrSpy.mock.calls
      .map(([chunk]) => String(chunk))
      .join('');

    expect(apiCalls).toBe(1);
    expect(cancelSpy).not.toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(textSpy).not.toHaveBeenCalled();
    expect(jsonSpy).not.toHaveBeenCalled();

    expect(error).toBeInstanceOf(BankAdapterError);
    expect(error).toBeInstanceOf(BankRedirectError);
    expect(error).toMatchObject({
      code: 'BANK_REDIRECT_ERROR',
      statusCode: 502,
      stage: 'bank_api',
      providerStatusCode: 301,
      locationHost: 'github.com',
      correlationId: 'corr-301',
    });

    const safeJson =
      error instanceof BankRedirectError ? error.toSafeJSON() : undefined;
    expect(safeJson).toEqual({
      name: 'BankRedirectError',
      code: 'BANK_REDIRECT_ERROR',
      message: 'The bank provider returned an unexpected redirect response.',
      statusCode: 502,
      isOperational: true,
      correlationId: 'corr-301',
      stage: 'bank_api',
      providerStatusCode: 301,
      locationHost: 'github.com',
    });

    const serializedOutputs = `${JSON.stringify(safeJson)} ${String(error)} ${stderrOutput}`;
    for (const forbidden of [
      'secret-path',
      'canary-token-123',
      '#frag',
      'redirect-html-canary',
      '<html>',
    ]) {
      expect(serializedOutputs).not.toContain(forbidden);
    }
  });

  it('fails closed on 301 during oauth_token stage without retrying or leaking', async () => {
    const redirectResponse = new Response(
      '<html>oauth-redirect-html-canary</html>',
      {
        status: 301,
        headers: {
          location:
            'https://github.com/secret-path?access_token=canary-token-123#frag',
        },
      },
    );
    const cancelSpy =
      redirectResponse.body === null
        ? null
        : vi.spyOn(redirectResponse.body, 'cancel');
    const textSpy = vi.spyOn(redirectResponse, 'text');
    const jsonSpy = vi.spyOn(redirectResponse, 'json');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(redirectResponse);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const error = await captureRejection(new TestOAuthAdapter().get('/accounts'));
    const stderrOutput = stderrSpy.mock.calls
      .map(([chunk]) => String(chunk))
      .join('');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(textSpy).not.toHaveBeenCalled();
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(BankRedirectError);
    expect(error).toMatchObject({
      code: 'BANK_REDIRECT_ERROR',
      statusCode: 502,
      stage: 'oauth_token',
      providerStatusCode: 301,
      locationHost: 'github.com',
    });
    expect(stderrOutput).not.toContain('secret-path');
    expect(stderrOutput).not.toContain('canary-token-123');
    expect(stderrOutput).not.toContain('oauth-redirect-html-canary');
  });

  it('fails closed on 302 during requestReadOnlyPost without reading body', async () => {
    const redirectResponse = new Response('<html>post-redirect-canary</html>', {
      status: 302,
      headers: {
        location: 'https://auth.example.com/login?secret=canary',
      },
    });
    const cancelSpy =
      redirectResponse.body === null
        ? null
        : vi.spyOn(redirectResponse.body, 'cancel');
    const textSpy = vi.spyOn(redirectResponse, 'text');
    let postCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          return tokenPayload('post-redirect-token');
        }
        postCalls += 1;
        return redirectResponse;
      },
    );

    const adapter = new ExposedGarantiAdapter();
    const error = await captureRejection(
      adapter.post(GARANTI_READ_ONLY_POST_PATHS[0], {}),
    );

    expect(postCalls).toBe(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(textSpy).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(BankRedirectError);
    expect(error).toMatchObject({
      stage: 'bank_api',
      providerStatusCode: 302,
      locationHost: 'auth.example.com',
    });
  });

  it.each([
    { label: 'missing Location header', headers: {} as Record<string, string> },
    { label: 'empty Location header', headers: { location: '' } },
    { label: 'whitespace-only Location header', headers: { location: '   ' } },
    {
      label: 'unparseable Location header',
      headers: { location: 'http://[::1]:badport/secret' },
    },
    {
      label: 'opaque scheme Location header',
      headers: { location: 'mailto:user@example.com' },
    },
  ])(
    'leaves locationHost undefined for $label',
    async ({ headers }) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async (input: RequestInfo | URL) => {
          if (isTokenRequest(input)) {
            return tokenPayload('location-edge-token');
          }
          return new Response('', { status: 301, headers });
        },
      );

      const error = await captureRejection(
        new TestOAuthAdapter().get('/accounts'),
      );

      expect(error).toBeInstanceOf(BankRedirectError);
      if (error instanceof BankRedirectError) {
        expect(error.locationHost).toBeUndefined();
        expect(error.toSafeJSON()).not.toHaveProperty('locationHost');
      }
    },
  );
});

describe('circuit breaker exclusion for 3xx redirects', () => {
  it('does not open the adapter circuit breaker after consecutive 301 responses', async () => {
    let apiCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          return tokenPayload('cb-redirect-token');
        }
        apiCalls += 1;
        if (apiCalls <= 3) {
          return new Response('<html>redirect</html>', {
            status: 301,
            headers: { location: 'https://github.com/other' },
          });
        }
        return jsonResponse({ recovered: true });
      },
    );

    const adapter = new TestOAuthAdapter({
      ...adapterConfig,
      failureThreshold: 2,
    });

    for (let index = 0; index < 3; index += 1) {
      await expect(adapter.get('/accounts')).rejects.toBeInstanceOf(
        BankRedirectError,
      );
    }

    await expect(adapter.get('/accounts')).resolves.toEqual({ recovered: true });
    expect(apiCalls).toBe(4);
  });

  it('never records BankRedirectError as a failure in CircuitBreaker', async () => {
    const breaker = new CircuitBreaker('test-bank', 1, 10_000);
    const redirectOp = async (): Promise<string> => {
      throw new BankRedirectError('test-bank', 'corr-1', 'bank_api', 301, 'github.com');
    };

    await expect(breaker.execute(redirectOp)).rejects.toBeInstanceOf(
      BankRedirectError,
    );
    await expect(breaker.execute(redirectOp)).rejects.toBeInstanceOf(
      BankRedirectError,
    );
    expect(breaker.getState()).toBe('CLOSED');
    await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok');
  });
});

describe('singleUseToken behavior', () => {
  it('fetches a fresh token for sequential and concurrent requests when singleUseToken is true', async () => {
    let tokenCounter = 0;
    const seenApiAuthHeaders: string[] = [];
    const tokenGates: Array<(response: Response) => void> = [];
    let gateConcurrentTokens = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (isTokenRequest(input)) {
          tokenCounter += 1;
          const token = `single-use-token-${tokenCounter}`;
          if (gateConcurrentTokens) {
            return new Promise<Response>((resolve) => {
              tokenGates.push(resolve);
            });
          }
          return tokenPayload(token);
        }

        seenApiAuthHeaders.push(
          new Headers(init?.headers).get('authorization') ?? '',
        );
        return jsonResponse({ ok: true });
      },
    );

    const adapter = new TestOAuthAdapter({
      ...adapterConfig,
      singleUseToken: true,
    });

    // Sequential: 2 requests -> 2 token fetches
    await expect(adapter.get('/accounts')).resolves.toEqual({ ok: true });
    await expect(adapter.get('/accounts')).resolves.toEqual({ ok: true });
    expect(tokenCounter).toBe(2);
    expect(seenApiAuthHeaders).toEqual([
      'Bearer single-use-token-1',
      'Bearer single-use-token-2',
    ]);

    // Concurrent: Promise.all 2 requests -> 2 independent in-flight token fetches
    gateConcurrentTokens = true;
    const concurrent = Promise.all([
      adapter.get('/accounts'),
      adapter.get('/accounts'),
    ]);
    await vi.waitFor(() => expect(tokenGates).toHaveLength(2));
    tokenGates[0]?.(tokenPayload('single-use-token-3'));
    tokenGates[1]?.(tokenPayload('single-use-token-4'));
    await expect(concurrent).resolves.toEqual([{ ok: true }, { ok: true }]);

    expect(tokenCounter).toBe(4);
    expect(seenApiAuthHeaders.slice(2).sort()).toEqual([
      'Bearer single-use-token-3',
      'Bearer single-use-token-4',
    ]);
  });

  it('enables singleUseToken by default on GarantiBankAdapter', async () => {
    let tokenCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          tokenCalls += 1;
          return tokenPayload(`garanti-single-use-${tokenCalls}`);
        }
        return jsonResponse({ accounts: [] });
      },
    );

    const garanti = new ExposedGarantiAdapter(adapterConfig);
    await expect(
      garanti.post(GARANTI_READ_ONLY_POST_PATHS[0], {}),
    ).resolves.toEqual({ accounts: [] });
    await expect(
      garanti.post(GARANTI_READ_ONLY_POST_PATHS[0], {}),
    ).resolves.toEqual({ accounts: [] });

    expect(tokenCalls).toBe(2);
  });

  it('reuses cached and in-flight tokens when singleUseToken is false (default)', async () => {
    let tokenCalls = 0;
    let releaseToken: ((response: Response) => void) | undefined;
    const tokenGate = new Promise<Response>((resolve) => {
      releaseToken = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          tokenCalls += 1;
          return tokenGate;
        }
        return jsonResponse({ ok: true });
      },
    );

    const adapter = new TestOAuthAdapter({
      ...adapterConfig,
      singleUseToken: false,
    });

    const concurrent = Promise.all([
      adapter.get('/accounts'),
      adapter.get('/accounts'),
    ]);
    await vi.waitFor(() => expect(tokenCalls).toBe(1));
    releaseToken?.(tokenPayload('cached-token-1'));
    await expect(concurrent).resolves.toEqual([{ ok: true }, { ok: true }]);

    // Subsequent sequential call still uses the cached token
    await expect(adapter.get('/accounts')).resolves.toEqual({ ok: true });
    expect(tokenCalls).toBe(1);
  });
});

describe('requestReadOnlyPost allowlist', () => {
  it.each(GARANTI_READ_ONLY_POST_PATHS)(
    'allows official Garanti read-only POST path %s with JSON body, Bearer token, and redirect: manual',
    async (allowedPath) => {
      const apiRequests: Array<{ url: string; init: RequestInit | undefined }> =
        [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          if (isTokenRequest(input)) {
            return tokenPayload('garanti-post-token');
          }
          apiRequests.push({ url: String(input), init });
          return jsonResponse({ ok: true });
        },
      );

      const garanti = new ExposedGarantiAdapter();
      const payload = { consentId: 'test-consent', pageNumber: 1 };
      await expect(
        garanti.post(allowedPath, payload, 'corr-post', {
          headers: {
            authorization: 'Bearer attacker-override',
            'content-type': 'text/plain',
            accept: 'text/html',
            'x-request-id': 'req-123',
          },
        }),
      ).resolves.toEqual({ ok: true });

      expect(apiRequests).toHaveLength(1);
      const request = apiRequests[0];
      expect(request?.url).toBe(`${adapterConfig.baseUrl}${allowedPath}`);
      expect(request?.init?.method).toBe('POST');
      expect(request?.init?.redirect).toBe('manual');
      expect(request?.init?.body).toBe(JSON.stringify(payload));

      const headers = new Headers(request?.init?.headers);
      expect(headers.get('authorization')).toBe('Bearer garanti-post-token');
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get('x-request-id')).toBe('req-123');
    },
  );

  it.each([
    '/transfer',
    '/balancesandmovements/../other',
    '/balancesandmovements/accountinformation/account/v1/../../other',
    'https://evil.example/x',
    'http://evil.example/x',
    '//evil.example/x',
    '/balancesandmovements/accountinformation/account/v1/?foo=bar',
    '/balancesandmovements/accountinformation/account/v1/#frag',
    '/accounts',
  ])(
    'rejects disallowed POST path %s before fetching a token and without retrying',
    async (disallowedPath) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const garanti = new ExposedGarantiAdapter();

      let attempts = 0;
      const error = await captureRejection(
        withRetry(
          async () => {
            attempts += 1;
            return garanti.post(disallowedPath, { test: true });
          },
          { maxRetries: 2, initialDelayMs: 1 },
        ),
      );

      expect(error).toBeInstanceOf(BankAdapterError);
      expect(attempts).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    '/balancesandmovements/../other',
    'https://evil.example/x',
    '//evil.example/x',
    '/balancesandmovements/accountinformation/account/v1/?foo=bar',
    '/balancesandmovements/accountinformation/account/v1/#frag',
    '/transfer',
    '/balancesandmovements/%2e%2e/other',
  ])(
    'rejects unsafe path %s even if misconfigured inside readOnlyPostPaths',
    async (unsafePath) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const adapter = new TestOAuthAdapter({
        ...adapterConfig,
        readOnlyPostPaths: [unsafePath],
      });

      await expect(adapter.post(unsafePath, {})).rejects.toBeInstanceOf(
        BankAdapterError,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('applies providerError allowlist and BankSchemaMismatchError consistently on requestReadOnlyPost', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          return tokenPayload('post-error-token');
        }
        return new Response(
          JSON.stringify({
            result: {
              returnCode: 400,
              reasonCode: 99,
              messageText: 'Hata\u200B mesaji',
            },
            customerNum: 45245447,
            VKN: '1194136989',
          }),
          { status: 400 },
        );
      },
    );

    const garanti = new ExposedGarantiAdapter();
    const apiError = await captureRejection(
      garanti.post(GARANTI_READ_ONLY_POST_PATHS[0], {}),
    );
    expect(apiError).toBeInstanceOf(BankAdapterError);
    if (apiError instanceof BankAdapterError) {
      const safe = apiError.toSafeJSON();
      expect(safe).toMatchObject({
        providerError: {
          returnCode: 400,
          reasonCode: 99,
          messageText: 'Hata mesaji',
        },
      });
      expect(JSON.stringify(safe)).not.toContain('45245447');
      expect(JSON.stringify(safe)).not.toContain('1194136989');
    }

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (isTokenRequest(input)) {
          return tokenPayload('post-schema-token');
        }
        return new Response('<html>not json</html>', {
          status: 200,
          statusText: 'OK',
        });
      },
    );

    await expect(
      garanti.post(GARANTI_READ_ONLY_POST_PATHS[1], {}),
    ).rejects.toBeInstanceOf(BankSchemaMismatchError);
  });
});
