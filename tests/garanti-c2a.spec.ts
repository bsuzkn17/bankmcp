import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.schema.js';
import {
  BankAdapterError,
  BankSchemaMismatchError,
  ConfigurationError,
} from '../src/domain/errors.js';
import {
  GARANTI_READ_ONLY_POST_PATHS,
  GarantiBankAdapter,
  deriveGarantiAccountId,
} from '../src/infrastructure/adapters/garanti.adapter.js';
import type { OAuthAdapterConfig } from '../src/infrastructure/adapters/oauth-bank-adapter.base.js';
import { Logger } from '../src/infrastructure/observability/logger.js';
import { withRetry } from '../src/infrastructure/resilience.js';
import { createToolHandlers } from '../src/presentation/mcp/tool-registry.js';

const ACCOUNT_INFO_PATH = GARANTI_READ_ONLY_POST_PATHS[0];
const CONSENT_CANARY = 'consent-canary-secret-9999';

const liveConfig: OAuthAdapterConfig = {
  clientId: 'c2a-client-id',
  clientSecret: 'c2a-client-secret',
  baseUrl: 'https://apis.garantibbva.com.tr',
  tokenUrl: 'https://apis.garantibbva.com.tr/auth/oauth/v2/token',
  timeoutMs: 1000,
  failureThreshold: 2,
  resetTimeoutMs: 10_000,
  enableMockMode: false,
  consentId: CONSENT_CANARY,
};

function readAccountFixture(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      join(
        process.cwd(),
        'tests',
        'fixtures',
        'garanti-ebs',
        'getaccountinformation.sample.json',
      ),
      'utf8',
    ),
  ) as Record<string, unknown>;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status });
}

function tokenPayload(accessToken: string): Response {
  return jsonResponse({ access_token: accessToken, expires_in: 3600 });
}

function isTokenRequest(input: RequestInfo | URL): boolean {
  return String(input) === liveConfig.tokenUrl;
}

function expectedSha256Id(unitNum: string, accountNum: string): string {
  return createHash('sha256')
    .update(`garanti-ebs:v1:${unitNum}:${accountNum}`)
    .digest('hex');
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

describe('Garanti EBS Account Information POST migration', () => {
  it('lists accounts and queries balances via POST using the official fixture', async () => {
    const fixture = readAccountFixture();
    const apiRequests: Array<{ url: string; method?: string; body: unknown }> =
      [];
    let tokenCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (isTokenRequest(input)) {
          tokenCalls += 1;
          return tokenPayload(`c2a-token-${tokenCalls}`);
        }
        apiRequests.push({
          url: String(input),
          method: init?.method,
          body: JSON.parse(String(init?.body ?? '{}')) as unknown,
        });
        return jsonResponse(fixture);
      },
    );

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const adapter = new GarantiBankAdapter(liveConfig, new Logger('info'));

    const accounts = await adapter.listAccounts('corr-list');
    expect(accounts).toHaveLength(1);

    const account = accounts[0];
    const expectedId = expectedSha256Id('295', '6291296');
    expect(account).toBeDefined();
    expect(account?.id).toBe(expectedId);
    expect(account?.balance).toEqual({ amount: 9995559.34, currency: 'TRY' });
    expect(account?.maskedIban).toBe('TR62******************1296');
    expect(account?.accountName).toBe('A');
    expect(account?.accountType).toBe('A');
    expect(account?.isActive).toBe(true);
    expect(account?.updatedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(accounts)).not.toContain('45245447');

    // Warm cache balance query: 1 additional POST with unitNum + accountNum, no IBAN
    const balance = await adapter.getAccountBalance(expectedId, 'corr-bal');
    expect(balance).toEqual({ amount: 9995559.34, currency: 'TRY' });

    expect(tokenCalls).toBe(2);
    expect(apiRequests).toEqual([
      {
        url: `${liveConfig.baseUrl}${ACCOUNT_INFO_PATH}`,
        method: 'POST',
        body: { consentId: CONSENT_CANARY },
      },
      {
        url: `${liveConfig.baseUrl}${ACCOUNT_INFO_PATH}`,
        method: 'POST',
        body: {
          consentId: CONSENT_CANARY,
          unitNum: '295',
          accountNum: '6291296',
        },
      },
    ]);
    expect(JSON.stringify(apiRequests[1]?.body)).not.toContain('IBAN');
    expect(JSON.stringify(apiRequests[1]?.body)).not.toContain(
      'TR620006200029500006291296',
    );

    const stderrText = stderrSpy.mock.calls.map(([c]) => String(c)).join('');
    expect(stderrText).not.toContain('45245447');
    expect(stderrText).not.toContain(CONSENT_CANARY);

    // MCP tool contract remains compatible with 64-char sha256 accountId
    const handlers = createToolHandlers(adapter, new Logger('error'));
    const toolResult = await handlers.banking_get_account_balance({
      accountId: expectedId,
    });
    expect(toolResult.isError).toBeUndefined();
    const textPart = toolResult.content.find((item) => item.type === 'text');
    const parsedTool = JSON.parse(textPart?.text ?? '{}') as {
      data?: { amount: number; currency: string };
    };
    expect(parsedTool.data).toEqual({ amount: 9995559.34, currency: 'TRY' });
  });

  it('matches balance types case-insensitively with AvailableBalance -> Balance priority and fails closed otherwise', async () => {
    const buildPayload = (balances: unknown[]): Record<string, unknown> => ({
      result: { returnCode: '200', ReasonCode: '1', messageText: 'anything' },
      accounts: [
        {
          balances,
          productName: '',
          accountType: 'A',
          unitNum: '295',
          accountNum: '6291296',
          IBAN: 'TR620006200029500006291296',
          currencyCode: 'TL ',
          lastActivityDate: '2020-11-26',
          status: 'A',
        },
      ],
    });

    // Lowercase availablebalance takes precedence over Balance
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('bal-priority-1');
      }
      return jsonResponse(
        buildPayload([
          { type: 'Balance', Amount: '1000.50' },
          { type: 'availablebalance', amount: 850.25 },
        ]),
      );
    });
    const adapter = new GarantiBankAdapter(liveConfig, new Logger('error'));
    const withAvailable = await adapter.listAccounts();
    expect(withAvailable[0]?.balance).toEqual({
      amount: 850.25,
      currency: 'TRY',
    });

    // Falls back to case-insensitive balance when AvailableBalance is absent
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('bal-priority-2');
      }
      return jsonResponse(
        buildPayload([
          { type: 'BlockedAmount', Amount: '200.00' },
          { type: 'BALANCE', Amount: '1234.56' },
        ]),
      );
    });
    const withBalanceOnly = await adapter.listAccounts();
    expect(withBalanceOnly[0]?.balance).toEqual({
      amount: 1234.56,
      currency: 'TRY',
    });

    // Must NOT fall back to BlockedAmount or CreditLimit when both are missing
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('bal-missing');
      }
      return jsonResponse(
        buildPayload([
          { type: 'BlockedAmount', Amount: '200.00' },
          { type: 'CreditLimit', Amount: '5000.00' },
        ]),
      );
    });
    await expect(adapter.listAccounts()).rejects.toBeInstanceOf(
      BankSchemaMismatchError,
    );
  });
});

describe('IBAN-less deterministic opaque accountId and cache behavior', () => {
  it('produces identical deterministic accountIds across adapter restarts', async () => {
    const fixture = readAccountFixture();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('restart-token');
      }
      return jsonResponse(fixture);
    });

    const firstAdapter = new GarantiBankAdapter(liveConfig, new Logger('error'));
    const secondAdapter = new GarantiBankAdapter(liveConfig, new Logger('error'));

    const firstList = await firstAdapter.listAccounts();
    const secondList = await secondAdapter.listAccounts();
    const expected = expectedSha256Id('295', '6291296');

    expect(deriveGarantiAccountId('295', '6291296')).toBe(expected);
    expect(firstList[0]?.id).toBe(expected);
    expect(secondList[0]?.id).toBe(expected);
  });

  it('uses 1 token on warm cache and 2 tokens on cold-start cache miss without sending IBAN', async () => {
    const fixture = readAccountFixture();
    const expectedId = deriveGarantiAccountId('295', '6291296');
    let tokenCalls = 0;
    const postBodies: unknown[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (isTokenRequest(input)) {
          tokenCalls += 1;
          return tokenPayload(`cache-token-${tokenCalls}`);
        }
        postBodies.push(JSON.parse(String(init?.body ?? '{}')) as unknown);
        return jsonResponse(fixture);
      },
    );

    // Cold start: re-list ({ consentId }) + target ({ consentId, unitNum, accountNum }) = 2 tokens
    const coldAdapter = new GarantiBankAdapter(liveConfig, new Logger('error'));
    const details = await coldAdapter.getAccountDetails(expectedId);
    expect(details.id).toBe(expectedId);
    expect(tokenCalls).toBe(2);
    expect(postBodies).toEqual([
      { consentId: CONSENT_CANARY },
      { consentId: CONSENT_CANARY, unitNum: '295', accountNum: '6291296' },
    ]);
    expect(JSON.stringify(postBodies[1])).not.toContain('IBAN');

    // Warm cache on the same adapter: 1 token + 1 POST
    tokenCalls = 0;
    postBodies.length = 0;
    const balance = await coldAdapter.getAccountBalance(expectedId);
    expect(balance).toEqual({ amount: 9995559.34, currency: 'TRY' });
    expect(tokenCalls).toBe(1);
    expect(postBodies).toEqual([
      { consentId: CONSENT_CANARY, unitNum: '295', accountNum: '6291296' },
    ]);
  });

  it('rejects cache-miss 0 matches and >1 colliding matches without retrying or extra fetches', async () => {
    const fixture = readAccountFixture();
    const fixtureAccounts = fixture.accounts as Array<Record<string, unknown>>;
    const existingId = deriveGarantiAccountId('295', '6291296');
    const missingId = deriveGarantiAccountId('999', '1111111');

    // 0 matches on cold-start re-list
    let apiCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('miss-0-token');
      }
      apiCalls += 1;
      return jsonResponse(fixture);
    });

    const adapterZero = new GarantiBankAdapter(liveConfig, new Logger('error'));
    let attempts = 0;
    const zeroError = await captureRejection(
      withRetry(
        () => {
          attempts += 1;
          return adapterZero.getAccountBalance(missingId);
        },
        { maxRetries: 2, initialDelayMs: 1 },
      ),
    );
    expect(zeroError).toBeInstanceOf(BankAdapterError);
    expect(zeroError).toMatchObject({ code: 'BANK_ACCOUNT_NOT_FOUND' });
    expect(apiCalls).toBe(1);
    expect(attempts).toBe(1);

    // >1 colliding matches on cold-start re-list
    vi.restoreAllMocks();
    apiCalls = 0;
    const duplicateFixture = {
      ...fixture,
      accounts: [fixtureAccounts[0], fixtureAccounts[0]],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('miss-dup-token');
      }
      apiCalls += 1;
      return jsonResponse(duplicateFixture);
    });

    const adapterDup = new GarantiBankAdapter(liveConfig, new Logger('error'));
    attempts = 0;
    const dupError = await captureRejection(
      withRetry(
        () => {
          attempts += 1;
          return adapterDup.getAccountDetails(existingId);
        },
        { maxRetries: 2, initialDelayMs: 1 },
      ),
    );
    expect(dupError).toBeInstanceOf(BankAdapterError);
    expect(dupError).toMatchObject({ code: 'BANK_ACCOUNT_AMBIGUOUS' });
    expect(apiCalls).toBe(1);
    expect(attempts).toBe(1);
  });

  it('rejects warm-cache target responses returning 0 or >1 accounts without retrying', async () => {
    const fixture = readAccountFixture();
    const fixtureAccounts = fixture.accounts as Array<Record<string, unknown>>;
    const existingId = deriveGarantiAccountId('295', '6291296');
    let phase: 'list' | 'empty' | 'dup' = 'list';
    let apiCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (isTokenRequest(input)) {
        return tokenPayload('warm-edge-token');
      }
      apiCalls += 1;
      if (phase === 'list') {
        return jsonResponse(fixture);
      }
      if (phase === 'empty') {
        return jsonResponse({ ...fixture, accounts: [] });
      }
      return jsonResponse({
        ...fixture,
        accounts: [fixtureAccounts[0], fixtureAccounts[0]],
      });
    });

    const adapter = new GarantiBankAdapter(liveConfig, new Logger('error'));
    await adapter.listAccounts();
    expect(apiCalls).toBe(1);

    phase = 'empty';
    let attempts = 0;
    const emptyErr = await captureRejection(
      withRetry(
        () => {
          attempts += 1;
          return adapter.getAccountBalance(existingId);
        },
        { maxRetries: 2, initialDelayMs: 1 },
      ),
    );
    expect(emptyErr).toBeInstanceOf(BankAdapterError);
    expect(emptyErr).toMatchObject({ code: 'BANK_ACCOUNT_NOT_FOUND' });
    expect(apiCalls).toBe(2);
    expect(attempts).toBe(1);

    phase = 'dup';
    attempts = 0;
    const dupErr = await captureRejection(
      withRetry(
        () => {
          attempts += 1;
          return adapter.getAccountDetails(existingId);
        },
        { maxRetries: 2, initialDelayMs: 1 },
      ),
    );
    expect(dupErr).toBeInstanceOf(BankAdapterError);
    expect(dupErr).toMatchObject({ code: 'BANK_ACCOUNT_AMBIGUOUS' });
    expect(apiCalls).toBe(3);
    expect(attempts).toBe(1);
  });
});

describe('BANK_GARANTI_CONSENT_ID configuration and fail-closed behavior', () => {
  it('parses BANK_GARANTI_CONSENT_ID from .env.example and keeps mock/non-Garanti startup working', () => {
    const rawExample = readFileSync(
      join(process.cwd(), '.env.example'),
      'utf8',
    );
    expect(rawExample).toMatch(/^BANK_GARANTI_CONSENT_ID=$/m);

    const parsedExample = parseEnv(dotenv.parse(rawExample));
    expect(parsedExample.BANK_GARANTI_CONSENT_ID).toBe('');
    expect(parsedExample.ENABLE_MOCK_BANKS).toBe(true);

    const parsedWithConsent = parseEnv({
      ...dotenv.parse(rawExample),
      BANK_GARANTI_CONSENT_ID: 'sample-consent-id',
    });
    expect(parsedWithConsent.BANK_GARANTI_CONSENT_ID).toBe('sample-consent-id');
  });

  it('fails closed with 0 fetches when consentId is missing in live mode, while mock mode stays unaffected', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const liveWithoutConsent = new GarantiBankAdapter(
      { ...liveConfig, consentId: '   ' },
      new Logger('error'),
    );

    let attempts = 0;
    const error = await captureRejection(
      withRetry(
        () => {
          attempts += 1;
          return liveWithoutConsent.listAccounts();
        },
        { maxRetries: 2, initialDelayMs: 1 },
      ),
    );
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(attempts).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    const mockWithoutConsent = new GarantiBankAdapter(
      { ...liveConfig, enableMockMode: true, consentId: '' },
      new Logger('error'),
    );
    await expect(mockWithoutConsent.listAccounts()).resolves.toHaveLength(3);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Dual error envelope (Gateway + Service) and reasonCode 4, 5, 13 handling', () => {
  const piiCanaries = {
    customerNum: 45245447,
    VKN: '1194136989',
    IBAN: 'TR620006200029500006291296',
    consentId: CONSENT_CANARY,
    rawBody: 'raw-body-canary',
  };

  it.each([
    { reasonCode: 4, status: 400, key: 'reasonCode' as const },
    { reasonCode: 5, status: 400, key: 'reasonCode' as const },
    { reasonCode: 13, status: 400, key: 'ReasonCode' as const },
    { reasonCode: 4, status: 200, key: 'reasonCode' as const },
    { reasonCode: 5, status: 200, key: 'reasonCode' as const },
    { reasonCode: 13, status: 200, key: 'ReasonCode' as const },
    { reasonCode: 4, status: 500, key: 'reasonCode' as const },
  ])(
    'handles service reasonCode $reasonCode on HTTP $status without retrying, opening circuit, or leaking PII',
    async ({ reasonCode, status, key }) => {
      const fixture = readAccountFixture();
      let apiCalls = 0;
      let shouldSucceed = false;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (isTokenRequest(input)) {
          return tokenPayload(`reason-${reasonCode}-token`);
        }
        apiCalls += 1;
        if (shouldSucceed) {
          return jsonResponse(fixture);
        }
        return jsonResponse(
          {
            result: {
              returnCode: 400,
              [key]: reasonCode,
              messageText: `Hata\u202E\u200B consent ${CONSENT_CANARY} kodu ${reasonCode}`,
            },
            ...piiCanaries,
          },
          status,
        );
      });

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const adapter = new GarantiBankAdapter(
        { ...liveConfig, failureThreshold: 2 },
        new Logger('error'),
      );

      // Exceed failureThreshold (3 consecutive errors > threshold 2)
      let lastError: unknown;
      for (let i = 0; i < 3; i += 1) {
        let attempts = 0;
        lastError = await captureRejection(
          withRetry(
            () => {
              attempts += 1;
              return adapter.listAccounts();
            },
            { maxRetries: 2, initialDelayMs: 1 },
          ),
        );
        expect(attempts).toBe(1);
      }

      // Exactly 3 API calls (0 retries across all 3 calls)
      expect(apiCalls).toBe(3);
      expect(lastError).toBeInstanceOf(BankAdapterError);
      if (lastError instanceof BankAdapterError) {
        const safeJson = lastError.toSafeJSON();
        expect(safeJson).toMatchObject({
          stage: 'bank_api',
          providerStatusCode: status,
          providerError: {
            returnCode: 400,
            reasonCode,
            messageText: `Hata consent [REDACTED] kodu ${reasonCode}`,
          },
        });
        const combined = `${JSON.stringify(safeJson)} ${stderrSpy.mock.calls.map(([c]) => String(c)).join('')}`;
        for (const secret of [
          '45245447',
          '1194136989',
          'TR620006200029500006291296',
          CONSENT_CANARY,
          'raw-body-canary',
        ]) {
          expect(combined).not.toContain(secret);
        }
      }

      // Circuit breaker must NOT have opened; next healthy call succeeds immediately
      shouldSucceed = true;
      await expect(adapter.listAccounts()).resolves.toHaveLength(1);
      expect(apiCalls).toBe(4);
    },
  );

  it.each([400, 200])(
    'handles Gateway error envelope { result: { code, info } } on HTTP %d safely without leaking PII',
    async (status) => {
      let apiCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (isTokenRequest(input)) {
          return tokenPayload(`gw-${status}-token`);
        }
        apiCalls += 1;
        return jsonResponse(
          {
            result: {
              code: 'GW-403',
              info: `Gateway\u0007 rejected\u200B ${CONSENT_CANARY}`,
            },
            ...piiCanaries,
          },
          status,
        );
      });

      const adapter = new GarantiBankAdapter(liveConfig, new Logger('error'));
      const error = await captureRejection(adapter.listAccounts());

      expect(apiCalls).toBe(1);
      expect(error).toBeInstanceOf(BankAdapterError);
      if (error instanceof BankAdapterError) {
        const safeJson = error.toSafeJSON();
        expect(safeJson).toMatchObject({
          stage: 'bank_api',
          providerStatusCode: status,
          providerError: {
            code: 'GW-403',
            info: 'Gateway rejected [REDACTED]',
          },
        });
        const serialized = JSON.stringify(safeJson);
        expect(serialized).not.toContain('45245447');
        expect(serialized).not.toContain('1194136989');
        expect(serialized).not.toContain(CONSENT_CANARY);
        expect(serialized).not.toContain('raw-body-canary');
      }
    },
  );
});
