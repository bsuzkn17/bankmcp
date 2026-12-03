import type {
  AdapterCapabilities,
  BankAccount,
  BankTransaction,
  Money,
  TransactionFilter,
} from '../../domain/models.js';
import {
  BankAdapterError,
  BankRedirectError,
  BankSchemaMismatchError,
  CircuitOpenError,
  ConfigurationError,
  DomainError,
  RateLimitError,
  ValidationError,
  type BankProviderStage,
  type SafeErrorJSON,
} from '../../domain/errors.js';
import type {
  AdapterHealthStatus,
  IBankAdapter,
} from '../../application/bank-adapter.port.js';
import {
  CircuitBreaker,
  hasNonRetryableProviderReasonCode,
  withRetry,
  withTimeout,
} from '../resilience.js';
import { Logger } from '../observability/logger.js';
import {
  sanitizeData,
  sanitizeText,
  sanitizeUntrustedText,
} from '../security/sanitizer.js';

export interface OAuthAdapterConfig {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  tokenUrl: string;
  redirectUri?: string;
  scope?: string;
  timeoutMs: number;
  failureThreshold: number;
  resetTimeoutMs: number;
  enableMockMode: boolean;
  consentId?: string;
  singleUseToken?: boolean;
  readOnlyPostPaths?: readonly string[];
}

export interface ReadOnlyPostOptions {
  headers?: Readonly<Record<string, string>>;
}

type ProviderRequestStage = BankProviderStage;

type ProviderErrorField =
  | 'code'
  | 'info'
  | 'returnCode'
  | 'reasonCode'
  | 'messageText'
  | 'error'
  | 'error_description';

/**
 * The only provider error fields that may leave the adapter. Everything else
 * in a provider error body (PII, raw bodies, stack traces, nested objects) is
 * dropped. Fields are read from the body root or from its `result` object.
 */
const PROVIDER_ERROR_ALLOWLIST: Readonly<
  Record<'gateway' | 'service' | 'oauth', readonly ProviderErrorField[]>
> = Object.freeze({
  gateway: ['code', 'info'],
  service: ['returnCode', 'reasonCode', 'messageText'],
  oauth: ['error', 'error_description'],
});

const PROVIDER_ERROR_FIELDS: readonly ProviderErrorField[] = [
  ...PROVIDER_ERROR_ALLOWLIST.gateway,
  ...PROVIDER_ERROR_ALLOWLIST.service,
  ...PROVIDER_ERROR_ALLOWLIST.oauth,
];

const UNTRUSTED_TEXT_FIELDS: ReadonlySet<ProviderErrorField> = new Set<ProviderErrorField>([
  'info',
  'messageText',
  'error_description',
]);

const MAX_PROVIDER_ERROR_CODE_LENGTH = 128;
const MAX_PROVIDER_ERROR_TEXT_LENGTH = 512;

export type ProviderErrorSummary = Partial<
  Record<ProviderErrorField, string | number>
>;

interface ProviderResponseDetails {
  stage: ProviderRequestStage;
  statusCode: number;
  statusText: string;
  providerError: ProviderErrorSummary | undefined;
  retryAfterMs?: number;
}

interface DetailedSafeErrorJSON extends SafeErrorJSON {
  stage: ProviderRequestStage;
  providerStatusCode?: number;
  providerStatusText?: string;
  providerError?: ProviderErrorSummary;
  retryAfterMs?: number;
}

class ProviderResponseError extends Error {
  public readonly statusCode: number;

  public constructor(public readonly details: ProviderResponseDetails) {
    super('The bank provider returned an unsuccessful response.');
    this.name = 'ProviderResponseError';
    this.statusCode = details.statusCode;
  }

  public get retryAfterMs(): number | undefined {
    return this.details.retryAfterMs;
  }
}

class UnauthorizedResponseError extends ProviderResponseError {
  public override readonly statusCode = 401;

  public constructor(
    details: ProviderResponseDetails,
    public readonly rejectedToken: string,
  ) {
    super(details);
    this.name = 'UnauthorizedResponseError';
  }
}

class ProviderTransportError extends Error {
  public constructor(public readonly stage: ProviderRequestStage) {
    super('The bank provider request could not be completed.');
    this.name = 'ProviderTransportError';
  }
}

class DetailedBankAdapterError extends BankAdapterError {
  public constructor(
    providerId: string,
    correlationId: string | undefined,
    public readonly stage: ProviderRequestStage,
    public readonly providerStatusCode?: number,
    public readonly providerStatusText?: string,
    public readonly providerError?: ProviderErrorSummary,
  ) {
    super(providerId, correlationId);
    this.message =
      stage === 'oauth_token'
        ? 'Bank OAuth token request failed.'
        : 'Bank API request failed.';
  }

  public override toSafeJSON(): DetailedSafeErrorJSON {
    return {
      ...super.toSafeJSON(),
      message: this.message,
      stage: this.stage,
      ...(this.providerStatusCode === undefined
        ? {}
        : { providerStatusCode: this.providerStatusCode }),
      ...(this.providerStatusText === undefined
        ? {}
        : { providerStatusText: this.providerStatusText }),
      ...(this.providerError === undefined
        ? {}
        : { providerError: this.providerError }),
    };
  }
}

class DetailedRateLimitError extends RateLimitError {
  public constructor(
    retryAfterMs: number,
    correlationId: string | undefined,
    public readonly stage: ProviderRequestStage,
    public readonly providerStatusCode: number,
    public readonly providerStatusText: string,
    public readonly providerError: ProviderErrorSummary | undefined,
  ) {
    super(retryAfterMs, correlationId);
  }

  public override toSafeJSON(): DetailedSafeErrorJSON {
    return {
      ...super.toSafeJSON(),
      stage: this.stage,
      providerStatusCode: this.providerStatusCode,
      providerStatusText: this.providerStatusText,
      ...(this.providerError === undefined
        ? {}
        : { providerError: this.providerError }),
      retryAfterMs: this.retryAfterMs,
    };
  }
}

const MAX_PROVIDER_ERROR_BODY_LENGTH = 8_192;
const LABELED_SECRET_PATTERN =
  /((?:client[_-]?id|client[_-]?secret|access[_-]?token|refresh[_-]?token|authorization|password|passcode|credential|username|user[_-]?id|api[_-]?key|consent[_-]?id)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

function getRetryAfterMs(response: Response): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter === null) {
    return 0;
  }

  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const retryAt = Date.parse(retryAfter);
  return Number.isNaN(retryAt) ? 0 : Math.max(retryAt - Date.now(), 0);
}

function extractLocationHost(
  location: string | null,
  requestUrl: string | URL,
): string | undefined {
  if (location === null || location.trim().length === 0) {
    return undefined;
  }

  try {
    const parsed = new URL(location.trim(), requestUrl);
    return parsed.host.length > 0 ? parsed.host : undefined;
  } catch {
    return undefined;
  }
}

function hasTraversalSegment(path: string): boolean {
  return path.split('/').some((segment) => segment === '.' || segment === '..');
}

export abstract class OAuthBankAdapterBase implements IBankAdapter {
  public readonly capabilities: AdapterCapabilities =
    Object.freeze<AdapterCapabilities>({
      supportsAccountListing: true,
      supportsBalanceQuery: true,
      supportsTransactionHistory: true,
      supportsPayments: false,
      supportsTransfers: false,
      supportsCardManagement: false,
    });

  #cachedToken: { value: string; expiresAt: number } | null = null;
  #tokenRequest: Promise<string> | null = null;
  readonly #readOnlyPostPaths: ReadonlySet<string>;

  private readonly circuitBreaker: CircuitBreaker;

  protected constructor(
    public readonly providerId: string,
    public readonly providerName: string,
    protected readonly config: OAuthAdapterConfig,
    protected readonly logger: Logger = new Logger(),
  ) {
    this.#readOnlyPostPaths = new Set(config.readOnlyPostPaths ?? []);
    this.circuitBreaker = new CircuitBreaker(
      providerId,
      config.failureThreshold,
      config.resetTimeoutMs,
    );
  }

  protected abstract fetchAccountsFromApi(
    correlationId?: string,
  ): Promise<readonly BankAccount[]>;

  protected abstract fetchAccountDetailsFromApi(
    accountId: string,
    correlationId?: string,
  ): Promise<BankAccount>;

  protected abstract fetchAccountBalanceFromApi(
    accountId: string,
    correlationId?: string,
  ): Promise<Money>;

  protected abstract fetchTransactionsFromApi(
    filter: TransactionFilter,
    correlationId?: string,
  ): Promise<readonly BankTransaction[]>;

  protected abstract pingApi(correlationId?: string): Promise<void>;

  protected async requestGet<T>(
    path: string,
    query?: Record<string, string | number | undefined>,
    correlationId?: string,
  ): Promise<T> {
    const url = this.createApiUrl(path, query);
    return this.executeApiRequest(
      () => this.performGet<T>(url, correlationId),
      correlationId,
    );
  }

  protected async requestReadOnlyPost<T>(
    path: string,
    body: unknown,
    correlationId?: string,
    options?: ReadOnlyPostOptions,
  ): Promise<T> {
    const url = this.createReadOnlyPostUrl(path, correlationId);
    const serializedBody = this.serializeJsonBody(body, correlationId);
    return this.executeApiRequest(
      () => this.performPost<T>(url, serializedBody, options, correlationId),
      correlationId,
    );
  }

  private async executeApiRequest<T>(
    operation: () => Promise<T>,
    correlationId?: string,
  ): Promise<T> {
    let tokenRefreshed = false;

    try {
      return await this.circuitBreaker.execute(
        () =>
          withRetry(
            async () => {
              try {
                return await operation();
              } catch (error: unknown) {
                if (
                  error instanceof UnauthorizedResponseError &&
                  !tokenRefreshed
                ) {
                  tokenRefreshed = true;
                  if (
                    this.config.singleUseToken !== true &&
                    this.#cachedToken?.value === error.rejectedToken
                  ) {
                    this.#cachedToken = null;
                  }
                  return operation();
                }
                throw error;
              }
            },
            { maxRetries: 2 },
          ),
        correlationId,
        (error) =>
          !(error instanceof BankRedirectError) &&
          !hasNonRetryableProviderReasonCode(error) &&
          (error instanceof ProviderTransportError ||
            (error instanceof ProviderResponseError &&
              (error.statusCode === 429 || error.statusCode >= 500))),
      );
    } catch (error: unknown) {
      if (error instanceof ProviderResponseError) {
        if (error.details.statusCode === 429) {
          const rateLimitError = new DetailedRateLimitError(
            error.details.retryAfterMs ?? 0,
            correlationId,
            error.details.stage,
            error.details.statusCode,
            error.details.statusText,
            error.details.providerError,
          );
          this.logProviderFailure(rateLimitError);
          throw rateLimitError;
        }

        const adapterError = new DetailedBankAdapterError(
          this.providerId,
          correlationId,
          error.details.stage,
          error.details.statusCode,
          error.details.statusText,
          error.details.providerError,
        );
        this.logProviderFailure(adapterError);
        throw adapterError;
      }

      if (error instanceof ProviderTransportError) {
        const adapterError = new DetailedBankAdapterError(
          this.providerId,
          correlationId,
          error.stage,
        );
        this.logProviderFailure(adapterError);
        throw adapterError;
      }

      if (error instanceof BankRedirectError) {
        this.logProviderFailure(error);
        throw error;
      }

      if (
        error instanceof DetailedBankAdapterError ||
        error instanceof DetailedRateLimitError
      ) {
        throw error;
      }

      if (
        error instanceof BankAdapterError ||
        error instanceof CircuitOpenError ||
        error instanceof ConfigurationError ||
        error instanceof RateLimitError ||
        error instanceof ValidationError
      ) {
        throw error;
      }

      throw new BankAdapterError(this.providerId, correlationId);
    }
  }

  private logProviderFailure(error: DomainError): void {
    this.logger.error('Bank provider request failed.', {
      providerId: this.providerId,
      error: sanitizeData(error.toSafeJSON()),
    });
  }

  /**
   * Performs a lightweight, single-attempt OAuth token probe without caching
   * the returned token or affecting the API circuit breaker.
   */
  protected async probeTokenEndpoint(correlationId?: string): Promise<void> {
    if (
      this.config.tokenUrl.trim().length === 0 ||
      this.config.clientId.trim().length === 0 ||
      this.config.clientSecret.trim().length === 0
    ) {
      throw new ConfigurationError(
        correlationId,
        'Bank OAuth token configuration is incomplete.',
      );
    }

    try {
      await this.fetchAccessToken(correlationId, { allowCache: false });
    } catch (error: unknown) {
      if (error instanceof ProviderResponseError) {
        if (error.details.statusCode === 429) {
          throw new DetailedRateLimitError(
            error.details.retryAfterMs ?? 0,
            correlationId,
            error.details.stage,
            error.details.statusCode,
            error.details.statusText,
            error.details.providerError,
          );
        }

        throw new DetailedBankAdapterError(
          this.providerId,
          correlationId,
          error.details.stage,
          error.details.statusCode,
          error.details.statusText,
          error.details.providerError,
        );
      }

      if (error instanceof ProviderTransportError) {
        throw new DetailedBankAdapterError(
          this.providerId,
          correlationId,
          error.stage,
        );
      }

      if (
        error instanceof BankRedirectError ||
        error instanceof BankSchemaMismatchError ||
        error instanceof BankAdapterError ||
        error instanceof ConfigurationError ||
        error instanceof RateLimitError
      ) {
        throw error;
      }

      throw new BankAdapterError(this.providerId, correlationId);
    }
  }

  /**
   * Creates the error that adapters must throw when a provider payload does
   * not match the expected schema.
   */
  protected schemaMismatch(
    correlationId?: string,
    stage: ProviderRequestStage = 'bank_api',
  ): BankSchemaMismatchError {
    return new BankSchemaMismatchError(this.providerId, correlationId, stage);
  }

  protected providerServiceError(
    correlationId: string | undefined,
    providerError: ProviderErrorSummary | undefined,
    providerStatusCode = 200,
  ): BankAdapterError {
    return new DetailedBankAdapterError(
      this.providerId,
      correlationId,
      'bank_api',
      providerStatusCode,
      undefined,
      providerError,
    );
  }

  protected extractAllowlistedProviderError(
    parsedBody: unknown,
    additionalSecrets: readonly string[] = [],
  ): ProviderErrorSummary | undefined {
    if (!isPlainRecord(parsedBody)) {
      return undefined;
    }

    const nestedResult = isPlainRecord(parsedBody.result)
      ? parsedBody.result
      : undefined;
    const summary: ProviderErrorSummary = {};
    for (const field of PROVIDER_ERROR_FIELDS) {
      const rootCandidate =
        field === 'reasonCode'
          ? (parsedBody.reasonCode ?? parsedBody.ReasonCode)
          : parsedBody[field];
      const nestedCandidate =
        nestedResult === undefined
          ? undefined
          : field === 'reasonCode'
            ? (nestedResult.reasonCode ?? nestedResult.ReasonCode)
            : nestedResult[field];
      const value =
        this.toAllowlistedValue(field, rootCandidate, additionalSecrets) ??
        this.toAllowlistedValue(field, nestedCandidate, additionalSecrets);
      if (value !== undefined) {
        summary[field] = value;
      }
    }

    return Object.keys(summary).length === 0 ? undefined : summary;
  }

  public listAccounts(
    correlationId?: string,
  ): Promise<readonly BankAccount[]> {
    return this.observe('list_accounts', correlationId, () =>
      this.fetchAccountsFromApi(correlationId),
    );
  }

  public getAccountDetails(
    accountId: string,
    correlationId?: string,
  ): Promise<BankAccount> {
    return this.observe('get_account_details', correlationId, () =>
      this.fetchAccountDetailsFromApi(accountId, correlationId),
    );
  }

  public getAccountBalance(
    accountId: string,
    correlationId?: string,
  ): Promise<Money> {
    return this.observe('get_account_balance', correlationId, () =>
      this.fetchAccountBalanceFromApi(accountId, correlationId),
    );
  }

  public getTransactions(
    filter: TransactionFilter,
    correlationId?: string,
  ): Promise<readonly BankTransaction[]> {
    return this.observe('get_transactions', correlationId, () =>
      this.fetchTransactionsFromApi(filter, correlationId),
    );
  }

  public async checkHealth(
    correlationId?: string,
  ): Promise<AdapterHealthStatus> {
    const startedAt = Date.now();
    try {
      await this.pingApi(correlationId);
      const latencyMs = Date.now() - startedAt;
      this.logger.audit({
        toolName: 'check_health',
        providerId: this.providerId,
        correlationId: correlationId ?? '',
        outcome: 'SUCCESS',
        durationMs: latencyMs,
      });

      return {
        status: 'HEALTHY',
        providerId: this.providerId,
        latencyMs,
        checkedAt: new Date().toISOString(),
        mode: this.config.enableMockMode ? 'mock' : 'live',
      };
    } catch (error: unknown) {
      const latencyMs = Date.now() - startedAt;
      const safeError = this.toSafeError(error, correlationId);
      this.logger.audit({
        toolName: 'check_health',
        providerId: this.providerId,
        correlationId: correlationId ?? '',
        outcome: 'FAILURE',
        durationMs: latencyMs,
        errorCode: safeError.code,
      });
      this.logger.warn('Bank provider health check failed.', {
        providerId: this.providerId,
        correlationId,
        error: sanitizeData(safeError.toSafeJSON()),
      });

      return {
        status: 'UNREACHABLE',
        providerId: this.providerId,
        latencyMs,
        checkedAt: new Date().toISOString(),
        mode: this.config.enableMockMode ? 'mock' : 'live',
        message: sanitizeText('Bank provider health check failed.'),
      };
    }
  }

  private async observe<T>(
    toolName: string,
    correlationId: string | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await operation();
      this.logger.audit({
        toolName,
        providerId: this.providerId,
        correlationId: correlationId ?? '',
        outcome: 'SUCCESS',
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error: unknown) {
      const safeError = this.toSafeError(error, correlationId);
      this.logger.audit({
        toolName,
        providerId: this.providerId,
        correlationId: correlationId ?? '',
        outcome: 'FAILURE',
        durationMs: Date.now() - startedAt,
        errorCode: safeError.code,
      });
      this.logger.error('Bank provider operation failed.', {
        providerId: this.providerId,
        correlationId,
        error: sanitizeData(safeError.toSafeJSON()),
      });
      throw safeError;
    }
  }

  private toSafeError(
    error: unknown,
    correlationId?: string,
  ): DomainError {
    if (
      error instanceof BankAdapterError ||
      error instanceof CircuitOpenError ||
      error instanceof ConfigurationError ||
      error instanceof RateLimitError ||
      error instanceof ValidationError
    ) {
      return error;
    }

    return new BankAdapterError(this.providerId, correlationId);
  }

  private createApiUrl(
    path: string,
    query?: Record<string, string | number | undefined>,
  ): URL {
    if (/^[a-z][a-z\d+.-]*:/i.test(path)) {
      throw new BankAdapterError(this.providerId);
    }

    const baseUrl = new URL(this.config.baseUrl);
    if (!baseUrl.pathname.endsWith('/')) {
      baseUrl.pathname += '/';
    }

    const url = new URL(path.replace(/^\/+/, ''), baseUrl);
    if (url.origin !== baseUrl.origin) {
      throw new BankAdapterError(this.providerId);
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      throw new BankAdapterError(this.providerId);
    }

    if (
      /(?:transfer|payment|wire|send|card-mutation)/i.test(decodedPath)
    ) {
      throw new BankAdapterError(this.providerId);
    }

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    return url;
  }

  private endpointNotAllowed(correlationId?: string): BankAdapterError {
    return new BankAdapterError(this.providerId, correlationId, {
      code: 'BANK_ENDPOINT_NOT_ALLOWED',
      message: 'The requested bank endpoint is not allowed.',
    });
  }

  private createReadOnlyPostUrl(path: string, correlationId?: string): URL {
    if (
      path.length === 0 ||
      !this.#readOnlyPostPaths.has(path) ||
      !path.startsWith('/') ||
      path.startsWith('//') ||
      /^[a-z][a-z\d+.-]*:/i.test(path) ||
      path.includes('?') ||
      path.includes('#') ||
      path.includes('\\') ||
      hasTraversalSegment(path)
    ) {
      throw this.endpointNotAllowed(correlationId);
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(path);
    } catch {
      throw this.endpointNotAllowed(correlationId);
    }

    if (
      decodedPath.includes('?') ||
      decodedPath.includes('#') ||
      decodedPath.includes('\\') ||
      hasTraversalSegment(decodedPath) ||
      /(?:transfer|payment|wire|send|card-mutation)/i.test(decodedPath)
    ) {
      throw this.endpointNotAllowed(correlationId);
    }

    const baseUrl = new URL(this.config.baseUrl);
    if (!baseUrl.pathname.endsWith('/')) {
      baseUrl.pathname += '/';
    }

    const url = new URL(path.replace(/^\/+/, ''), baseUrl);
    if (
      url.origin !== baseUrl.origin ||
      !url.pathname.startsWith(baseUrl.pathname) ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      throw this.endpointNotAllowed(correlationId);
    }

    return url;
  }

  private serializeJsonBody(body: unknown, correlationId?: string): string {
    try {
      const serialized = JSON.stringify(body === undefined ? {} : body);
      if (typeof serialized !== 'string') {
        throw new Error('Request body could not be serialized.');
      }
      return serialized;
    } catch {
      throw this.endpointNotAllowed(correlationId);
    }
  }

  private performGet<T>(url: URL, correlationId?: string): Promise<T> {
    return this.performApiRequest<T>(url, { method: 'GET' }, correlationId);
  }

  private performPost<T>(
    url: URL,
    body: string,
    options: ReadOnlyPostOptions | undefined,
    correlationId?: string,
  ): Promise<T> {
    return this.performApiRequest<T>(
      url,
      {
        method: 'POST',
        body,
        ...(options?.headers === undefined ? {} : { headers: options.headers }),
      },
      correlationId,
    );
  }

  private async performApiRequest<T>(
    url: URL,
    request: {
      method: 'GET' | 'POST';
      body?: string;
      headers?: Readonly<Record<string, string>>;
    },
    correlationId?: string,
  ): Promise<T> {
    const token = await this.getAccessToken(correlationId);
    const headers = new Headers(request.headers);
    headers.set('Accept', 'application/json');
    if (request.method === 'POST') {
      headers.set('Content-Type', 'application/json');
    }
    headers.set('Authorization', `Bearer ${token}`);

    let response: Response;
    try {
      response = await withTimeout(
        (signal: AbortSignal) =>
          fetch(url, {
            method: request.method,
            redirect: 'manual',
            signal,
            headers,
            ...(request.body === undefined ? {} : { body: request.body }),
          }),
        this.config.timeoutMs,
        this.providerId,
        correlationId,
      );
    } catch {
      throw new ProviderTransportError('bank_api');
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new BankRedirectError(
        this.providerId,
        correlationId,
        'bank_api',
        response.status,
        extractLocationHost(response.headers.get('location'), url),
      );
    }

    if (response.status === 401) {
      throw new UnauthorizedResponseError(
        await this.getProviderResponseDetails(response, 'bank_api', [token]),
        token,
      );
    }
    if (!response.ok) {
      const details = await this.getProviderResponseDetails(
        response,
        'bank_api',
        [token],
      );
      if (response.status === 429) {
        details.retryAfterMs = getRetryAfterMs(response);
      }
      throw new ProviderResponseError(details);
    }

    try {
      const payload: unknown = await response.json();
      return payload as T;
    } catch {
      throw new BankSchemaMismatchError(
        this.providerId,
        correlationId,
        'bank_api',
        response.status,
        this.redactSecretText(sanitizeText(response.statusText), [token]),
      );
    }
  }

  private async getAccessToken(correlationId?: string): Promise<string> {
    if (this.config.singleUseToken === true) {
      return this.fetchAccessToken(correlationId);
    }

    if (
      this.#cachedToken !== null &&
      this.#cachedToken.expiresAt > Date.now()
    ) {
      return this.#cachedToken.value;
    }

    if (this.#tokenRequest !== null) {
      return this.#tokenRequest;
    }

    const tokenRequest = this.fetchAccessToken(correlationId);
    this.#tokenRequest = tokenRequest;
    try {
      return await tokenRequest;
    } finally {
      if (this.#tokenRequest === tokenRequest) {
        this.#tokenRequest = null;
      }
    }
  }

  private async fetchAccessToken(
    correlationId?: string,
    options?: { allowCache?: boolean },
  ): Promise<string> {
    const tokenParams = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });

    if (
      this.config.redirectUri !== undefined &&
      this.config.redirectUri.trim().length > 0
    ) {
      tokenParams.set('redirect_uri', this.config.redirectUri.trim());
    }

    if (
      this.config.scope !== undefined &&
      this.config.scope.trim().length > 0
    ) {
      tokenParams.set('scope', this.config.scope.trim());
    }

    let response: Response;
    try {
      response = await withTimeout(
        (signal: AbortSignal) =>
          fetch(this.config.tokenUrl, {
            method: 'POST',
            redirect: 'manual',
            signal,
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: tokenParams,
          }),
        this.config.timeoutMs,
        this.providerId,
        correlationId,
      );
    } catch {
      throw new ProviderTransportError('oauth_token');
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new BankRedirectError(
        this.providerId,
        correlationId,
        'oauth_token',
        response.status,
        extractLocationHost(
          response.headers.get('location'),
          this.config.tokenUrl,
        ),
      );
    }

    if (!response.ok) {
      const details = await this.getProviderResponseDetails(
        response,
        'oauth_token',
        [this.config.clientId, this.config.clientSecret],
      );
      if (response.status === 429) {
        details.retryAfterMs = getRetryAfterMs(response);
      }
      throw new ProviderResponseError(details);
    }

    let payload: unknown;
    const tokenSchemaMismatch = (): BankSchemaMismatchError =>
      new BankSchemaMismatchError(
        this.providerId,
        correlationId,
        'oauth_token',
        response.status,
        this.redactSecretText(sanitizeText(response.statusText), []),
      );
    try {
      payload = await response.json();
    } catch {
      throw tokenSchemaMismatch();
    }

    if (!isRecord(payload)) {
      throw tokenSchemaMismatch();
    }

    const accessToken = payload.access_token;
    const expiresIn = payload.expires_in;
    if (
      typeof accessToken !== 'string' ||
      accessToken.length === 0 ||
      typeof expiresIn !== 'number' ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0
    ) {
      throw tokenSchemaMismatch();
    }

    if (
      this.config.singleUseToken !== true &&
      options?.allowCache !== false
    ) {
      const safetyMarginMs = Math.min(30_000, Math.floor(expiresIn * 100));
      this.#cachedToken = {
        value: accessToken,
        expiresAt: Date.now() + expiresIn * 1000 - safetyMarginMs,
      };
    }
    return accessToken;
  }

  private async getProviderResponseDetails(
    response: Response,
    stage: ProviderRequestStage,
    additionalSecrets: readonly string[] = [],
  ): Promise<ProviderResponseDetails> {
    let rawBody: string;
    try {
      rawBody = await response.text();
    } catch {
      rawBody = '[Response body could not be read]';
    }

    const providerError = this.extractProviderError(rawBody, additionalSecrets);
    const statusText = this.redactSecretText(
      sanitizeText(response.statusText),
      additionalSecrets,
    );
    return {
      stage,
      statusCode: response.status,
      statusText,
      providerError,
    };
  }

  private extractProviderError(
    rawBody: string,
    additionalSecrets: readonly string[],
  ): ProviderErrorSummary | undefined {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(
        rawBody.slice(0, MAX_PROVIDER_ERROR_BODY_LENGTH),
      ) as unknown;
    } catch {
      return undefined;
    }

    return this.extractAllowlistedProviderError(parsedBody, additionalSecrets);
  }

  private toAllowlistedValue(
    field: ProviderErrorField,
    value: unknown,
    additionalSecrets: readonly string[],
  ): string | number | undefined {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value !== 'string') {
      return undefined;
    }

    const neutralized = sanitizeUntrustedText(
      value,
      UNTRUSTED_TEXT_FIELDS.has(field)
        ? MAX_PROVIDER_ERROR_TEXT_LENGTH
        : MAX_PROVIDER_ERROR_CODE_LENGTH,
    );
    const safeValue = this.redactSecretText(
      sanitizeText(neutralized),
      additionalSecrets,
    );
    return safeValue.length === 0 ? undefined : safeValue;
  }

  private redactSecretText(
    value: string,
    additionalSecrets: readonly string[],
  ): string {
    let sanitized = value.replace(LABELED_SECRET_PATTERN, '$1[REDACTED]');
    for (const secret of [
      this.config.clientId,
      this.config.clientSecret,
      this.config.consentId?.trim() ?? '',
      this.#cachedToken?.value ?? '',
      ...additionalSecrets,
    ]) {
      if (secret.length > 0) {
        sanitized = sanitized.split(secret).join('[REDACTED]');
      }
    }
    return sanitized;
  }
}
