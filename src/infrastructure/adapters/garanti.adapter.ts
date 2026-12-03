import { createHash } from 'node:crypto';
import type {
  BankAccount,
  BankTransaction,
  CurrencyCode,
  Money,
  TransactionFilter,
} from '../../domain/models.js';
import {
  BankAdapterError,
  ConfigurationError,
  ValidationError,
} from '../../domain/errors.js';
import { BankAdapterRegistry } from '../../application/bank-adapter.factory.js';
import { Logger } from '../observability/logger.js';
import {
  maskIban,
  sanitizeText,
  sanitizeUntrustedText,
} from '../security/sanitizer.js';
import {
  OAuthBankAdapterBase,
  type OAuthAdapterConfig,
} from './oauth-bank-adapter.base.js';

interface GarantiRawAccount {
  accountId: string;
  iban: string;
  accountName: string;
  accountType: string;
  balance: number;
  currencyCode: CurrencyCode;
  isActive: boolean;
  updatedAt: string;
}

interface GarantiRawTransaction {
  transactionId: string;
  accountId: string;
  amount: number;
  currencyCode: CurrencyCode;
  direction: 'INBOUND' | 'OUTBOUND';
  description: string;
  category: string;
  transactionDate: string;
  referenceId: string;
}

interface GarantiAccountLocator {
  readonly unitNum: string;
  readonly accountNum: string;
}

interface ParsedGarantiAccount {
  readonly locator: GarantiAccountLocator;
  readonly account: BankAccount;
}

const MOCK_ACCOUNTS: readonly GarantiRawAccount[] = [
  {
    accountId: 'garanti-try-demand-001',
    iban: 'TR120006200000000012345678',
    accountName: 'Günlük Hesabım',
    accountType: 'VADESIZ',
    balance: 42500.75,
    currencyCode: 'TRY',
    isActive: true,
    updatedAt: '2025-01-15T10:30:00.000Z',
  },
  {
    accountId: 'garanti-try-term-002',
    iban: 'TR340006200000000012345679',
    accountName: 'Birikim Vadeli',
    accountType: 'VADELI',
    balance: 125000,
    currencyCode: 'TRY',
    isActive: true,
    updatedAt: '2025-01-15T10:30:00.000Z',
  },
  {
    accountId: 'garanti-usd-term-003',
    iban: 'TR560006200000000012345680',
    accountName: 'USD Vadeli',
    accountType: 'VADELI',
    balance: 2750.5,
    currencyCode: 'USD',
    isActive: true,
    updatedAt: '2025-01-15T10:30:00.000Z',
  },
];

const MOCK_TRANSACTIONS: readonly GarantiRawTransaction[] = [
  {
    transactionId: 'mock-txn-try-001',
    accountId: 'garanti-try-demand-001',
    amount: 12500,
    currencyCode: 'TRY',
    direction: 'INBOUND',
    description: 'Maaş ödemesi',
    category: 'GELİR',
    transactionDate: '2025-01-10T09:00:00.000Z',
    referenceId: 'mock-ref-try-001',
  },
  {
    transactionId: 'mock-txn-try-002',
    accountId: 'garanti-try-demand-001',
    amount: 845.9,
    currencyCode: 'TRY',
    direction: 'OUTBOUND',
    description: 'Market alışverişi',
    category: 'ALIŞVERİŞ',
    transactionDate: '2025-01-12T14:20:00.000Z',
    referenceId: 'mock-ref-try-002',
  },
  {
    transactionId: 'mock-txn-term-001',
    accountId: 'garanti-try-term-002',
    amount: 1875,
    currencyCode: 'TRY',
    direction: 'INBOUND',
    description: 'Vadeli hesap faiz getirisi',
    category: 'FAİZ',
    transactionDate: '2025-01-15T08:00:00.000Z',
    referenceId: 'mock-ref-term-001',
  },
  {
    transactionId: 'mock-txn-usd-001',
    accountId: 'garanti-usd-term-003',
    amount: 42.5,
    currencyCode: 'USD',
    direction: 'INBOUND',
    description: 'Vadeli hesap faiz getirisi',
    category: 'FAİZ',
    transactionDate: '2025-01-15T08:00:00.000Z',
    referenceId: 'mock-ref-usd-001',
  },
];

type KnownCurrencyCode = Exclude<CurrencyCode, 'UNKNOWN'>;

interface ResolvedGarantiTransactionQuery {
  readonly startDate: string;
  readonly endDate: string;
  readonly offset: number;
  readonly limit: number;
}

const UTC_PLUS_3_OFFSET_MS = 3 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_TRANSACTION_WINDOW_DAYS = 7;
const MAX_TRANSACTION_WINDOW_DAYS = 30;
const MAX_TRANSACTION_PAGINATION_WINDOW = 500;
const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKnownCurrencyCode(value: unknown): value is KnownCurrencyCode {
  return value === 'TRY' || value === 'USD' || value === 'EUR' || value === 'GBP';
}

function normalizeCurrencyCode(value: unknown): KnownCurrencyCode | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized === 'TL') {
    return 'TRY';
  }
  return isKnownCurrencyCode(normalized) ? normalized : undefined;
}

function normalizeTransactionCurrencyCode(
  value: unknown,
): CurrencyCode | undefined {
  if (value === null || value === undefined) {
    return 'UNKNOWN';
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized.length === 0) {
    return 'UNKNOWN';
  }
  if (normalized === 'TL') {
    return 'TRY';
  }
  return isKnownCurrencyCode(normalized) ? normalized : 'UNKNOWN';
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function toUtcPlus3DayNumber(date: Date): number {
  return Math.floor((date.getTime() + UTC_PLUS_3_OFFSET_MS) / MS_PER_DAY);
}

function formatUtcPlus3DayNumber(dayNumber: number): string {
  const utcDate = new Date(dayNumber * MS_PER_DAY);
  const year = String(utcDate.getUTCFullYear()).padStart(4, '0');
  const month = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(utcDate.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function readOptionalString(
  value: unknown,
): { valid: true; value: string } | { valid: false } {
  if (value === undefined || value === null) {
    return { valid: true, value: '' };
  }
  if (typeof value !== 'string') {
    return { valid: false };
  }
  return { valid: true, value };
}

function parseNonNegativeAmount(value: unknown): number | undefined {
  const parsed = parseBalanceAmount(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function parseTransactionDirection(
  value: unknown,
): 'INBOUND' | 'OUTBOUND' | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized === 'A') {
    return 'INBOUND';
  }
  if (normalized === 'B') {
    return 'OUTBOUND';
  }
  return undefined;
}

function parseTransactionDateValue(value: unknown): Date | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const dateOnlyMatch = ISO_DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnlyMatch !== null) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    ) {
      return parsed;
    }
    return undefined;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp);
}

function normalizeNumericIdentifier(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? String(value) : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function parseNumericCode(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed);
    }
  }
  return undefined;
}

function parseBalanceAmount(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseUpdatedAt(raw: Record<string, unknown>): Date | undefined {
  for (const candidate of [raw.lastActivityDate, raw.accountInstanceId]) {
    if (candidate === undefined) {
      continue;
    }
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      return undefined;
    }
    const timestamp = Date.parse(candidate.trim());
    if (!Number.isNaN(timestamp)) {
      return new Date(timestamp);
    }
    return undefined;
  }
  return new Date(0);
}

export function deriveGarantiAccountId(
  unitNum: string,
  accountNum: string,
): string {
  return createHash('sha256')
    .update(`garanti-ebs:v1:${unitNum}:${accountNum}`)
    .digest('hex');
}

function parseGarantiEbsAccount(
  value: unknown,
): ParsedGarantiAccount | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const unitNum = normalizeNumericIdentifier(value.unitNum);
  const accountNum = normalizeNumericIdentifier(value.accountNum);
  const rawIban =
    typeof value.IBAN === 'string'
      ? value.IBAN.trim()
      : typeof value.iban === 'string'
        ? value.iban.trim()
        : '';
  const currency = normalizeCurrencyCode(value.currencyCode);
  if (
    unitNum === undefined ||
    accountNum === undefined ||
    rawIban.length === 0 ||
    currency === undefined
  ) {
    return undefined;
  }

  if (!Array.isArray(value.balances) || value.balances.length === 0) {
    return undefined;
  }

  let availableBalance: number | undefined;
  let ledgerBalance: number | undefined;
  for (const entry of value.balances) {
    if (!isRecord(entry) || typeof entry.type !== 'string') {
      return undefined;
    }
    const normalizedType = entry.type.trim().toLowerCase();
    const amount = parseBalanceAmount(entry.Amount ?? entry.amount);
    if (normalizedType.length === 0 || amount === undefined) {
      return undefined;
    }
    if (normalizedType === 'availablebalance' && availableBalance === undefined) {
      availableBalance = amount;
    } else if (normalizedType === 'balance' && ledgerBalance === undefined) {
      ledgerBalance = amount;
    }
  }

  const selectedAmount = availableBalance ?? ledgerBalance;
  if (selectedAmount === undefined) {
    return undefined;
  }

  if (
    value.productName !== undefined &&
    typeof value.productName !== 'string'
  ) {
    return undefined;
  }
  if (
    value.accountType !== undefined &&
    typeof value.accountType !== 'string'
  ) {
    return undefined;
  }

  const accountType =
    typeof value.accountType === 'string' && value.accountType.trim().length > 0
      ? value.accountType.trim()
      : 'ACCOUNT';
  const productName =
    typeof value.productName === 'string' ? value.productName.trim() : '';
  const accountName =
    productName.length > 0 ? productName : accountType;

  let isActive = true;
  if (typeof value.status === 'boolean') {
    isActive = value.status;
  } else if (typeof value.status === 'string') {
    isActive = value.status.trim().toUpperCase() === 'A';
  } else if (value.status !== undefined) {
    return undefined;
  }

  const updatedAt = parseUpdatedAt(value);
  if (updatedAt === undefined) {
    return undefined;
  }

  const id = deriveGarantiAccountId(unitNum, accountNum);
  return {
    locator: { unitNum, accountNum },
    account: {
      id,
      iban: rawIban,
      maskedIban: maskIban(rawIban),
      accountName,
      accountType,
      balance: {
        amount: selectedAmount,
        currency,
      },
      isActive,
      updatedAt,
    },
  };
}

function parseGarantiEbsTransaction(
  value: unknown,
  requestedAccountId: string,
  index: number,
): BankTransaction | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  let accountId = requestedAccountId;
  const hasUnitNum = value.unitNum !== undefined && value.unitNum !== null;
  const hasAccountNum =
    value.accountNum !== undefined && value.accountNum !== null;
  if (hasUnitNum || hasAccountNum) {
    const unitNum = normalizeNumericIdentifier(value.unitNum);
    const accountNum = normalizeNumericIdentifier(value.accountNum);
    if (unitNum === undefined || accountNum === undefined) {
      return undefined;
    }
    accountId = deriveGarantiAccountId(unitNum, accountNum);
  }

  const amount = parseNonNegativeAmount(value.amount);
  const currency = normalizeTransactionCurrencyCode(value.currencyCode);
  const direction = parseTransactionDirection(value.txnCreditDebitIndicator);
  if (amount === undefined || currency === undefined || direction === undefined) {
    return undefined;
  }

  const rawDateCandidate =
    value.activityDate !== undefined && value.activityDate !== null
      ? value.activityDate
      : value.valueDate;
  const transactionDate = parseTransactionDateValue(rawDateCandidate);
  if (transactionDate === undefined) {
    return undefined;
  }

  const rawExplanation = readOptionalString(value.explanation);
  const rawClassification = readOptionalString(value.clasificationCode);
  const rawClassificationAlt = readOptionalString(value.classificationCode);
  const rawTransactionType = readOptionalString(value.transactionId);
  const rawInstanceId = readOptionalString(value.transactionInstanceId);
  const rawReferenceId = readOptionalString(value.transactionReferenceId);
  if (
    !rawExplanation.valid ||
    !rawClassification.valid ||
    !rawClassificationAlt.valid ||
    !rawTransactionType.valid ||
    !rawInstanceId.valid ||
    !rawReferenceId.valid
  ) {
    return undefined;
  }

  const description = sanitizeText(sanitizeUntrustedText(rawExplanation.value));
  const category =
    sanitizeUntrustedText(rawClassification.value, 64) ||
    sanitizeUntrustedText(rawClassificationAlt.value, 64) ||
    sanitizeUntrustedText(rawTransactionType.value, 64) ||
    'UNCATEGORIZED';

  const instanceId = sanitizeUntrustedText(rawInstanceId.value, 128);
  const referenceCandidate = sanitizeUntrustedText(rawReferenceId.value, 128);
  const id =
    instanceId ||
    referenceCandidate ||
    createHash('sha256')
      .update(
        `garanti-txn:v1:${accountId}:${transactionDate.toISOString()}:${direction}:${amount}:${currency}:${category}:${description}:${index}`,
      )
      .digest('hex');
  const referenceId = referenceCandidate || id;

  return {
    id,
    accountId,
    amount: {
      amount,
      currency,
    },
    direction,
    description,
    category,
    transactionDate,
    referenceId,
  };
}

function resolveGarantiTransactionQuery(
  filter: TransactionFilter,
  correlationId?: string,
): ResolvedGarantiTransactionQuery {
  if (filter.accountId.trim().length === 0) {
    throw new ValidationError(correlationId, 'Account identifier is required.');
  }

  if (
    !Number.isInteger(filter.offset) ||
    filter.offset < 0 ||
    !Number.isInteger(filter.limit) ||
    filter.limit < 1
  ) {
    throw new ValidationError(
      correlationId,
      'Transaction pagination parameters are invalid.',
    );
  }

  if (filter.offset + filter.limit > MAX_TRANSACTION_PAGINATION_WINDOW) {
    throw new ValidationError(
      correlationId,
      'Transaction pagination window cannot exceed 500 items.',
    );
  }

  const { startDate, endDate } = filter;
  if (startDate !== undefined && !isValidDate(startDate)) {
    throw new ValidationError(
      correlationId,
      'Transaction startDate must be a valid date.',
    );
  }
  if (endDate !== undefined && !isValidDate(endDate)) {
    throw new ValidationError(
      correlationId,
      'Transaction endDate must be a valid date.',
    );
  }
  if (
    startDate !== undefined &&
    endDate !== undefined &&
    startDate.getTime() > endDate.getTime()
  ) {
    throw new ValidationError(
      correlationId,
      'Transaction startDate must not be after endDate.',
    );
  }

  const todayUtcPlus3Day = toUtcPlus3DayNumber(new Date());
  let startDay: number;
  let endDay: number;

  if (startDate === undefined) {
    if (endDate === undefined) {
      endDay = todayUtcPlus3Day;
      startDay = endDay - DEFAULT_TRANSACTION_WINDOW_DAYS;
    } else {
      endDay = toUtcPlus3DayNumber(endDate);
      startDay = endDay - DEFAULT_TRANSACTION_WINDOW_DAYS;
    }
  } else if (endDate === undefined) {
    startDay = toUtcPlus3DayNumber(startDate);
    endDay =
      startDay <= todayUtcPlus3Day
        ? Math.min(startDay + DEFAULT_TRANSACTION_WINDOW_DAYS, todayUtcPlus3Day)
        : startDay + DEFAULT_TRANSACTION_WINDOW_DAYS;
  } else {
    startDay = toUtcPlus3DayNumber(startDate);
    endDay = toUtcPlus3DayNumber(endDate);
  }

  if (startDay > endDay) {
    throw new ValidationError(
      correlationId,
      'Transaction startDate must not be after endDate.',
    );
  }

  if (endDay - startDay > MAX_TRANSACTION_WINDOW_DAYS) {
    throw new ValidationError(
      correlationId,
      'Transaction date range cannot exceed 30 days.',
    );
  }

  return {
    startDate: formatUtcPlus3DayNumber(startDay),
    endDate: formatUtcPlus3DayNumber(endDay),
    offset: filter.offset,
    limit: filter.limit,
  };
}

const GARANTI_ACCOUNT_INFO_PATH =
  '/balancesandmovements/accountinformation/account/v1/';
const GARANTI_TRANSACTIONS_PATH =
  '/balancesandmovements/accountinformation/transaction/v1/gettransactions';

export const GARANTI_READ_ONLY_POST_PATHS = Object.freeze([
  GARANTI_ACCOUNT_INFO_PATH,
  GARANTI_TRANSACTIONS_PATH,
] as const);

export class GarantiBankAdapter extends OAuthBankAdapterBase {
  readonly #accountLocatorMap = new Map<string, GarantiAccountLocator>();

  public constructor(
    config: OAuthAdapterConfig,
    logger: Logger = new Logger(),
  ) {
    if (
      !config.enableMockMode &&
      (config.clientId.trim().length === 0 ||
        config.clientSecret.trim().length === 0)
    ) {
      throw new ConfigurationError(
        undefined,
        'Bank credentials are required when mock mode is disabled.',
      );
    }
    super(
      'garanti',
      'Garanti BBVA',
      {
        ...config,
        singleUseToken: true,
        readOnlyPostPaths: GARANTI_READ_ONLY_POST_PATHS,
      },
      logger,
    );
  }

  protected override async fetchAccountsFromApi(
    correlationId?: string,
  ): Promise<readonly BankAccount[]> {
    if (this.useMockMode) {
      return MOCK_ACCOUNTS.map((account) => this.normalizeAccount(account));
    }

    const consentId = this.requireConsentId(correlationId);
    const response = await this.requestReadOnlyPost<unknown>(
      GARANTI_ACCOUNT_INFO_PATH,
      { consentId },
      correlationId,
    );
    const parsedAccounts = this.parseAccountInfoResponse(
      response,
      correlationId,
    );
    this.recordAccountLocators(parsedAccounts);

    return parsedAccounts.map((entry) => entry.account);
  }

  protected override async fetchAccountDetailsFromApi(
    accountId: string,
    correlationId?: string,
  ): Promise<BankAccount> {
    if (this.useMockMode) {
      const account = MOCK_ACCOUNTS.find((item) => item.accountId === accountId);
      if (account === undefined) {
        throw new BankAdapterError(this.providerId, correlationId);
      }
      return this.normalizeAccount(account);
    }

    return this.fetchSingleGarantiAccount(accountId, correlationId);
  }

  protected override async fetchAccountBalanceFromApi(
    accountId: string,
    correlationId?: string,
  ): Promise<Money> {
    if (this.useMockMode) {
      const account = MOCK_ACCOUNTS.find((item) => item.accountId === accountId);
      if (account === undefined) {
        throw new BankAdapterError(this.providerId, correlationId);
      }
      return {
        amount: account.balance,
        currency: account.currencyCode,
      };
    }

    const account = await this.fetchSingleGarantiAccount(
      accountId,
      correlationId,
    );
    return account.balance;
  }

  private requireConsentId(correlationId?: string): string {
    const consentId = this.config.consentId?.trim() ?? '';
    if (consentId.length === 0) {
      throw new ConfigurationError(
        correlationId,
        'BANK_GARANTI_CONSENT_ID is required for live Garanti API requests.',
      );
    }
    return consentId;
  }

  private accountLookupError(
    code: 'BANK_ACCOUNT_NOT_FOUND' | 'BANK_ACCOUNT_AMBIGUOUS',
    correlationId?: string,
  ): BankAdapterError {
    return new BankAdapterError(this.providerId, correlationId, {
      code,
      message:
        code === 'BANK_ACCOUNT_NOT_FOUND'
          ? 'The requested bank account could not be found.'
          : 'The requested bank account identifier matched multiple accounts.',
    });
  }

  private assertGarantiEnvelopeSuccess(
    response: unknown,
    payloadField: 'accounts' | 'transactions',
    correlationId?: string,
  ): readonly unknown[] {
    if (!isRecord(response)) {
      throw this.schemaMismatch(correlationId);
    }

    const result = response.result;
    if (isRecord(result)) {
      const returnCode = parseNumericCode(result.returnCode);
      const reasonCode = parseNumericCode(
        result.reasonCode ?? result.ReasonCode,
      );
      if (returnCode !== undefined || reasonCode !== undefined) {
        if (returnCode !== 200 || reasonCode !== 1) {
          throw this.providerServiceError(
            correlationId,
            this.extractAllowlistedProviderError(response),
            200,
          );
        }
      } else if (result.code !== undefined || result.info !== undefined) {
        throw this.providerServiceError(
          correlationId,
          this.extractAllowlistedProviderError(response),
          200,
        );
      } else {
        throw this.schemaMismatch(correlationId);
      }
    } else if (
      (response.code !== undefined || response.info !== undefined) &&
      response[payloadField] === undefined
    ) {
      throw this.providerServiceError(
        correlationId,
        this.extractAllowlistedProviderError(response),
        200,
      );
    } else {
      throw this.schemaMismatch(correlationId);
    }

    const items = response[payloadField];
    if (!Array.isArray(items)) {
      throw this.schemaMismatch(correlationId);
    }

    return items;
  }

  private parseAccountInfoResponse(
    response: unknown,
    correlationId?: string,
  ): readonly ParsedGarantiAccount[] {
    const rawAccounts = this.assertGarantiEnvelopeSuccess(
      response,
      'accounts',
      correlationId,
    );

    const parsed: ParsedGarantiAccount[] = [];
    for (const rawAccount of rawAccounts) {
      const account = parseGarantiEbsAccount(rawAccount);
      if (account === undefined) {
        throw this.schemaMismatch(correlationId);
      }
      parsed.push(account);
    }

    return parsed;
  }

  private parseTransactionsResponse(
    response: unknown,
    requestedAccountId: string,
    correlationId?: string,
  ): readonly BankTransaction[] {
    const rawTransactions = this.assertGarantiEnvelopeSuccess(
      response,
      'transactions',
      correlationId,
    );

    const parsed: BankTransaction[] = [];
    for (let index = 0; index < rawTransactions.length; index += 1) {
      const transaction = parseGarantiEbsTransaction(
        rawTransactions[index],
        requestedAccountId,
        index,
      );
      if (transaction === undefined) {
        throw this.schemaMismatch(correlationId);
      }
      parsed.push(transaction);
    }

    return parsed;
  }

  private recordAccountLocators(
    entries: readonly ParsedGarantiAccount[],
  ): void {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      counts.set(entry.account.id, (counts.get(entry.account.id) ?? 0) + 1);
    }
    for (const entry of entries) {
      if (counts.get(entry.account.id) === 1) {
        this.#accountLocatorMap.set(entry.account.id, entry.locator);
      } else {
        this.#accountLocatorMap.delete(entry.account.id);
      }
    }
  }

  private async resolveAccountLocator(
    accountId: string,
    consentId: string,
    correlationId?: string,
  ): Promise<GarantiAccountLocator> {
    const cached = this.#accountLocatorMap.get(accountId);
    if (cached !== undefined) {
      return cached;
    }

    const listResponse = await this.requestReadOnlyPost<unknown>(
      GARANTI_ACCOUNT_INFO_PATH,
      { consentId },
      correlationId,
    );
    const listedAccounts = this.parseAccountInfoResponse(
      listResponse,
      correlationId,
    );
    this.recordAccountLocators(listedAccounts);

    const matches = listedAccounts.filter(
      (entry) => entry.account.id === accountId,
    );
    if (matches.length === 0) {
      throw this.accountLookupError('BANK_ACCOUNT_NOT_FOUND', correlationId);
    }
    if (matches.length > 1) {
      throw this.accountLookupError('BANK_ACCOUNT_AMBIGUOUS', correlationId);
    }
    const locator = matches[0]?.locator;
    if (locator === undefined) {
      throw this.accountLookupError('BANK_ACCOUNT_NOT_FOUND', correlationId);
    }
    return locator;
  }

  private async fetchSingleGarantiAccount(
    accountId: string,
    correlationId?: string,
  ): Promise<BankAccount> {
    const consentId = this.requireConsentId(correlationId);
    const locator = await this.resolveAccountLocator(
      accountId,
      consentId,
      correlationId,
    );

    const targetResponse = await this.requestReadOnlyPost<unknown>(
      GARANTI_ACCOUNT_INFO_PATH,
      {
        consentId,
        unitNum: locator.unitNum,
        accountNum: locator.accountNum,
      },
      correlationId,
    );
    const targetAccounts = this.parseAccountInfoResponse(
      targetResponse,
      correlationId,
    );
    if (targetAccounts.length === 0) {
      throw this.accountLookupError('BANK_ACCOUNT_NOT_FOUND', correlationId);
    }
    if (targetAccounts.length > 1) {
      throw this.accountLookupError('BANK_ACCOUNT_AMBIGUOUS', correlationId);
    }
    const matched = targetAccounts[0];
    if (matched === undefined || matched.account.id !== accountId) {
      throw this.accountLookupError('BANK_ACCOUNT_NOT_FOUND', correlationId);
    }
    return matched.account;
  }

  protected override async fetchTransactionsFromApi(
    filter: TransactionFilter,
    correlationId?: string,
  ): Promise<readonly BankTransaction[]> {
    if (this.useMockMode) {
      return this.filterTransactions(
        MOCK_TRANSACTIONS.map((transaction) =>
          this.normalizeTransaction(transaction),
        ),
        filter,
      );
    }

    const query = resolveGarantiTransactionQuery(filter, correlationId);
    const consentId = this.requireConsentId(correlationId);
    const locator = await this.resolveAccountLocator(
      filter.accountId,
      consentId,
      correlationId,
    );

    const response = await this.requestReadOnlyPost<unknown>(
      GARANTI_TRANSACTIONS_PATH,
      {
        consentId,
        unitNum: locator.unitNum,
        accountNum: locator.accountNum,
        startDate: query.startDate,
        endDate: query.endDate,
      },
      correlationId,
    );

    const transactions = this.parseTransactionsResponse(
      response,
      filter.accountId,
      correlationId,
    );
    return transactions.slice(query.offset, query.offset + query.limit);
  }

  protected override async pingApi(correlationId?: string): Promise<void> {
    if (!this.useMockMode) {
      await this.probeTokenEndpoint(correlationId);
    }
  }

  private get useMockMode(): boolean {
    return this.config.enableMockMode;
  }

  private normalizeAccount(raw: GarantiRawAccount): BankAccount {
    return {
      id: raw.accountId,
      iban: raw.iban,
      maskedIban: maskIban(raw.iban),
      accountName: raw.accountName,
      accountType: raw.accountType,
      balance: {
        amount: raw.balance,
        currency: raw.currencyCode,
      },
      isActive: raw.isActive,
      updatedAt: new Date(raw.updatedAt),
    };
  }

  private normalizeTransaction(
    raw: GarantiRawTransaction,
  ): BankTransaction {
    return {
      id: raw.transactionId,
      accountId: raw.accountId,
      amount: {
        amount: raw.amount,
        currency: raw.currencyCode,
      },
      direction: raw.direction,
      description: raw.description,
      category: raw.category,
      transactionDate: new Date(raw.transactionDate),
      referenceId: raw.referenceId,
    };
  }

  private filterTransactions(
    transactions: readonly BankTransaction[],
    filter: TransactionFilter,
  ): readonly BankTransaction[] {
    const startDate = filter.startDate ?? new Date(0);
    const endDate = filter.endDate ?? new Date();
    return transactions
      .filter(
        (transaction) =>
          transaction.accountId === filter.accountId &&
          transaction.transactionDate >= startDate &&
          transaction.transactionDate <= endDate,
      )
      .slice(filter.offset, filter.offset + filter.limit);
  }
}

export function registerGarantiAdapter(
  config: OAuthAdapterConfig,
  logger?: Logger,
): void {
  BankAdapterRegistry.register(
    'garanti',
    () => new GarantiBankAdapter(config, logger),
  );
}
