import { AnthropicProvider } from './anthropic.provider';
import { testAiCallConfig } from './__fixtures__/call-bounds.shared';
import { fakeFetch } from './__fixtures__/fake-fetch';
import { isTransient, retryAfterMs } from '../internal/transient';
import { RetryExhaustedError } from '../internal/retry';
import { defined } from '../../../common/testing/defined';

// The real SDK client over a fake fetch: checks that the SDK still sends what
// the API expects and that we read its current response shape. Live calls
// are HAN-225, full contract tests HAN-12.
describe('AnthropicProvider over the real SDK', () => {
  const req = {
    messages: [
      { role: 'system' as const, text: 'sys' },
      { role: 'user' as const, text: 'x' },
    ],
    jsonSchema: { type: 'object' },
  };

  beforeEach(() => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-test';
    process.env['ANTHROPIC_MODEL'] = 'claude-sonnet-5-5';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_MODEL'];
  });

  it('sends the 2026-10-21 request and reads the answer', async () => {
    const sent = fakeFetch(200, {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [
        { type: 'thinking', thinking: 'hmm', signature: 's' },
        { type: 'text', text: '{"a":1}' },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 34 },
    });
    const p = new AnthropicProvider(testAiCallConfig());

    const res = await p.complete(req);

    expect(res).toMatchObject({
      text: '{"a":1}',
      json: { a: 1 },
      model: 'claude-sonnet-5-5',
      usage: { inputTokens: 12, outputTokens: 34 },
      stopReason: 'end_turn',
    });
    expect(sent).toHaveLength(1);
    const call = defined(sent[0]);
    expect(call.url).toMatch(/\/v1\/messages$/);
    expect(call.headers.get('anthropic-version')).toBe('2026-10-21');
    expect(call.headers.get('authorization')).toBe('Bearer sk-test');
    expect(call.body).not.toHaveProperty('temperature');
    expect(call.body).toMatchObject({
      system: 'sys',
      output_config: { format: { type: 'json_schema' } },
    });
  });

  it('surfaces a 429 with its retry-after delay', async () => {
    fakeFetch(
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'slow' } },
      { 'retry-after': '2' },
    );
    const p = new AnthropicProvider(testAiCallConfig({ retryAttempts: 0 }));

    const err: unknown = await p.complete(req).catch((e: unknown) => e);

    const cause = err instanceof RetryExhaustedError ? err.cause : err;
    expect(isTransient(cause)).toBe(true);
    expect(retryAfterMs(cause)).toBe(2000);
  });
});
