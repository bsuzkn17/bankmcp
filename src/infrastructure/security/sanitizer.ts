const REDACTED = '[REDACTED]';
const IBAN_PATTERN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/gi;
const CARD_PATTERN = /\b(?:\d[ -]*?){13,19}\b/g;
const JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

export function maskIban(iban: string): string {
  const compactIban = iban.replace(/\s+/g, '');
  const prefix = compactIban.slice(0, 4);
  const suffix = compactIban.slice(-4);
  const maskedLength = Math.max(compactIban.length - 8, 0);

  return `${prefix}${'*'.repeat(maskedLength)}${suffix}`;
}

export function maskCardNumber(pan: string): string {
  const digits = pan.replace(/\D/g, '');
  const lastFour = digits.slice(-4);

  return `**** **** **** ${lastFour}`;
}

export function maskTckn(tckn: string): string {
  const digits = tckn.replace(/\D/g, '');
  const lastTwo = digits.slice(-2);

  return `${'*'.repeat(Math.max(digits.length - 2, 0))}${lastTwo}`;
}

/**
 * Luhn (mod 10) checksum. Used as a gate so that long numeric references
 * (transaction ids, EFT references) are not mistaken for card numbers.
 */
export function isLuhnValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) {
    return false;
  }

  let sum = 0;
  let shouldDouble = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits.charAt(index));
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }

  return sum % 10 === 0;
}

function maskCardCandidate(match: string): string {
  const digits = match.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19 || !isLuhnValid(digits)) {
    return match;
  }
  return maskCardNumber(match);
}

export function sanitizeText(input: string): string {
  return input
    .replace(BEARER_PATTERN, `Bearer ${REDACTED}`)
    .replace(JWT_PATTERN, REDACTED)
    .replace(IBAN_PATTERN, maskIban)
    .replace(CARD_PATTERN, maskCardCandidate);
}

const DEFAULT_UNTRUSTED_TEXT_LENGTH = 512;
const MAX_UNTRUSTED_TEXT_LENGTH = 2_048;
// ASCII (C0 + DEL) and C1 control characters are replaced with a space.
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
// Zero-width / invisible formatting characters are removed.
const INVISIBLE_CHARS = /[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g;
// Bidirectional embedding, override and isolate characters are removed.
const BIDI_CHARS = /[\u202A-\u202E\u2066-\u2069]/g;

/**
 * Neutralizes untrusted provider text: strips control, zero-width and bidi
 * formatting characters, collapses whitespace and bounds the length. This
 * reduces the attack surface of provider-supplied text; it is not, on its
 * own, a guarantee against prompt injection.
 */
export function sanitizeUntrustedText(
  value: string,
  maxLength: number = DEFAULT_UNTRUSTED_TEXT_LENGTH,
): string {
  const limit =
    Number.isInteger(maxLength) && maxLength > 0
      ? Math.min(maxLength, MAX_UNTRUSTED_TEXT_LENGTH)
      : DEFAULT_UNTRUSTED_TEXT_LENGTH;

  const normalized = value
    .replace(CONTROL_CHARS, ' ')
    .replace(INVISIBLE_CHARS, '')
    .replace(BIDI_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();

  const codePoints = Array.from(normalized);
  return codePoints.length > limit
    ? codePoints.slice(0, limit).join('').trimEnd()
    : normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSensitiveKey(key: string): boolean {
  return /(?:access_token|refresh_token|client_secret|password|authorization|token|secret|apikey)/i.test(
    key,
  );
}

type PiiKeyRule = 'iban' | 'card' | 'id' | 'redact' | 'none';

// Normalized form: lower case, `_` and `-` removed.
const PII_REDACT_KEYS: ReadonlySet<string> = new Set([
  'customername',
  'namesurnametext',
  'corrnamesurnametext',
  'sendername',
  'receivername',
  'corrgoaddress',
  'consentid',
]);
const PII_IBAN_KEYS: ReadonlySet<string> = new Set([
  'iban',
  'corriban',
  'senderibaneft',
  'receiveribaneft',
]);
const PII_ID_KEYS: ReadonlySet<string> = new Set([
  'customernum',
  'corrcustomernum',
  'vkn',
  'corrvkn',
  'sendervkn',
  'tckn',
  'corrtckn',
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function keyTokens(key: string): readonly string[] {
  return key
    .split(/[_\-\s.]+|(?<=[a-z0-9])(?=[A-Z])/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
}

function classifyExplicitPiiKey(key: string): PiiKeyRule {
  const normalized = normalizeKey(key);
  if (PII_REDACT_KEYS.has(normalized)) {
    return 'redact';
  }
  if (PII_ID_KEYS.has(normalized)) {
    return 'id';
  }
  if (PII_IBAN_KEYS.has(normalized)) {
    return 'iban';
  }
  return 'none';
}

function classifyPiiKey(key: string): PiiKeyRule {
  if (key.length === 0) {
    return 'none';
  }

  const explicitRule = classifyExplicitPiiKey(key);
  if (explicitRule !== 'none') {
    return explicitRule;
  }

  const tokens = keyTokens(key);
  if (tokens.includes('iban')) {
    return 'iban';
  }
  if (tokens.includes('card') || tokens.includes('pan')) {
    return 'card';
  }
  if (tokens.includes('tckn') || tokens.includes('identity')) {
    return 'id';
  }
  return 'none';
}

function maskByRule(rule: Exclude<PiiKeyRule, 'none'>, value: string): string {
  switch (rule) {
    case 'redact':
      return REDACTED;
    case 'iban':
      return maskIban(value);
    case 'card':
      return maskCardNumber(value);
    case 'id':
      return maskTckn(value);
  }
}

function sanitizeValue(
  value: unknown,
  key: string,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): unknown {
  if (isSensitiveKey(key)) {
    return REDACTED;
  }

  const piiRule = classifyPiiKey(key);

  if (typeof value === 'string') {
    return piiRule === 'none' ? sanitizeText(value) : maskByRule(piiRule, value);
  }

  if (typeof value === 'number') {
    // Numeric values are masked only for explicitly listed PII keys, so that
    // counters such as `cardCount` keep their numeric value.
    const numericRule = classifyExplicitPiiKey(key);
    if (numericRule !== 'none') {
      return Number.isFinite(value)
        ? maskByRule(numericRule, String(value))
        : REDACTED;
    }
  }

  if (typeof value !== 'object' || value === null) {
    return value;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (depth >= maxDepth || seen.has(value)) {
    return REDACTED;
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeValue(item, '', depth + 1, maxDepth, seen),
    );
  }

  if (isRecord(value)) {
    const sanitized: Record<string, unknown> = {};
    for (const [nestedKey, nestedValue] of Object.entries(value)) {
      sanitized[nestedKey] = sanitizeValue(
        nestedValue,
        nestedKey,
        depth + 1,
        maxDepth,
        seen,
      );
    }
    return sanitized;
  }

  return REDACTED;
}

export function sanitizeData<T>(data: T, maxDepth = 6): unknown {
  const safeMaxDepth =
    Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 6;

  return sanitizeValue(data, '', 0, safeMaxDepth, new WeakSet<object>());
}
