import { createHash } from 'node:crypto';
import type {
  BankAccount,
  BankTransaction,
  CurrencyCode,
  Money,
  TransactionFilter,
} from '../../domain/models.js';
import { BankAdapterError, ConfigurationError } from '../../domain/errors.js';
import { BankAdapterRegistry } from '../../application/bank-adapter.factory.js';
import { Logger } from '../observability/logger.js';
import { maskIban } from '../security/sanitizer.js';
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCurrencyCode(value: unknown): value is CurrencyCode {
  return value === 'TRY' || value === 'USD' || value === 'EUR' || value === 'GBP';
}

function normalizeCurrencyCode(value: unknown): CurrencyCode | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized === 'TL') {
    return 'TRY';
  }
  return isCurrencyCode(normalized) ? normalized : undefined;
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

function isGarantiRawTransaction(
  value: unknown,
): value is GarantiRawTransaction {
  return (
    isRecord(value) &&
    typeof value.transactionId === 'string' &&
    typeof value.accountId === 'string' &&
    typeof value.amount === 'number' &&
    Number.isFinite(value.amount) &&
    isCurrencyCode(value.currencyCode) &&
    (value.direction === 'INBOUND' || value.direction === 'OUTBOUND') &&
    typeof value.description === 'string' &&
    typeof value.category === 'string' &&
    typeof value.transactionDate === 'string' &&
    !Number.isNaN(Date.parse(value.transactionDate)) &&
    typeof value.referenceId === 'string'
  );
}

const GARANTI_ACCOUNT_INFO_PATH =
  '/balancesandmovements/accountinformation/account/v1/';

export const GARANTI_READ_ONLY_POST_PATHS = Object.freeze([
  GARANTI_ACCOUNT_INFO_PATH,
  '/balancesandmovements/accountinformation/transaction/v1/gettransactions',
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

  private parseAccountInfoResponse(
    response: unknown,
    correlationId?: string,
  ): readonly ParsedGarantiAccount[] {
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
      response.accounts === undefined
    ) {
      throw this.providerServiceError(
        correlationId,
        this.extractAllowlistedProviderError(response),
        200,
      );
    } else {
      throw this.schemaMismatch(correlationId);
    }

    if (!Array.isArray(response.accounts)) {
      throw this.schemaMismatch(correlationId);
    }

    const parsed: ParsedGarantiAccount[] = [];
    for (const rawAccount of response.accounts) {
      const account = parseGarantiEbsAccount(rawAccount);
      if (account === undefined) {
        throw this.schemaMismatch(correlationId);
      }
      parsed.push(account);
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

  private async fetchSingleGarantiAccount(
    accountId: string,
    correlationId?: string,
  ): Promise<BankAccount> {
    const consentId = this.requireConsentId(correlationId);
    let locator = this.#accountLocatorMap.get(accountId);

    if (locator === undefined) {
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
      locator = matches[0]?.locator;
      if (locator === undefined) {
        throw this.accountLookupError('BANK_ACCOUNT_NOT_FOUND', correlationId);
      }
    }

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

    const response = await this.requestGet<unknown>(
      `/accounts/${encodeURIComponent(filter.accountId)}/transactions`,
      {
        startDate: filter.startDate.toISOString(),
        endDate: filter.endDate.toISOString(),
        limit: filter.limit,
        offset: filter.offset,
      },
      correlationId,
    );
    if (!Array.isArray(response) || !response.every(isGarantiRawTransaction)) {
      throw this.schemaMismatch(correlationId);
    }

    return response.map((transaction) =>
      this.normalizeTransaction(transaction),
    );
  }

  protected override async pingApi(correlationId?: string): Promise<void> {
    if (!this.useMockMode) {
      await this.requestGet<unknown>('/accounts', undefined, correlationId);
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
    return transactions
      .filter(
        (transaction) =>
          transaction.accountId === filter.accountId &&
          transaction.transactionDate >= filter.startDate &&
          transaction.transactionDate <= filter.endDate,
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
