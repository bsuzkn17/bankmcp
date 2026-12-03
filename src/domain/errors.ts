export interface SafeErrorJSON {
  name: string;
  code: string;
  message: string;
  statusCode: number;
  isOperational: boolean;
  correlationId: string | undefined;
}

export abstract class DomainError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly isOperational: boolean;
  public readonly correlationId: string | undefined;

  protected constructor(
    code: string,
    message: string,
    statusCode: number,
    isOperational: boolean,
    correlationId?: string,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    this.correlationId = correlationId;
  }

  public toSafeJSON(): SafeErrorJSON {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
      isOperational: this.isOperational,
      correlationId: this.correlationId,
    };
  }
}

export class ConfigurationError extends DomainError {
  public constructor(correlationId?: string, message?: string) {
    super(
      'CONFIGURATION_ERROR',
      message ?? 'Required application configuration is missing or invalid.',
      500,
      false,
      correlationId,
    );
  }
}

export class ValidationError extends DomainError {
  public constructor(correlationId?: string, message?: string) {
    super(
      'VALIDATION_ERROR',
      message ?? 'The provided request parameters are invalid.',
      400,
      true,
      correlationId,
    );
  }
}

export type BankProviderStage = 'oauth_token' | 'bank_api';

export interface BankAdapterErrorVariant {
  code: string;
  message: string;
}

const DEFAULT_BANK_ADAPTER_ERROR_VARIANT: BankAdapterErrorVariant = {
  code: 'BANK_ADAPTER_ERROR',
  message: 'The bank provider request failed.',
};

export class BankAdapterError extends DomainError {
  public constructor(
    public readonly providerId: string,
    correlationId?: string,
    variant: BankAdapterErrorVariant = DEFAULT_BANK_ADAPTER_ERROR_VARIANT,
  ) {
    super(variant.code, variant.message, 502, true, correlationId);
  }
}

export interface BankSchemaMismatchErrorJSON extends SafeErrorJSON {
  stage: BankProviderStage;
  providerStatusCode?: number;
  providerStatusText?: string;
}

/**
 * Raised when a provider response cannot be parsed or does not match the
 * schema the adapter expects. It remains a BankAdapterError for callers.
 */
export class BankSchemaMismatchError extends BankAdapterError {
  public constructor(
    providerId: string,
    correlationId: string | undefined,
    public readonly stage: BankProviderStage,
    public readonly providerStatusCode?: number,
    public readonly providerStatusText?: string,
  ) {
    super(providerId, correlationId, {
      code: 'BANK_SCHEMA_MISMATCH',
      message: 'The bank provider response did not match the expected schema.',
    });
  }

  public override toSafeJSON(): BankSchemaMismatchErrorJSON {
    return {
      ...super.toSafeJSON(),
      stage: this.stage,
      ...(this.providerStatusCode === undefined
        ? {}
        : { providerStatusCode: this.providerStatusCode }),
      ...(this.providerStatusText === undefined
        ? {}
        : { providerStatusText: this.providerStatusText }),
    };
  }
}

export interface BankRedirectErrorJSON extends SafeErrorJSON {
  stage: BankProviderStage;
  providerStatusCode: number;
  locationHost?: string;
}

/**
 * Raised when a bank provider responds with an HTTP 3xx redirect.
 * Redirects are never followed and response bodies are never read.
 */
export class BankRedirectError extends BankAdapterError {
  public constructor(
    providerId: string,
    correlationId: string | undefined,
    public readonly stage: BankProviderStage,
    public readonly providerStatusCode: number,
    public readonly locationHost?: string,
  ) {
    super(providerId, correlationId, {
      code: 'BANK_REDIRECT_ERROR',
      message: 'The bank provider returned an unexpected redirect response.',
    });
  }

  public override toSafeJSON(): BankRedirectErrorJSON {
    return {
      ...super.toSafeJSON(),
      stage: this.stage,
      providerStatusCode: this.providerStatusCode,
      ...(this.locationHost === undefined
        ? {}
        : { locationHost: this.locationHost }),
    };
  }
}

export class RateLimitError extends DomainError {
  public constructor(
    public readonly retryAfterMs: number,
    correlationId?: string,
  ) {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
      throw new RangeError('retryAfterMs must be a non-negative finite number.');
    }

    super(
      'RATE_LIMIT_ERROR',
      'The bank provider rate limit was exceeded.',
      429,
      true,
      correlationId,
    );
  }
}

export class CircuitOpenError extends DomainError {
  public constructor(correlationId?: string) {
    super(
      'CIRCUIT_OPEN_ERROR',
      'The bank provider circuit breaker is open.',
      503,
      true,
      correlationId,
    );
  }
}
