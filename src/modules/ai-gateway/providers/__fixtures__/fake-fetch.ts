/** One HTTP request the SDK sent, as the fake fetch saw it. */
export interface SentRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/**
 * Replaces global fetch so a real SDK client talks to a canned response.
 * The SDK reads the global fetch when the client is built, so call this
 * before constructing the provider. Restore with `jest.restoreAllMocks()`.
 */
export function fakeFetch(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): SentRequest[] {
  const sent: SentRequest[] = [];
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      sent.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json', ...headers },
        }),
      );
    });
  return sent;
}
