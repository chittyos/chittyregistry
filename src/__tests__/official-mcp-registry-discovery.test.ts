/**
 * GET /api/v1/discovery/official-mcp-registry — untrusted, read-only passthrough to the
 * official MCP Registry.
 *
 * These tests drive the real worker's fetch() handler (src/universal-registry-worker.js).
 * Only the outbound network call is replaced: global fetch is mocked so the upstream
 * registry's answer is fixed per test. The KV store below is a real in-memory
 * implementation that records every write, so the "never persists" guarantee is checked
 * against what the handler actually did.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const worker = require('../universal-registry-worker.js').default;

const ROUTE = '/api/v1/discovery/official-mcp-registry';
const UPSTREAM = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const OFFICIAL = 'io.modelcontextprotocol.registry/official';

/** In-memory KVNamespace that counts writes. */
class RecordingKV {
  private store = new Map<string, string>();
  puts = 0;
  deletes = 0;

  async put(key: string, value: string): Promise<void> {
    this.puts++;
    this.store.set(key, value);
  }

  async get(key: string): Promise<string | null> {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }

  async delete(key: string): Promise<void> {
    this.deletes++;
    this.store.delete(key);
  }

  async list({ prefix = '' }: { prefix?: string } = {}) {
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

const makeEnv = () => {
  const store = new RecordingKV();
  const cache = new RecordingKV();
  return { store, cache, env: { REGISTRY_STORE: store, REGISTRY_CACHE: cache } as any };
};

const get = (env: any, pathAndQuery: string) =>
  worker.fetch(new Request(`https://registry.chitty.cc${pathAndQuery}`), env, {} as any);

const upstreamEntry = (
  name: string,
  status: string,
  extra: Record<string, unknown> = {},
) => ({
  server: {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name,
    description: `Fixture server ${name}`,
    version: '1.0.0',
    remotes: [{ type: 'streamable-http', url: 'https://example.invalid/mcp' }],
  },
  _meta: {
    [OFFICIAL]: {
      status,
      statusChangedAt: '2026-11-26T09:35:04Z',
      publishedAt: '2026-11-26T09:35:04Z',
      updatedAt: '2026-11-27T10:00:00Z',
      isLatest: true,
    },
    'com.example/other-registry': { injected: 'should not be echoed' },
  },
  ...extra,
});

const upstreamPage = (servers: unknown[], nextCursor: string | null = null) => ({
  servers,
  metadata: { nextCursor, count: servers.length },
});

const jsonResponseOf = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let fetchMock: jest.SpyInstance;

beforeEach(() => {
  fetchMock = jest.spyOn(global, 'fetch');
});

afterEach(() => {
  fetchMock.mockRestore();
  jest.useRealTimers();
});

const upstreamCall = () => {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  return { url: new URL(String(url)), init: init as any };
};

describe('response wraps upstream data as untrusted', () => {
  test('carries source, trust, certified, fetched_at, servers and next_cursor', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(
      jsonResponseOf(upstreamPage([upstreamEntry('io.example/alpha', 'active')], 'io.example/alpha:1.0.0')),
    );

    const res = await get(env, ROUTE);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const body = await res.json();

    expect(body.source).toBe('registry.modelcontextprotocol.io');
    expect(body.trust).toBe('untrusted');
    expect(body.certified).toBe(false);
    expect(Number.isNaN(Date.parse(body.fetched_at))).toBe(false);
    expect(body.next_cursor).toBe('io.example/alpha:1.0.0');
    expect(body.servers).toHaveLength(1);
    expect(body.servers[0]).toEqual({
      server: upstreamEntry('io.example/alpha', 'active').server,
      status: 'active',
      is_latest: true,
      published_at: '2026-11-26T09:35:04Z',
      updated_at: '2026-11-27T10:00:00Z',
    });
  });

  test('drops upstream fields beyond the server.json object and registry facts', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(
      jsonResponseOf({
        ...upstreamPage([upstreamEntry('io.example/alpha', 'active', { trusted: true, install: 'run-me' })]),
        unexpectedTopLevel: 'x',
      }),
    );

    const body = await (await get(env, ROUTE)).json();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('should not be echoed');
    expect(serialized).not.toContain('run-me');
    expect(serialized).not.toContain('unexpectedTopLevel');
    expect(body.servers[0].trusted).toBeUndefined();
  });

  test('malformed upstream entries are skipped and counted', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(
      jsonResponseOf(upstreamPage([upstreamEntry('io.example/ok', 'active'), { server: { name: 7 } }, 'junk', null])),
    );

    const body = await (await get(env, ROUTE)).json();
    expect(body.servers.map((s: any) => s.server.name)).toEqual(['io.example/ok']);
    expect(body.excluded.malformed).toBe(3);
  });

  test('a missing metadata.nextCursor becomes next_cursor null', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf({ servers: [] }));
    const body = await (await get(env, ROUTE)).json();
    expect(body.next_cursor).toBeNull();
    expect(body.servers).toEqual([]);
  });
});

describe('upstream request', () => {
  test('defaults to limit 30 with accept json, a generic user agent, a timeout signal and edge caching', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf(upstreamPage([])));

    await get(env, ROUTE);
    const { url, init } = upstreamCall();

    expect(`${url.origin}${url.pathname}`).toBe(UPSTREAM);
    expect(url.searchParams.get('limit')).toBe('30');
    expect(url.searchParams.has('cursor')).toBe(false);
    expect(url.searchParams.has('updated_since')).toBe(false);
    expect(init.method).toBe('GET');
    expect(init.headers.accept).toBe('application/json');
    expect(init.headers['user-agent']).toBe('chittyregistry-discovery/1.0');
    expect(init.signal).toBeDefined();
    expect(init.cf).toEqual({
      cacheTtlByStatus: { '200-299': 300, '400-599': 0 },
      cacheEverything: true,
    });
  });

  test('cursor is passed through unchanged and next_cursor comes from metadata.nextCursor', async () => {
    const { env } = makeEnv();
    const cursor = 'ac.compare/air-conditioners:1.1.0';
    fetchMock.mockResolvedValue(jsonResponseOf(upstreamPage([], 'io.example/next:2.0.0')));

    const res = await get(env, `${ROUTE}?cursor=${encodeURIComponent(cursor)}&limit=5`);
    const { url } = upstreamCall();

    expect(url.searchParams.get('cursor')).toBe(cursor);
    expect(url.searchParams.get('limit')).toBe('5');
    expect((await res.json()).next_cursor).toBe('io.example/next:2.0.0');
  });

  test('a valid updated_since is forwarded verbatim', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf(upstreamPage([])));

    const since = '2026-12-01T08:30:00.123+02:00';
    const res = await get(env, `${ROUTE}?updated_since=${encodeURIComponent(since)}`);
    expect(res.status).toBe(200);
    expect(upstreamCall().url.searchParams.get('updated_since')).toBe(since);
  });

  test('a valid updated_since with a numeric offset and no fraction is forwarded', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf(upstreamPage([])));

    const since = '2026-01-01T00:00:00+02:00';
    const res = await get(env, `${ROUTE}?updated_since=${encodeURIComponent(since)}`);
    expect(res.status).toBe(200);
    expect(upstreamCall().url.searchParams.get('updated_since')).toBe(since);
  });

  test.each([
    ['0', '1'],
    ['-4', '1'],
    ['500', '100'],
    ['100', '100'],
  ])('limit=%s is clamped to %s', async (given, sent) => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf(upstreamPage([])));
    const res = await get(env, `${ROUTE}?limit=${given}`);
    expect(res.status).toBe(200);
    expect(upstreamCall().url.searchParams.get('limit')).toBe(sent);
  });
});

describe('parameter validation (400, no upstream call)', () => {
  test.each([
    ['limit=abc', 'limit'],
    ['limit=2.5', 'limit'],
    ['limit=', 'limit'],
    ['updated_since=2026-12-01', 'updated_since'],
    ['updated_since=not-a-date', 'updated_since'],
    ['updated_since=2026-13-01T00:00:00Z', 'updated_since'],
    ['updated_since=2026-12-01T00:00:00', 'updated_since'],
    ['updated_since=2026-02-30T00:00:00Z', 'updated_since'],
    ['updated_since=2025-02-29T00:00:00Z', 'updated_since'],
    ['updated_since=2026-04-31T00:00:00Z', 'updated_since'],
    ['updated_since=2026-01-01t00:00:00z', 'updated_since'],
    ['updated_since=2026-01-01T00:00:00z', 'updated_since'],
    ['cursor=', 'cursor'],
    [`cursor=${'a'.repeat(513)}`, 'cursor'],
    ['cursor=%00abc', 'cursor'],
    ['include_deleted=yes', 'include_deleted'],
    ['limit=5&limit=6', 'limit'],
    ['update_since=2026-12-01T00:00:00Z', 'update_since'],
    ['q=anything', 'q'],
  ])('%s is rejected', async (query, param) => {
    const { env } = makeEnv();
    const res = await get(env, `${ROUTE}?${query}`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('INVALID_PARAMETER');
    expect(body.param).toBe(param);
    expect(body.trust).toBe('untrusted');
    expect(body.certified).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('deleted entries', () => {
  const page = () =>
    jsonResponseOf(
      upstreamPage([
        upstreamEntry('io.example/live', 'active'),
        upstreamEntry('io.example/old', 'deprecated'),
        upstreamEntry('io.example/gone', 'deleted'),
      ]),
    );

  test('are excluded by default, and deprecated entries stay with their status', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(page());
    const body = await (await get(env, ROUTE)).json();

    expect(body.servers.map((s: any) => [s.server.name, s.status])).toEqual([
      ['io.example/live', 'active'],
      ['io.example/old', 'deprecated'],
    ]);
    expect(body.excluded.deleted).toBe(1);
    expect(upstreamCall().url.searchParams.has('include_deleted')).toBe(false);
  });

  test('are included, flagged by status, when include_deleted=true', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(page());
    const body = await (await get(env, `${ROUTE}?include_deleted=true`)).json();

    expect(body.servers.find((s: any) => s.server.name === 'io.example/gone').status).toBe('deleted');
    expect(body.servers).toHaveLength(3);
    expect(body.excluded.deleted).toBe(0);
    expect(upstreamCall().url.searchParams.get('include_deleted')).toBe('true');
  });

  test('include_deleted=true is forwarded alongside updated_since', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(page());
    const since = '2026-01-01T00:00:00Z';
    await get(env, `${ROUTE}?updated_since=${since}&include_deleted=true`);

    const { url } = upstreamCall();
    expect(url.searchParams.get('include_deleted')).toBe('true');
    expect(url.searchParams.get('updated_since')).toBe(since);
  });
});

describe('upstream failure is a 502 JSON error, never a 500', () => {
  const expect502 = async (res: Response) => {
    expect(res.status).toBe(502);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    const body = await res.json();
    expect(body.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(body.source).toBe('registry.modelcontextprotocol.io');
    expect(body.trust).toBe('untrusted');
    expect(JSON.stringify(body)).not.toMatch(/at .*\.js:\d+/);
    return body;
  };

  test('non-2xx upstream status', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf({ error: 'down' }, 503));
    const body = await expect502(await get(env, ROUTE));
    expect(body.upstream_status).toBe(503);
  });

  test('network error', async () => {
    const { env } = makeEnv();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const body = await expect502(await get(env, ROUTE));
    expect(body.error).toBe('Official MCP Registry unreachable');
  });

  test('invalid JSON body', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(new Response('<html>oops</html>', { status: 200 }));
    await expect502(await get(env, ROUTE));
  });

  test('JSON without a servers array', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(jsonResponseOf({ servers: 'nope' }));
    await expect502(await get(env, ROUTE));
  });

  test('oversized body', async () => {
    const { env } = makeEnv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ servers: [], pad: 'x'.repeat(1024 * 1024 + 1) }), { status: 200 }),
    );
    const body = await expect502(await get(env, ROUTE));
    expect(body.error).toBe('Official MCP Registry response too large');
  });

  test('oversized chunked body without content-length is cut off while streaming', async () => {
    const { env } = makeEnv();
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"servers":[],"pad":"'));
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const upstream = new Response(stream, { status: 200 });
    expect(upstream.headers.get('content-length')).toBeNull();
    fetchMock.mockResolvedValue(upstream);

    const body = await expect502(await get(env, ROUTE));
    expect(body.error).toBe('Official MCP Registry response too large');
    expect(cancelled).toBe(true);
    // An endless stream: reading stopped just past 1 MiB (16 x 64 KiB chunks + the prefix).
    expect(pulls).toBeLessThanOrEqual(20);
  });

  test('oversized body declared by content-length is rejected before reading', async () => {
    const { env } = makeEnv();
    const upstream = new Response('{"servers":[]}', {
      status: 200,
      headers: { 'content-length': String(1024 * 1024 + 1) },
    });
    fetchMock.mockResolvedValue(upstream);

    const body = await expect502(await get(env, ROUTE));
    expect(body.error).toBe('Official MCP Registry response too large');
  });

  test('upstream that does not answer within 8 seconds is aborted', async () => {
    const { env } = makeEnv();
    jest.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: unknown, init: any) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    let settled = false;
    const pending = get(env, ROUTE).then((res: Response) => {
      settled = true;
      return res;
    });
    await jest.advanceTimersByTimeAsync(7999);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const body = await expect502(await pending);
    expect(body.error).toBe('Official MCP Registry timed out');
  });
});

describe('external entries stay outside the certified directory', () => {
  test('nothing is written to KV and /v0.1/servers does not list upstream entries', async () => {
    const { env, store, cache } = makeEnv();
    fetchMock.mockResolvedValue(
      jsonResponseOf(upstreamPage([upstreamEntry('io.example/untrusted-upstream', 'active')])),
    );

    const discovered = await (await get(env, ROUTE)).json();
    expect(discovered.servers).toHaveLength(1);
    expect(store.puts + store.deletes + cache.puts + cache.deletes).toBe(0);

    fetchMock.mockClear();
    const certified = await (await get(env, '/v0.1/servers?limit=100')).json();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      certified.servers.some((s: any) => s.server.name === 'io.example/untrusted-upstream'),
    ).toBe(false);
  });

  test('non-GET methods do not reach the passthrough', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      new Request(`https://registry.chitty.cc${ROUTE}`, { method: 'POST', body: '{}' }),
      env,
      {} as any,
    );
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
