/**
 * End-to-end mock MCP stdio smoke test.
 *
 * Spawns the compiled server (`dist/index.js`) with mock banks enabled, from an
 * empty temporary working directory and with an explicit environment (so that
 * no `.env` file or inherited secret is ever loaded), then drives a real
 * newline-delimited JSON-RPC 2.0 session over stdio.
 *
 * Run with: `npm run test:smoke` (builds first).
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JSONRPCMessageSchema,
  LATEST_PROTOCOL_VERSION,
} from '@modelcontextprotocol/sdk/types.js';
import { TOOL_DEFINITIONS } from '../src/presentation/mcp/tool-registry.js';

const REQUEST_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 10_000;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = join(PROJECT_ROOT, 'dist', 'index.js');

const EXPECTED_TOOL_NAMES = [
  'banking_check_health',
  'banking_list_accounts',
  'banking_get_account_details',
  'banking_get_account_balance',
  'banking_get_transactions',
] as const;

const RAW_IBAN_PATTERN = /TR\d{22,}/;
const FORBIDDEN_STDERR_PATTERNS: readonly RegExp[] = [
  RAW_IBAN_PATTERN,
  /access_token/i,
  /client_secret/i,
  /Bearer\s+[A-Za-z0-9._~+/-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const LOG_LEVELS: ReadonlySet<string> = new Set([
  'debug',
  'info',
  'warn',
  'error',
]);

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildChildEnv(): NodeJS.ProcessEnv {
  // Explicit allowlist: no inherited secrets, mock mode only.
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    ACTIVE_BANK_PROVIDER: 'garanti',
    CIRCUIT_BREAKER_FAILURE_THRESHOLD: '5',
    CIRCUIT_BREAKER_RESET_TIMEOUT_MS: '30000',
    API_REQUEST_TIMEOUT_MS: '10000',
    ENABLE_MOCK_BANKS: 'true',
    BANK_GARANTI_BASE_URL: 'https://apis.garantibbva.com.tr',
  };
  // Minimal OS variables some platforms need to start Node.js.
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP']) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

class StdioJsonRpcClient {
  readonly stdoutLines: string[] = [];
  readonly stderrLines: string[] = [];
  #stdoutBuffer = '';
  #stderrBuffer = '';
  #nextId = 1;
  readonly #pending = new Map<
    number,
    {
      resolve: (response: JsonRpcResponse) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  public constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: string) => this.onStderr(chunk));
    child.on('exit', () => {
      for (const [id, entry] of this.#pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Server exited before responding to ${id}.`));
      }
      this.#pending.clear();
    });
  }

  public get trailingStdout(): string {
    return this.#stdoutBuffer;
  }

  public get trailingStderr(): string {
    return this.#stderrBuffer;
  }

  public request(method: string, params?: unknown): Promise<JsonRpcResponse> {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise<JsonRpcResponse>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectPromise(new Error(`Timed out waiting for "${method}".`));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      this.write({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      });
    });
  }

  public notify(method: string, params?: unknown): void {
    this.write({
      jsonrpc: '2.0',
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onStdout(chunk: string): void {
    this.#stdoutBuffer += chunk;
    let index = this.#stdoutBuffer.indexOf('\n');
    while (index !== -1) {
      const line = this.#stdoutBuffer.slice(0, index).replace(/\r$/, '');
      this.#stdoutBuffer = this.#stdoutBuffer.slice(index + 1);
      this.stdoutLines.push(line);
      this.dispatch(line);
      index = this.#stdoutBuffer.indexOf('\n');
    }
  }

  private onStderr(chunk: string): void {
    this.#stderrBuffer += chunk;
    let index = this.#stderrBuffer.indexOf('\n');
    while (index !== -1) {
      this.stderrLines.push(
        this.#stderrBuffer.slice(0, index).replace(/\r$/, ''),
      );
      this.#stderrBuffer = this.#stderrBuffer.slice(index + 1);
      index = this.#stderrBuffer.indexOf('\n');
    }
  }

  private dispatch(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return; // Reported by the stdout purity assertion.
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'number') {
      return;
    }
    const entry = this.#pending.get(parsed.id);
    if (entry === undefined) {
      return;
    }
    clearTimeout(entry.timer);
    this.#pending.delete(parsed.id);
    entry.resolve(parsed as unknown as JsonRpcResponse);
  }
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error('Server did not exit after stdin closed.'));
    }, EXIT_TIMEOUT_MS);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
  });
}

function expectResult(response: JsonRpcResponse, label: string): unknown {
  assert.equal(response.jsonrpc, '2.0', `${label}: jsonrpc version`);
  assert.equal(response.error, undefined, `${label}: unexpected JSON-RPC error`);
  return response.result;
}

function decodeToolEnvelope(
  response: JsonRpcResponse,
  toolName: string,
): { envelope: Record<string, unknown>; isError: boolean } {
  const result = expectResult(response, toolName) as ToolCallResult;
  assert.ok(Array.isArray(result.content), `${toolName}: content array`);
  const text = result.content.find((item) => item.type === 'text')?.text;
  assert.equal(typeof text, 'string', `${toolName}: text content`);
  const envelope = JSON.parse(text ?? '') as unknown;
  assert.ok(isRecord(envelope), `${toolName}: envelope object`);
  assert.equal(
    typeof envelope.correlationId,
    'string',
    `${toolName}: correlationId`,
  );
  assert.ok(
    String(envelope.correlationId).length > 0,
    `${toolName}: non-empty correlationId`,
  );
  return { envelope, isError: result.isError === true };
}

function expectDataEnvelope(
  response: JsonRpcResponse,
  toolName: string,
): unknown {
  const { envelope, isError } = decodeToolEnvelope(response, toolName);
  assert.equal(isError, false, `${toolName}: isError must be absent`);
  assert.deepEqual(
    Object.keys(envelope).sort(),
    ['correlationId', 'data'],
    `${toolName}: { correlationId, data } envelope`,
  );
  return envelope.data;
}

async function runSmoke(child: ChildProcessWithoutNullStreams): Promise<
  StdioJsonRpcClient
> {
  const client = new StdioJsonRpcClient(child);

  // 1. initialize + notifications/initialized
  const init = expectResult(
    await client.request('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'turkish-bank-mcp-smoke', version: '1.0.0' },
    }),
    'initialize',
  );
  assert.ok(isRecord(init), 'initialize: result object');
  assert.ok(isRecord(init.serverInfo), 'initialize: serverInfo');
  assert.equal(init.serverInfo.name, 'turkish-bank-mcp');
  assert.ok(isRecord(init.capabilities), 'initialize: capabilities');
  assert.ok(isRecord(init.capabilities.tools), 'initialize: tools capability');
  client.notify('notifications/initialized');

  // 2. tools/list
  const list = expectResult(await client.request('tools/list'), 'tools/list');
  assert.ok(isRecord(list) && Array.isArray(list.tools), 'tools/list: tools');
  const tools = list.tools as Array<Record<string, unknown>>;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...EXPECTED_TOOL_NAMES],
    'tools/list: tool names',
  );
  for (const definition of TOOL_DEFINITIONS) {
    const listed = tools.find((tool) => tool.name === definition.name);
    assert.ok(listed !== undefined, `tools/list: ${definition.name} present`);
    assert.deepEqual(
      listed.inputSchema,
      definition.inputSchema,
      `tools/list: ${definition.name} inputSchema`,
    );
  }
  const transactionsTool = tools.find(
    (tool) => tool.name === 'banking_get_transactions',
  );
  assert.ok(isRecord(transactionsTool?.inputSchema));
  assert.ok(isRecord(transactionsTool.inputSchema.properties));
  assert.deepEqual(Object.keys(transactionsTool.inputSchema.properties), [
    'accountId',
    'startDate',
    'endDate',
    'limit',
    'offset',
  ]);

  // 3. Call all 5 tools.
  const health = expectDataEnvelope(
    await client.request('tools/call', {
      name: 'banking_check_health',
      arguments: {},
    }),
    'banking_check_health',
  );
  assert.ok(isRecord(health));
  assert.equal(health.status, 'HEALTHY');
  assert.equal(health.mode, 'mock');
  assert.equal(health.providerId, 'garanti');

  const accounts = expectDataEnvelope(
    await client.request('tools/call', {
      name: 'banking_list_accounts',
      arguments: {},
    }),
    'banking_list_accounts',
  );
  assert.ok(Array.isArray(accounts), 'banking_list_accounts: array');
  assert.equal(accounts.length, 3);
  for (const account of accounts as Array<Record<string, unknown>>) {
    assert.match(String(account.iban), /^TR\d{2}\*+\d{4}$/);
    assert.match(String(account.maskedIban), /^TR\d{2}\*+\d{4}$/);
  }
  const firstAccount = (accounts as Array<Record<string, unknown>>)[0];
  assert.ok(firstAccount !== undefined);
  const accountId = String(firstAccount.id);
  assert.equal(accountId, 'garanti-try-demand-001');

  const details = expectDataEnvelope(
    await client.request('tools/call', {
      name: 'banking_get_account_details',
      arguments: { accountId },
    }),
    'banking_get_account_details',
  );
  assert.ok(isRecord(details));
  assert.equal(details.id, accountId);
  assert.match(String(details.iban), /^TR\d{2}\*+\d{4}$/);

  const balance = expectDataEnvelope(
    await client.request('tools/call', {
      name: 'banking_get_account_balance',
      arguments: { accountId },
    }),
    'banking_get_account_balance',
  );
  assert.deepEqual(balance, { amount: 42500.75, currency: 'TRY' });

  const transactions = expectDataEnvelope(
    await client.request('tools/call', {
      name: 'banking_get_transactions',
      arguments: { accountId },
    }),
    'banking_get_transactions',
  );
  assert.ok(Array.isArray(transactions), 'banking_get_transactions: array');
  assert.equal(transactions.length, 2);
  for (const transaction of transactions as Array<Record<string, unknown>>) {
    assert.equal(transaction.accountId, accountId);
    assert.match(
      String(transaction.transactionDate),
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
  }

  // 4. Invalid input keeps the { error, correlationId } envelope.
  const invalid = decodeToolEnvelope(
    await client.request('tools/call', {
      name: 'banking_get_account_balance',
      arguments: { accountId: '../admin' },
    }),
    'banking_get_account_balance (invalid)',
  );
  assert.equal(invalid.isError, true);
  assert.deepEqual(Object.keys(invalid.envelope).sort(), [
    'correlationId',
    'error',
  ]);
  assert.deepEqual(invalid.envelope.error, {
    code: 'INVALID_INPUT',
    message: 'Tool input is invalid.',
  });

  return client;
}

function assertChannels(client: StdioJsonRpcClient): void {
  // stdout: JSON-RPC frames only.
  assert.equal(client.trailingStdout, '', 'stdout: no partial frame');
  assert.ok(client.stdoutLines.length > 0, 'stdout: frames received');
  for (const line of client.stdoutLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      assert.fail('stdout contained a non-JSON line.');
    }
    assert.ok(
      JSONRPCMessageSchema.safeParse(parsed).success,
      'stdout: every line must be a JSON-RPC message',
    );
  }
  assert.doesNotMatch(
    client.stdoutLines.join('\n'),
    RAW_IBAN_PATTERN,
    'stdout: no raw IBAN',
  );

  // stderr: structured JSON logs only, without raw PII or secrets.
  assert.equal(client.trailingStderr, '', 'stderr: no partial line');
  assert.ok(client.stderrLines.length > 0, 'stderr: logs received');
  for (const line of client.stderrLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      assert.fail('stderr contained a non-JSON line.');
    }
    assert.ok(isRecord(parsed), 'stderr: log entry object');
    assert.equal(typeof parsed.timestamp, 'string', 'stderr: timestamp');
    assert.ok(LOG_LEVELS.has(String(parsed.level)), 'stderr: level');
    assert.equal(typeof parsed.message, 'string', 'stderr: message');
  }
  const stderrText = client.stderrLines.join('\n');
  for (const pattern of FORBIDDEN_STDERR_PATTERNS) {
    assert.doesNotMatch(stderrText, pattern, `stderr: must not match ${pattern}`);
  }
}

async function main(): Promise<void> {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error('dist/index.js is missing; run `npm run build` first.');
  }

  const workDir = mkdtempSync(join(tmpdir(), 'turkish-bank-mcp-smoke-'));
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: workDir,
      env: buildChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const client = await runSmoke(child);

    child.stdin.end();
    const exit = await waitForExit(child);
    assert.equal(exit.signal, null, 'server must exit without a signal');
    assert.equal(exit.code, 0, 'server must exit with code 0');

    assertChannels(client);

    process.stdout.write(
      `MCP stdio smoke passed: ${EXPECTED_TOOL_NAMES.length} tools, ` +
        `${client.stdoutLines.length} JSON-RPC frames on stdout, ` +
        `${client.stderrLines.length} structured log lines on stderr, exit code ${exit.code}.\n`,
    );
  } finally {
    if (
      child !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      child.kill();
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown error.';
  process.stderr.write(`MCP stdio smoke FAILED: ${message}\n`);
  process.exitCode = 1;
});
