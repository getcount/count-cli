import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PartnerApiClient } from '../partner-mcp/partnerApiClient.js';
import { getToolDefinition, toolDefinitions } from '../partner-mcp/tools/definitions.js';
import { executeCountPartnerTool } from '../partner-mcp/tools/registerTools.js';

const NO_REPLY = 'no reply';
const INVOICE_INPUT = { body: { customerUuid: 'customer', date: '2027-01-04', products: [] } };

interface BuildHarnessParams {
  /** Answers in order. The last one repeats. */
  answers: Array<typeof NO_REPLY | { status: number; body: unknown }>;
}

function buildHarness(params: BuildHarnessParams) {
  const { answers } = params;
  const requests: Array<{ method: string; path: string; idempotencyKey: string | null }> = [];
  let currentTimeMs = 0;

  const client = new PartnerApiClient({
    config: {
      apiBaseUrl: 'https://count.test',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      requestTimeoutMs: 30000,
    },
    fetchImplementation: async (url, init) => {
      const answer = answers[Math.min(requests.length, answers.length - 1)];
      requests.push({
        method: init?.method ?? 'GET',
        path: new URL(String(url)).pathname,
        idempotencyKey: new Headers(init?.headers).get('idempotency-key'),
      });
      if (answer === NO_REPLY) {
        throw new TypeError('fetch failed');
      }
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      });
    },
    currentTimeMs: () => currentTimeMs,
    wait: async (durationMs) => {
      currentTimeMs += durationMs;
    },
  });

  return {
    requests,
    getWaitedMs: () => currentTimeMs,
    callTool: async (toolName: string, input: Record<string, unknown> = INVOICE_INPUT) => {
      const tool = getToolDefinition({ toolName });
      assert.ok(tool);
      const toolResult = await executeCountPartnerTool({ tool, input, client });
      const [content] = toolResult.content;
      assert.equal(content.type, 'text');
      return {
        isError: toolResult.isError ?? false,
        payload: JSON.parse(content.type === 'text' ? content.text : '') as Record<string, any>,
      };
    },
  };
}

const CREATED = { status: 201, body: { data: { invoice: { id: 'invoice-1' } } } };
const STILL_RUNNING = { status: 409, body: { message: 'The first request under this key is still in progress.' } };
const OUTCOME_UNKNOWN = { status: 409, body: { message: 'The first request failed without a definitive outcome.' } };

describe('safe retry for writes', () => {
  it('sends an Idempotency-Key on POST tools that save something, and on nothing else', async () => {
    const workspaceTools = toolDefinitions.filter((_tool) => _tool.requiresUserAuth);
    assert.ok(workspaceTools.length > 100);

    for (const tool of workspaceTools) {
      const harness = buildHarness({ answers: [{ status: 200, body: {} }] });
      await harness.callTool(tool.name, { id: 'id', versionNumber: 1, body: {} });
      assert.equal(harness.requests.length, 1, tool.name);

      const expectsKey = tool.method === 'POST' && !tool.readOnly;
      assert.equal(harness.requests[0].idempotencyKey !== null, expectsKey, tool.name);
    }
  });

  it('uses a new key for every tool call', async () => {
    const harness = buildHarness({ answers: [CREATED] });
    await harness.callTool('COUNT_create_invoice');
    await harness.callTool('COUNT_create_invoice');

    assert.equal(harness.requests.length, 2);
    assert.notEqual(harness.requests[0].idempotencyKey, harness.requests[1].idempotencyKey);
  });

  it('asks again with the same key when no reply arrives', async () => {
    const harness = buildHarness({ answers: [NO_REPLY, CREATED] });
    const result = await harness.callTool('COUNT_create_invoice');

    assert.equal(result.isError, false);
    assert.equal(result.payload.data.invoice.id, 'invoice-1');
    assert.equal(harness.requests.length, 2);
    assert.equal(harness.requests[0].idempotencyKey, harness.requests[1].idempotencyKey);
  });

  it('waits while the first attempt is still running', async () => {
    const harness = buildHarness({ answers: [NO_REPLY, STILL_RUNNING, STILL_RUNNING, CREATED] });
    const result = await harness.callTool('COUNT_create_invoice');

    assert.equal(result.isError, false);
    assert.equal(harness.requests.length, 4);
    assert.equal(new Set(harness.requests.map((_request) => _request.idempotencyKey)).size, 1);
  });

  it('does not send the key again after a 409 without a definitive outcome', async () => {
    const harness = buildHarness({ answers: [NO_REPLY, OUTCOME_UNKNOWN] });
    const result = await harness.callTool('COUNT_create_invoice');

    assert.equal(result.isError, true);
    assert.equal(harness.requests.length, 2);
    assert.match(result.payload._mcpRecoveryHint.summary, /look for the record/);
    assert.deepEqual(result.payload._mcpRecoveryHint.suggestedNextTools, ['COUNT_list_invoices']);
  });

  it('stops after 25 seconds and says that the record may be saved', async () => {
    const harness = buildHarness({ answers: [NO_REPLY] });
    const result = await harness.callTool('COUNT_bulk_create_transactions', { body: { transactions: [] } });

    assert.equal(result.isError, true);
    assert.equal(result.payload.statusCode, 502);
    assert.ok(harness.getWaitedMs() <= 25000);
    assert.match(result.payload._mcpRecoveryHint.summary, /may have saved this/);
    assert.deepEqual(result.payload._mcpRecoveryHint.suggestedNextTools, ['COUNT_list_transactions']);
  });

  it('keeps the same key after a token refresh', async () => {
    const harness = buildHarness({
      answers: [
        { status: 401, body: { error: 'invalid_token' } },
        { status: 200, body: { data: { result: { accessToken: 'new-access', refreshToken: 'new-refresh' } } } },
        CREATED,
      ],
    });
    const result = await harness.callTool('COUNT_create_invoice');

    assert.equal(result.isError, false);
    const [firstAttempt, tokenRefresh, secondAttempt] = harness.requests;
    assert.equal(tokenRefresh.idempotencyKey, null);
    assert.ok(firstAttempt.idempotencyKey);
    assert.equal(firstAttempt.idempotencyKey, secondAttempt.idempotencyKey);
  });

  it('returns a refused write at once', async () => {
    const harness = buildHarness({ answers: [{ status: 400, body: { message: 'date is required' } }] });
    const result = await harness.callTool('COUNT_create_invoice');

    assert.equal(result.isError, true);
    assert.equal(harness.requests.length, 1);
  });
});
