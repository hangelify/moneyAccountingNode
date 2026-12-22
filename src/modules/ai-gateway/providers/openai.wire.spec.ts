import { OpenAiProvider } from './openai.provider';
import { testAiCallConfig } from './__fixtures__/call-bounds.shared';
import { fakeFetch } from './__fixtures__/fake-fetch';
import { isTransient, retryAfterMs } from '../internal/transient';
import { RetryExhaustedError } from '../internal/retry';
import { defined } from '../../../common/testing/defined';

// The real SDK client over a fake fetch: checks that the SDK still sends what
// the API expects and that we read its current response shape. Live calls
// are HAN-225, full contract tests HAN-12.
describe('OpenAiProvider over the real SDK', () => {
  const req = {
    messages: [{ role: 'user' as const, text: 'x' }],
    jsonSchema: { type: 'object' },
    maxOutputTokens: 500,
  };

  beforeEach(() => {
    process.env['OPENAI_API_KEY'] = 'sk-test';
    process.env['OPENAI_MODEL'] = 'gpt-5';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_MODEL'];
  });

  it('sends a chat completion and reads the answer', async () => {
    const sent = fakeFetch(200, {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-5-2026-01-01',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{"a":1}', refusal: null },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
    });
    const p = new OpenAiProvider(testAiCallConfig());

    const res = await p.complete(req);

    expect(res).toMatchObject({
      text: '{"a":1}',
      json: { a: 1 },
      model: 'gpt-5-2026-01-01',
      usage: { inputTokens: 12, outputTokens: 34 },
      stopReason: 'stop',
    });
    expect(sent).toHaveLength(1);
    const call = defined(sent[0]);
    expect(call.url).toMatch(/\/chat\/completions$/);
    expect(call.headers.get('authorization')).toBe('Bearer sk-test');
    expect(call.body).toMatchObject({
      model: 'gpt-5',
      max_completion_tokens: 500,
      response_format: { type: 'json_schema' },
    });
  });

  it('surfaces a 429 with its retry-after delay', async () => {
    fakeFetch(
      429,
      { error: { message: 'slow', type: 'rate_limit_error' } },
      { 'retry-after': '2' },
    );
    const p = new OpenAiProvider(testAiCallConfig({ retryAttempts: 0 }));

    const err: unknown = await p.complete(req).catch((e: unknown) => e);

    const cause = err instanceof RetryExhaustedError ? err.cause : err;
    expect(isTransient(cause)).toBe(true);
    expect(retryAfterMs(cause)).toBe(2000);
  });
});
