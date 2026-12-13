// External discovery passthrough to the official MCP Registry (registry.modelcontextprotocol.io).
//
// GET /api/v1/discovery/official-mcp-registry proxies ONE upstream page of
// GET /v0.1/servers so ChittyMarket can browse newly published servers.
//
// Canon boundaries this module keeps:
//   - Read-only. Nothing here writes to KV, D1, R2 or any other store. The only cache is
//     Cloudflare's HTTP cache for the upstream fetch (cf.cacheTtlByStatus; only 2xx cached).
//   - Untrusted. Every response says trust: "untrusted", certified: false. Entries are
//     never merged into /v0.1/servers or any certified listing, never installed.
//   - The upstream registry is in preview with no uptime guarantee, so any upstream
//     failure is a 502 with a JSON error, never a 500.
/* global AbortController, TextDecoder */

export const OFFICIAL_MCP_REGISTRY_PATH = "/api/v1/discovery/official-mcp-registry";

const UPSTREAM_BASE = "https://registry.modelcontextprotocol.io";
const SOURCE = "registry.modelcontextprotocol.io";
const OFFICIAL_META_KEY = "io.modelcontextprotocol.registry/official";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const MAX_CURSOR_LENGTH = 512;
const UPSTREAM_TIMEOUT_MS = 8000;
const EDGE_CACHE_TTL_SECONDS = 300;
// Upper bound on the upstream body we will read, in bytes. 100 entries of typical
// server.json run well under this; anything larger is treated as an upstream fault.
const MAX_UPSTREAM_BODY_BYTES = 1024 * 1024; // 1 MiB
const USER_AGENT = "chittyregistry-discovery/1.0";

const ALLOWED_PARAMS = new Set(["limit", "cursor", "updated_since", "include_deleted"]);

// RFC 3339 date-time: full-date "T" full-time, with Z or a numeric offset. Uppercase T
// and Z only; leap seconds (:60) are not accepted.
const RFC3339 =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/**
 * True when `s` is an RFC 3339 date-time naming a real calendar day. The regex bounds
 * each field; this also rejects days past the end of the month (2026-02-30), which
 * Date.parse would silently roll over into the next month.
 */
function isValidRfc3339(s) {
  const m = RFC3339.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= daysInMonth && !Number.isNaN(Date.parse(s));
}

/**
 * Read a response body as text, stopping as soon as more than `maxBytes` have arrived.
 * Works whether or not upstream sent Content-Length (e.g. chunked responses).
 * @returns {Promise<string | null>} the text, or null when the limit was exceeded
 */
async function readBodyBounded(res, maxBytes) {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Validate the client's query string. Unknown parameters are rejected (400) rather than
 * ignored, so a typo such as `update_since` fails loudly instead of returning an
 * unfiltered page.
 * @returns {{ ok: true, value: object } | { ok: false, error: string, param?: string }}
 */
export function parseDiscoveryParams(searchParams) {
  for (const key of searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key)) {
      return { ok: false, error: `Unknown query parameter: ${key}`, param: key };
    }
  }
  for (const key of ALLOWED_PARAMS) {
    if (searchParams.getAll(key).length > 1) {
      return { ok: false, error: `Query parameter given more than once: ${key}`, param: key };
    }
  }

  let limit = DEFAULT_LIMIT;
  const rawLimit = searchParams.get("limit");
  if (rawLimit !== null) {
    if (!/^-?\d+$/.test(rawLimit)) {
      return { ok: false, error: "limit must be an integer", param: "limit" };
    }
    limit = Math.min(Math.max(parseInt(rawLimit, 10), 1), MAX_LIMIT);
  }

  const cursor = searchParams.get("cursor");
  if (cursor !== null) {
    if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
      return {
        ok: false,
        error: `cursor must be 1 to ${MAX_CURSOR_LENGTH} characters`,
        param: "cursor",
      };
    }
    const hasControlChar = [...cursor].some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    });
    if (hasControlChar) {
      return { ok: false, error: "cursor must not contain control characters", param: "cursor" };
    }
  }

  const updatedSince = searchParams.get("updated_since");
  if (updatedSince !== null) {
    if (!isValidRfc3339(updatedSince)) {
      return {
        ok: false,
        error: "updated_since must be an RFC 3339 date-time, e.g. 2026-01-01T00:00:00Z",
        param: "updated_since",
      };
    }
  }

  let includeDeleted = false;
  const rawIncludeDeleted = searchParams.get("include_deleted");
  if (rawIncludeDeleted !== null) {
    if (rawIncludeDeleted !== "true" && rawIncludeDeleted !== "false") {
      return { ok: false, error: "include_deleted must be true or false", param: "include_deleted" };
    }
    includeDeleted = rawIncludeDeleted === "true";
  }

  return { ok: true, value: { limit, cursor, updatedSince, includeDeleted } };
}

export function buildUpstreamUrl({ limit, cursor, updatedSince, includeDeleted }) {
  const upstream = new URL("/v0.1/servers", UPSTREAM_BASE);
  upstream.searchParams.set("limit", String(limit));
  if (cursor !== null) upstream.searchParams.set("cursor", cursor);
  if (updatedSince !== null) upstream.searchParams.set("updated_since", updatedSince);
  // Upstream omits deleted entries unless asked; local filtering still applies by default.
  if (includeDeleted) upstream.searchParams.set("include_deleted", "true");
  return upstream.toString();
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const stringOrNull = (v) => (typeof v === "string" ? v : null);

/**
 * Reduce one upstream entry to the server.json object plus the few registry facts a
 * browser needs. Other upstream fields are dropped. Returns null for a malformed entry.
 */
function toDiscoveryEntry(entry) {
  if (!isPlainObject(entry) || !isPlainObject(entry.server)) return null;
  if (typeof entry.server.name !== "string") return null;
  const official = isPlainObject(entry._meta) && isPlainObject(entry._meta[OFFICIAL_META_KEY])
    ? entry._meta[OFFICIAL_META_KEY]
    : {};
  return {
    server: entry.server,
    status: stringOrNull(official.status),
    is_latest: typeof official.isLatest === "boolean" ? official.isLatest : null,
    published_at: stringOrNull(official.publishedAt),
    updated_at: stringOrNull(official.updatedAt),
  };
}

function upstreamError(message, extra = {}) {
  return {
    status: 502,
    body: {
      error: message,
      code: "UPSTREAM_UNAVAILABLE",
      source: SOURCE,
      trust: "untrusted",
      certified: false,
      ...extra,
    },
  };
}

/**
 * Handle GET /api/v1/discovery/official-mcp-registry.
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function handleOfficialMcpRegistryDiscovery(url) {
  const parsed = parseDiscoveryParams(url.searchParams);
  if (!parsed.ok) {
    return {
      status: 400,
      body: {
        error: parsed.error,
        code: "INVALID_PARAMETER",
        param: parsed.param,
        trust: "untrusted",
        certified: false,
      },
    };
  }
  const params = parsed.value;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let text;
  let upstreamStatus;
  try {
    const res = await fetch(buildUpstreamUrl(params), {
      method: "GET",
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: controller.signal,
      // Cloudflare HTTP cache only; nothing is persisted by this worker.
      // Only 2xx answers are cached; an upstream error is never served from cache.
      cf: {
        cacheTtlByStatus: { "200-299": EDGE_CACHE_TTL_SECONDS, "400-599": 0 },
        cacheEverything: true,
      },
    });
    upstreamStatus = res.status;
    if (!res.ok) {
      return upstreamError("Official MCP Registry returned an error", {
        upstream_status: res.status,
      });
    }
    const declaredLength = Number(res.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPSTREAM_BODY_BYTES) {
      return upstreamError("Official MCP Registry response too large");
    }
    text = await readBodyBounded(res, MAX_UPSTREAM_BODY_BYTES);
    if (text === null) {
      return upstreamError("Official MCP Registry response too large");
    }
  } catch (e) {
    const timedOut = e && e.name === "AbortError";
    return upstreamError(
      timedOut ? "Official MCP Registry timed out" : "Official MCP Registry unreachable",
    );
  } finally {
    clearTimeout(timer);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (_e) {
    return upstreamError("Official MCP Registry returned invalid JSON", {
      upstream_status: upstreamStatus,
    });
  }
  if (!isPlainObject(data) || !Array.isArray(data.servers)) {
    return upstreamError("Official MCP Registry returned an unexpected shape", {
      upstream_status: upstreamStatus,
    });
  }

  const servers = [];
  let deleted = 0;
  let malformed = 0;
  for (const raw of data.servers) {
    const entry = toDiscoveryEntry(raw);
    if (!entry) {
      malformed++;
      continue;
    }
    if (entry.status === "deleted" && !params.includeDeleted) {
      deleted++;
      continue;
    }
    servers.push(entry);
  }

  const nextCursor = isPlainObject(data.metadata) ? stringOrNull(data.metadata.nextCursor) : null;

  return {
    status: 200,
    body: {
      source: SOURCE,
      trust: "untrusted",
      certified: false,
      fetched_at: new Date().toISOString(),
      servers,
      next_cursor: nextCursor,
      excluded: { deleted, malformed },
    },
  };
}
