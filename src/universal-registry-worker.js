// ChittyRegistry Universal Worker - Production Deployment
// Integrates ChittyRegistry Universal System with Cloudflare Workers
// Provides REST API for the universal tool/script registry

import {
  OFFICIAL_MCP_REGISTRY_PATH,
  handleOfficialMcpRegistryDiscovery,
} from "./official-mcp-registry-discovery.js";

export default {
  // Scheduled cron entrypoint — sweeps health of every registered service.
  // Configure in wrangler.jsonc: { "triggers": { "crons": ["0 */6 * * *"] } }
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runHealthSweep(env).catch((e) => console.error("health sweep failed:", e.message)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS headers
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-ChittyID-Token",
      "Access-Control-Max-Age": "86400",
    };

    // Handle preflight requests
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // Registry is READ-ONLY for clients. Only ChittyRegister (the Gatekeeper) writes here.
    //
    // Write access path (any one suffices):
    //   1. Cloudflare service binding from chittyregister (request has no CF-Connecting-IP
    //      AND carries X-Chitty-Internal-Binding: chittyregister). Bypasses token check.
    //   2. Register-issued service token CHITTY_REGISTRY_SERVICE_TOKEN.
    //   3. Admin token CHITTY_REGISTRY_ADMIN_TOKEN.
    const requiresAuth = request.method !== "GET";
    if (requiresAuth) {
      const isServiceBinding =
        !request.headers.get("CF-Connecting-IP") &&
        request.headers.get("X-Chitty-Internal-Binding") === "chittyregister";

      if (!isServiceBinding) {
        // External HTTP writes require exact equality with the configured token. The
        // legacy substring fallback ('chitty' in token) is removed — service bindings
        // are the canonical path for first-party writes, and any external write requires
        // the operator to provision the secret intentionally.
        const authHeader =
          request.headers.get("Authorization") ||
          request.headers.get("X-ChittyID-Token") ||
          "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
        const isFirstParty = token && (
          (env.CHITTY_REGISTRY_SERVICE_TOKEN && token === env.CHITTY_REGISTRY_SERVICE_TOKEN) ||
          (env.CHITTY_REGISTRY_ADMIN_TOKEN && token === env.CHITTY_REGISTRY_ADMIN_TOKEN)
        );
        if (!isFirstParty) {
          return jsonResponse(
            {
              error: "Registry is read-only for clients. Submit registrations to https://register.chitty.cc/api/v1/register; the Gatekeeper propagates here.",
              code: "READ_ONLY",
              submission_endpoint: "https://register.chitty.cc/api/v1/register",
            },
            401,
            corsHeaders,
          );
        }
      }
    }

    try {
      // ============================================
      // HEALTH & STATUS ENDPOINTS
      // ============================================

      if (path === "/health" || path === "/") {
        const stats = await getRegistryStats(env);
        return jsonResponse(
          {
            status: "ok",
            service: "chittyregistry",
            service_variant: "universal",
            version: "2.0.0",
            tier: 2,
            role: "Directory — read-only catalog of certified entries. Submit registrations to https://register.chitty.cc.",
            submission_endpoint: "https://register.chitty.cc/api/v1/register",
            register_vs_registry: "register (verb, gatekeeper) ≠ registry (noun, directory). You're at the directory; submit at the gatekeeper.",
            canonical_uri: "chittycanon://core/services/chitty-registry",
            timestamp: new Date().toISOString(),
            deployment: "cloudflare-workers",
            uptime: Date.now(),
            stats: stats,
          },
          200,
          corsHeaders,
        );
      }

      // Machine-readable: what this Registry is, and where to submit.
      if (path === "/api/v1/about" && request.method === "GET") {
        return jsonResponse(
          {
            service: "chittyregistry",
            canonical_uri: "chittycanon://core/services/chitty-registry",
            tier: 2,
            role: "directory",
            read_only_for_clients: true,
            submission_endpoint: "https://register.chitty.cc/api/v1/register",
            register_vs_registry_primer: "Register (verb, Tier 1 Gatekeeper) validates + mints. Registry (noun, Tier 2 Directory, this service) catalogs. Discovery (Tier 3) resolves runtime endpoints.",
            sibling_services: {
              register: "https://register.chitty.cc",
              discovery: "https://discovery.chitty.cc",
              schema: "https://schema.chitty.cc",
            },
            delegated_management_protocol: {
              enabled: true,
              path: "/api/v1/managed-by/{parent_chitty_id}",
              description: "Services with compliance_score + trust_score >= threshold may register sub-entries (plugins, skills, MCPs) owned by them. Verification happens via Register, not here.",
            },
          },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/stats") {
        const stats = await getRegistryStats(env);
        return jsonResponse({ success: true, stats }, 200, corsHeaders);
      }

      // ============================================
      // UNIVERSAL REGISTRY SEARCH & DISCOVERY
      // ============================================

      if (path === "/api/v1/search") {
        const query = url.searchParams.get("q") || "";
        const category = url.searchParams.get("category");
        const capability = url.searchParams.get("capability");
        const limit = parseInt(url.searchParams.get("limit") || "10");

        if (!query && !category && !capability) {
          return jsonResponse(
            { error: "Query, category, or capability required" },
            400,
            corsHeaders,
          );
        }

        const results = await searchRegistry(env, {
          query,
          category,
          capability,
          limit,
        });
        return jsonResponse(
          {
            success: true,
            query: { query, category, capability, limit },
            results: results,
            count: results.length,
          },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/recommendations") {
        const intent = url.searchParams.get("intent") || "create";
        const description = url.searchParams.get("description") || "";
        const capabilities =
          url.searchParams.get("capabilities")?.split(",") || [];

        const recommendations = await getIntelligentRecommendations(env, {
          intent,
          description,
          capabilities,
        });

        return jsonResponse(
          {
            success: true,
            context: { intent, description, capabilities },
            recommendations,
          },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/duplicates") {
        const duplicates = await getDuplicates(env);
        return jsonResponse(
          {
            success: true,
            duplicateGroups: Object.keys(duplicates).length,
            duplicates,
          },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/categories") {
        const categories = await getCategories(env);
        return jsonResponse({ success: true, categories }, 200, corsHeaders);
      }

      // ============================================
      // TOOL/SCRIPT MANAGEMENT
      // ============================================

      if (path === "/api/v1/tools" && request.method === "GET") {
        const category = url.searchParams.get("category");
        const tools = await getTools(env, category);
        return jsonResponse(
          { success: true, tools, count: tools.length },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/tools" && request.method === "POST") {
        const toolData = await request.json();
        try {
          const result = await registerTool(env, toolData);
          return jsonResponse({ success: true, tool: result }, 201, corsHeaders);
        } catch (e) {
          return jsonResponse({ success: false, error: e.message }, 400, corsHeaders);
        }
      }

      // Signed catalog snapshot — self-healing clients pull this for sync.
      if (path === "/api/v1/manifest" && request.method === "GET") {
        const manifest = await getCatalogManifest(env);
        return jsonResponse({ success: true, manifest }, 200, corsHeaders);
      }

      // Internal upsert for already-validated records (used by Register's external-MCP bridge).
      // Gating relies on two layers: the upstream read-only guard (lines 30-69) blocks
      // public writes via the X-Chitty-Internal-Binding service-binding header check,
      // and this handler additionally requires X-Internal-Source for caller attribution.
      // The redundant local binding check below is defense-in-depth in case the upstream
      // guard is ever refactored.
      if (path === "/internal/upsert" && request.method === "POST") {
        if (request.headers.get("X-Chitty-Internal-Binding") !== "chittyregister") {
          return jsonResponse({ success: false, error: "internal-only endpoint" }, 403, corsHeaders);
        }
        const internalSource = request.headers.get("X-Internal-Source");
        if (!internalSource) {
          return jsonResponse({ success: false, error: "internal-only endpoint" }, 403, corsHeaders);
        }
        const record = await request.json().catch(() => null);
        if (!record || !record.chitty_id || !record.name) {
          return jsonResponse({ success: false, error: "chitty_id and name required" }, 400, corsHeaders);
        }
        const subtype = String(record.subtype || "service");
        const key = `tools:item:${record.chitty_id}`;
        const indexKey = `tools:by-subtype:${subtype}:${record.chitty_id}`;
        try {
          // Write index first so a mid-write failure leaves no orphan item record.
          await env.REGISTRY_STORE.put(indexKey, record.chitty_id);
          await env.REGISTRY_STORE.put(key, JSON.stringify(record));
          return jsonResponse({ success: true, chitty_id: record.chitty_id, source: internalSource }, 200, corsHeaders);
        } catch {
          return jsonResponse({ success: false, error: "upsert failed" }, 500, corsHeaders);
        }
      }

      // Manual trigger for the health sweep (cron also runs this on schedule).
      if (path === "/api/v1/health-check" && request.method === "POST") {
        const summary = await runHealthSweep(env);
        return jsonResponse({ success: true, summary }, 200, corsHeaders);
      }

      const toolMatch = path.match(/^\/api\/v1\/tools\/(.+)$/);
      if (toolMatch && request.method === "GET") {
        const toolId = toolMatch[1];
        const tool = await getTool(env, toolId);

        if (!tool) {
          return jsonResponse({ error: "Tool not found" }, 404, corsHeaders);
        }

        return jsonResponse({ success: true, tool }, 200, corsHeaders);
      }

      // Delegated management discovery: list children of a parent service.
      const managedByMatch = path.match(/^\/api\/v1\/managed-by\/(.+)$/);
      if (managedByMatch && request.method === "GET") {
        const parentId = decodeURIComponent(managedByMatch[1]);
        const all = await getTools(env, null);
        const children = all.filter(
          (t) => t.metadata?.parent_chitty_id === parentId || t.parent_chitty_id === parentId,
        );
        return jsonResponse({ success: true, parent_chitty_id: parentId, count: children.length, children }, 200, corsHeaders);
      }

      // ============================================
      // CHITTYCHAT INTEGRATION
      // ============================================

      if (path === "/api/v1/chittychat/recommendations") {
        const context = await request.json();
        const recommendations = await getChittyChatRecommendations(
          env,
          context,
        );

        return jsonResponse(
          {
            success: true,
            sessionContext: context,
            recommendations,
            metadata: {
              generatedAt: new Date().toISOString(),
              version: "2.0.0",
              totalRecommendations: Object.values(recommendations).reduce(
                (acc, arr) => acc + arr.length,
                0,
              ),
            },
          },
          200,
          corsHeaders,
        );
      }

      if (
        path === "/api/v1/chittychat/prevent-duplication" &&
        request.method === "POST"
      ) {
        const { description, capabilities } = await request.json();
        const existing = await searchRegistry(env, {
          query: description,
          capabilities,
          limit: 5,
        });

        return jsonResponse(
          {
            success: true,
            query: { description, capabilities },
            existingTools: existing,
            preventDuplication: existing.length > 0,
            message:
              existing.length > 0
                ? `Found ${existing.length} similar tools. Consider using existing solutions.`
                : "No similar tools found. Safe to proceed with implementation.",
          },
          200,
          corsHeaders,
        );
      }

      // ============================================
      // REGISTRY MAINTENANCE
      // ============================================

      if (path === "/api/v1/sync" && request.method === "POST") {
        // /api/v1/sync is a MAINTENANCE trigger — it tells the worker to rescan
        // R2 + Cloudflare for live services. It does NOT ingest a posted catalog.
        // Registry is read-only for clients; service registrations flow through
        // chittyregister (the Gatekeeper) at register.chitty.cc/api/v1/register
        // and propagate here via service binding. Reject non-empty bodies with
        // an explicit redirect so misdirected callers fail fast instead of
        // silently dropping their payload (chittyregistry#68).
        const contentLength = parseInt(request.headers.get("Content-Length") || "0", 10);
        if (contentLength > 0) {
          return jsonResponse(
            {
              error:
                "POST /api/v1/sync does not ingest a catalog. It only triggers an R2/Cloudflare rescan. To register one or more services, submit them to chittyregister at https://register.chitty.cc/api/v1/register; the Gatekeeper propagates accepted services to this registry. Re-issue this request with an empty body to trigger a rescan.",
              code: "WRONG_ENDPOINT",
              submission_endpoint: "https://register.chitty.cc/api/v1/register",
              rescan_usage: {
                method: "POST",
                url: "https://registry.chitty.cc/api/v1/sync",
                body: "(empty)",
                auth: "Bearer <CHITTY_REGISTRY_SERVICE_TOKEN>",
              },
            },
            400,
            corsHeaders,
          );
        }
        const syncResult = await triggerRegistryScan(env);
        return jsonResponse(
          {
            success: true,
            message: "Registry scan triggered",
            syncId: syncResult.id,
            estimatedCompletion: syncResult.estimatedCompletion,
            note:
              "This endpoint rescans R2/Cloudflare. To register services, POST to https://register.chitty.cc/api/v1/register.",
          },
          202,
          corsHeaders,
        );
      }

      if (path === "/api/v1/cleanup/duplicates" && request.method === "POST") {
        const cleanupResult = await cleanupDuplicates(env);
        return jsonResponse(
          {
            success: true,
            cleaned: cleanupResult.count,
            backupLocation: cleanupResult.backupLocation,
            report: cleanupResult.report,
          },
          200,
          corsHeaders,
        );
      }

      // ============================================
      // CLAUDE MD INTEGRATION (Legacy Support)
      // ============================================

      if (path === "/api/v1/claude/register" && request.method === "POST") {
        const claudeData = await request.json();
        const result = await registerClaudeProject(env, claudeData);
        return jsonResponse(
          { success: true, registered: result },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/claude/global") {
        const globalConfig = await getGlobalClaudeConfig(env);
        return jsonResponse(
          { success: true, content: globalConfig },
          200,
          corsHeaders,
        );
      }

      if (path === "/api/v1/claude/commands") {
        const commands = await getAvailableCommands(env);
        return jsonResponse({ success: true, commands }, 200, corsHeaders);
      }

      // ============================================
      // MCP REGISTRY v0.1 ENDPOINTS
      // ============================================

      // GET /v0.1/servers — list all MCP servers
      if (path === "/v0.1/servers" && request.method === "GET") {
        const defaultLimit = 30;
        const maxLimit = 100;
        const rawLimit = parseInt(url.searchParams.get("limit") || `${defaultLimit}`, 10);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, maxLimit)
          : defaultLimit;
        const cursor = url.searchParams.get("cursor");

        const allServers = await getAllMcpServers(env);
        const rawCursor = cursor ? parseInt(cursor, 10) : 0;
        const startIdx = Number.isFinite(rawCursor) && rawCursor >= 0
          ? Math.min(rawCursor, allServers.length)
          : 0;
        const page = allServers.slice(startIdx, startIdx + limit);
        const nextCursor = startIdx + limit < allServers.length ? String(startIdx + limit) : null;

        return jsonResponse(
          {
            servers: page.map(formatMcpRegistryEntry),
            metadata: { count: allServers.length, nextCursor },
          },
          200,
          corsHeaders,
        );
      }

      // GET /v0.1/servers/:name/versions/:version — specific or latest version
      if (path.startsWith("/v0.1/servers/") && request.method === "GET") {
        const parsed = parseMcpServerPath(path);
        if (!parsed || !parsed.name) {
          return jsonResponse({ error: "Invalid server path" }, 400, corsHeaders);
        }

        const allServers = await getAllMcpServers(env);
        const server = allServers.find((s) => s.name === parsed.name);

        if (!server) {
          return jsonResponse({ error: "Server not found", name: parsed.name }, 404, corsHeaders);
        }

        // If version specified and not "latest", check it matches
        if (parsed.version && parsed.version !== "latest" && parsed.version !== server.version) {
          return jsonResponse(
            { error: "Version not found", name: parsed.name, version: parsed.version },
            404,
            corsHeaders,
          );
        }

        return jsonResponse(formatMcpRegistryEntry(server), 200, corsHeaders);
      }

      // POST /v0.1/servers — register a new MCP server (auth required)
      if (path === "/v0.1/servers" && request.method === "POST") {
        const adminToken = env.MCP_REGISTRY_ADMIN_TOKEN;
        const authHeader = request.headers.get("Authorization") || "";
        const bearerToken = authHeader.startsWith("Bearer ")
          ? authHeader.slice(7).trim()
          : "";

        // A Cloudflare service-binding call carries no Bearer, so requiring the admin
        // token made the register->discovery bridge structurally unreachable: the
        // canonical first-party writer was rejected outright
        // (chittyfoundation/chittyregister#51). Accept the binding as its own auth path.
        //
        // The header ALONE is not evidence — an external client can set it. A real
        // binding call has no CF-Connecting-IP. This matches the outer write gate and
        // the test already used below for attribution, which is hoisted here so the
        // one definition serves both.
        const viaServiceBinding =
          !request.headers.get("CF-Connecting-IP") &&
          request.headers.get("X-Chitty-Internal-Binding") === "chittyregister";
        const viaAdmin = Boolean(adminToken) && bearerToken === adminToken;

        if (!viaAdmin && !viaServiceBinding) {
          return jsonResponse(
            { error: "Unauthorized registry mutation" },
            401,
            corsHeaders,
          );
        }

        let serverData;
        try {
          serverData = await request.json();
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
        }

        // A JSON body of `null`, a scalar, or an array would make the field checks
        // below throw and surface as a 500 from the outer catch. Reject it as the
        // client error it is.
        if (typeof serverData !== "object" || serverData === null || Array.isArray(serverData)) {
          return jsonResponse({ error: "Request body must be a JSON object" }, 400, corsHeaders);
        }

        if (!serverData.name || !serverData.description || !serverData.version) {
          return jsonResponse(
            { error: "name, description, and version are required" },
            400,
            corsHeaders,
          );
        }

        // The read path (getAllMcpServers) drops any stored entry whose name,
        // description or version is not a string, so a non-string here writes a KV
        // key that never appears in any listing again. Enforce the same contract on
        // the way in. This check must precede the separator check below, which calls
        // String.prototype.includes on the name.
        if (
          typeof serverData.name !== "string" ||
          typeof serverData.description !== "string" ||
          typeof serverData.version !== "string"
        ) {
          return jsonResponse(
            { error: "name, description, and version must be strings" },
            400,
            corsHeaders,
          );
        }

        // The KV key is `mcp-servers:${name}:${version}` with no escaping. A colon in
        // the name makes that mapping ambiguous — name "a" + version "b:1.0" and name
        // "a:b" + version "1.0" produce the same key, letting one registrant overwrite
        // another's entry. With the name colon-free the name is exactly the span up to
        // the first colon after the prefix and the version is the remainder, so the key
        // is unique per (name, version) and the version needs no such restriction.
        if (serverData.name.includes(":")) {
          return jsonResponse(
            { error: "name must not contain ':'" },
            400,
            corsHeaders,
          );
        }

        // Namespace confinement for binding writes. The binding speaks for registrants,
        // not for the registry: chittyregister's /api/v1/register is PUBLIC, so the name
        // reaching here derives from an attacker-controlled submission. The admin token
        // keeps full reach.
        //
        // Anchored single segment, not a startsWith check: `cc.chitty//official` passes
        // startsWith, and a client normalizing `//` to `/` renders it as the seeded
        // `cc.chitty/official`. The segment is further required to contain a
        // non-separator character, so bare `.` and `..` are rejected — `[A-Za-z0-9._-]+`
        // alone matches both, and the name is used as a KV key path segment.
        const CC_SEGMENT = /^cc\.chitty\/(?=[^.]|\.[^.]|\.\.[^.])[A-Za-z0-9._-]+$/;
        if (!viaAdmin && !CC_SEGMENT.test(serverData.name)) {
          return jsonResponse(
            { error: "service-binding writes are confined to the cc.chitty/ namespace" },
            403,
            corsHeaders,
          );
        }

        // Reserved-name rejection, and the part the namespace check does NOT do.
        //
        // Confinement bounds the namespace; it does not stop a submitted name from being
        // EXACTLY a seeded entry (`cc.chitty/chittymcp`, `cc.chitty/neon`). Such a write
        // is currently harmless to readers because getAllMcpServers() drops any KV entry
        // whose name collides with a seed, and both the listing and the single-version
        // lookup go through it — so a squat is stored but never served. That is the only
        // thing standing between a public submission and a forged canonical entry, it
        // lives in the read path, and nothing here enforces it.
        //
        // Reject at the write instead: refuse rather than accept-and-silently-discard, so
        // the registrant gets a real error, KV is not polluted with shadow records, and
        // the protection does not depend on every future read path remembering to filter.
        if (!viaAdmin && getMcpServerSeed().some((entry) => entry.name === serverData.name)) {
          return jsonResponse(
            { error: "name is a reserved canonical entry", name: serverData.name },
            409,
            corsHeaders,
          );
        }

        // Underscore-prefixed fields are this route's server-side metadata, not caller
        // input. `_internal` drives the section split in renderAllowedListHtml, so a
        // caller-supplied value would list a third-party server under "Internal
        // (ChittyOS)"; `_publishedAt` is echoed as _meta.publishedAt by
        // formatMcpRegistryEntry, so a caller-supplied value forges the publication
        // date. Drop every `_`-prefixed key from the payload and set ours afterwards.
        for (const key of Object.keys(serverData)) {
          if (key.startsWith("_")) delete serverData[key];
        }

        const nowIso = new Date().toISOString();
        serverData._updatedAt = nowIso;

        // Unlike /internal/upsert, this route persists with no record of who called it.
        // Record only what the request actually proves: which configured secret admitted
        // it, how it arrived, and the Cloudflare-supplied request metadata. Never the
        // token itself, and no claimed identity. X-Internal-Source is caller-controlled
        // on this route — unlike /internal/upsert, which 403s without the service-binding
        // header — so it is only recorded when the request did arrive over that binding.
        // Underscore-prefixed, so formatMcpRegistryEntry's field whitelist keeps it out
        // of public GET responses.
        serverData._registeredBy = {
          // Which path actually admitted the write, not which one it claims. Previously
          // hardcoded to the admin token, which was wrong the moment the binding became
          // an accepted auth path.
          auth: viaAdmin ? "MCP_REGISTRY_ADMIN_TOKEN" : "service-binding:chittyregister",
          via: viaServiceBinding ? "service-binding" : "admin-token",
          source: viaServiceBinding ? request.headers.get("X-Internal-Source") || null : null,
          ip: request.headers.get("CF-Connecting-IP") || null,
          ray: request.headers.get("cf-ray") || null,
          at: nowIso,
        };

        if (!env.REGISTRY_STORE || typeof env.REGISTRY_STORE.put !== "function") {
          return jsonResponse(
            { error: "Registry store unavailable. Please try again later." },
            503,
            corsHeaders,
          );
        }

        const kvKey = `mcp-servers:${serverData.name}:${serverData.version}`;

        // getAllMcpServers issues one KV `get` per stored key inside a single request,
        // with no cursor loop over list(). This KV count is a best-effort admission
        // guard that bounds normal growth well below the list-page and subrequest
        // ceilings, but it is not a transactional global counter. Updates to an
        // existing key are always allowed, so reaching the threshold does not freeze
        // the entries already registered.
        const existingKeys = await env.REGISTRY_STORE.list({ prefix: "mcp-servers:" });
        const storedCount = existingKeys?.keys?.length || 0;
        const isUpdate = (existingKeys?.keys || []).some((k) => k.name === kvKey);

        // Server-managed metadata is no longer accepted from the caller, so an update
        // carries the stored values forward rather than resetting publication date or
        // moving a previously internal server into the external section.
        serverData._publishedAt = nowIso;
        if (isUpdate) {
          try {
            const prior = JSON.parse(await env.REGISTRY_STORE.get(kvKey));
            if (prior && typeof prior._publishedAt === "string") {
              serverData._publishedAt = prior._publishedAt;
            }
            if (prior && typeof prior._internal === "boolean") {
              serverData._internal = prior._internal;
            }
          } catch {
            // Unreadable prior record — keep the fresh timestamp.
          }
        }

        if (!isUpdate && storedCount >= MCP_REGISTRY_MAX_KV_SERVERS) {
          return jsonResponse(
            {
              error: "MCP server registry is full",
              code: "REGISTRY_FULL",
              limit: MCP_REGISTRY_MAX_KV_SERVERS,
              stored: storedCount,
            },
            507,
            corsHeaders,
          );
        }

        await env.REGISTRY_STORE.put(kvKey, JSON.stringify(serverData));

        return jsonResponse(
          {
            success: true,
            server: formatMcpRegistryEntry(serverData),
            registered_by: serverData._registeredBy,
          },
          201,
          corsHeaders,
        );
      }

      // ============================================
      // EXTERNAL DISCOVERY (UNTRUSTED, READ-ONLY)
      // ============================================

      // GET /api/v1/discovery/official-mcp-registry — one page from the official MCP
      // Registry, labelled untrusted. Never merged into /v0.1/servers, never stored.
      if (path === OFFICIAL_MCP_REGISTRY_PATH && request.method === "GET") {
        const { status, body } = await handleOfficialMcpRegistryDiscovery(url);
        return jsonResponse(body, status, corsHeaders);
      }

      // GET /allowed-list — human-readable HTML page
      if (path === "/allowed-list" && request.method === "GET") {
        const allServers = await getAllMcpServers(env);
        const html = renderAllowedListHtml(allServers);
        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", ...corsHeaders },
        });
      }

      // ============================================
      // NOT FOUND
      // ============================================

      return jsonResponse(
        {
          error: "Endpoint not found",
          availableEndpoints: [
            "GET /health",
            "GET /api/v1/stats",
            "GET /api/v1/search",
            "GET /api/v1/recommendations",
            "GET /api/v1/duplicates",
            "GET /api/v1/categories",
            "GET /api/v1/tools",
            "POST /api/v1/chittychat/recommendations",
            "POST /api/v1/sync",
            "GET /v0.1/servers",
            "GET /v0.1/servers/:name/versions/latest",
            "GET /v0.1/servers/:name/versions/:version",
            "POST /v0.1/servers",
            "GET /allowed-list",
            "GET /api/v1/discovery/official-mcp-registry",
          ],
        },
        404,
        corsHeaders,
      );
    } catch (error) {
      console.error("ChittyRegistry Error:", error);
      return jsonResponse(
        {
          error: "Internal server error",
          message: error.message,
          timestamp: new Date().toISOString(),
        },
        500,
        corsHeaders,
      );
    }
  },
};

// ============================================
// UTILITY FUNCTIONS
// ============================================

function jsonResponse(data, status = 200, additionalHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...additionalHeaders,
    },
  });
}

// ============================================
// REGISTRY OPERATIONS
// ============================================

async function getRegistryStats(env) {
  // Get cached stats or return defaults
  const cachedStats = await env.REGISTRY_CACHE?.get("stats");

  if (cachedStats) {
    return JSON.parse(cachedStats);
  }

  // Default stats if no cache available
  return {
    totalFiles: 3214,
    categories: {
      tools: 80,
      scripts: 774,
      services: 975,
      agents: 71,
      libraries: 272,
      documentation: 188,
      configs: 200,
    },
    duplicates: 1,
    alternatives: 323,
    directories: 769,
    lastUpdated: new Date().toISOString(),
  };
}

async function searchRegistry(
  env,
  { query, category, capability, limit = 10 },
) {
  // This would integrate with the Universal Registry system
  // For now, return mock data that represents the structure

  const mockResults = [
    {
      name: "chittycheck-enhanced.sh",
      path: ".claude/projects/-/CHITTYOS/chittyos-apps/chittycheck/chittycheck-enhanced.sh",
      type: "bash_script",
      description: "Comprehensive ChittyOS systems validation",
      capabilities: ["test", "validate", "compliance"],
      dependencies: ["bash", "git", "node"],
      score: 10,
      modified: "2025-09-25T18:00:00Z",
    },
    {
      name: "chitty-registry-universal.js",
      path: ".chittychat/context-bridge/chitty-registry-universal.js",
      type: "node_script",
      description: "Universal registry system for ChittyOS ecosystem",
      capabilities: ["registry", "search", "recommendations"],
      dependencies: ["node", "fs", "crypto"],
      score: 9,
      modified: "2025-09-25T18:55:00Z",
    },
  ];

  // Filter by query if provided
  if (query) {
    return mockResults
      .filter(
        (tool) =>
          tool.name.toLowerCase().includes(query.toLowerCase()) ||
          (tool.description &&
            tool.description.toLowerCase().includes(query.toLowerCase())),
      )
      .slice(0, limit);
  }

  return mockResults.slice(0, limit);
}

async function getIntelligentRecommendations(env, context) {
  return {
    prevent_duplication: [],
    suggest_alternatives: [],
    related_tools: [],
    upgrade_opportunities: [],
  };
}

async function getDuplicates(env) {
  return {
    fc3ce9e3: [
      {
        path: ".claude/projects/-/CHITTYAPPS/chittychronicle/chittyverify/attached_assets/artifact-minting-service_1753559587582.js",
      },
      {
        path: ".claude/projects/-/CHITTYAPPS/chittychronicle/chittyverify/attached_assets/artifact-minting-service_1753559780968.js",
      },
    ],
  };
}

async function getCategories(env) {
  return {
    tools: { count: 80, description: "Command-line tools and utilities" },
    scripts: { count: 774, description: "Automation and deployment scripts" },
    services: { count: 975, description: "Web services and APIs" },
    agents: { count: 71, description: "AI agents and MCP connectors" },
    libraries: { count: 272, description: "Reusable code libraries" },
    documentation: { count: 188, description: "Documentation and guides" },
    configs: { count: 200, description: "Configuration files and templates" },
  };
}

// KV layout:
//   tools:item:<chitty_id>                 → JSON of full registration record (source of truth)
//   tools:by-subtype:<subtype>:<chitty_id> → "1" marker for filtering
//
// We list `tools:item:` directly on read instead of maintaining a separate `tools:index`
// array — that array was a read-modify-write hotspot and Cloudflare KV has no CAS, so
// concurrent registrations could lose entries.
//
// @canon: chittycanon://gov/governance#core-types
async function listAllToolIds(env) {
  if (!env.REGISTRY_STORE?.list) return [];
  const out = [];
  let cursor;
  do {
    const page = await env.REGISTRY_STORE.list({ prefix: "tools:item:", cursor });
    for (const key of page.keys) out.push(key.name.slice("tools:item:".length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function getTools(env, subtype) {
  if (!env.REGISTRY_STORE) return [];
  const ids = await listAllToolIds(env);
  if (ids.length === 0) return [];
  const items = await Promise.all(
    ids.map(async (id) => {
      const raw = await env.REGISTRY_STORE.get(`tools:item:${id}`);
      return raw ? JSON.parse(raw) : null;
    }),
  );
  const filtered = items.filter(Boolean);
  if (!subtype) return filtered;
  // Filter strictly by subtype. entity_type filtering is a separate query param.
  return filtered.filter((t) => t.subtype === subtype);
}

async function getTool(env, toolId) {
  if (!env.REGISTRY_STORE) return null;
  const raw = await env.REGISTRY_STORE.get(`tools:item:${toolId}`);
  return raw ? JSON.parse(raw) : null;
}

const VALID_ENTITY_TYPES = ["P", "L", "T", "E", "A"];

async function registerTool(env, toolData) {
  if (!env.REGISTRY_STORE) {
    throw new Error("REGISTRY_STORE KV binding missing");
  }
  // Accept Register's payload shape: { chitty_id, entity_type, subtype, name, description, version, endpoints, certificate_ref }
  const chittyId = toolData.chitty_id || toolData.id;
  if (!chittyId) throw new Error("chitty_id required");
  if (!toolData.name) throw new Error("name required");

  // @canon: chittycanon://gov/governance#core-types — all 5 entity types supported.
  const entityType = toolData.entity_type || "T";
  if (!VALID_ENTITY_TYPES.includes(entityType)) {
    throw new Error(`entity_type must be one of P/L/T/E/A (got '${entityType}')`);
  }
  const subtype = toolData.subtype || "service";

  // Parent linkage for delegated catalog management (high-trust services managing
  // their own children — plugins, skills, MCPs they own). The Gatekeeper sets
  // parent_chitty_id when forwarding a delegated submission. Registry just stores it.
  const parentChittyId = toolData.parent_chitty_id || toolData.metadata?.parent_chitty_id || null;

  const record = {
    chitty_id: chittyId,
    entity_type: entityType,
    subtype,
    name: toolData.name,
    description: toolData.description || "",
    version: toolData.version || "0.0.0",
    endpoints: toolData.endpoints || [],
    certificate_ref: toolData.certificate_ref || null,
    parent_chitty_id: parentChittyId,
    metadata: { ...(toolData.metadata || {}), ...(parentChittyId ? { parent_chitty_id: parentChittyId } : {}) },
    compliance_score: toolData.compliance_score ?? null,
    trust_score: toolData.trust_score ?? null,
    registered_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    status: "active",
    last_health_check: null,
    health: "unknown",
  };

  // Source of truth = tools:item:<id>. No central index — we list on read. This is
  // race-free because each write is to its own key.
  const writes = [
    env.REGISTRY_STORE.put(`tools:item:${chittyId}`, JSON.stringify(record)),
    env.REGISTRY_STORE.put(`tools:by-subtype:${subtype}:${chittyId}`, "1"),
  ];
  if (parentChittyId) writes.push(env.REGISTRY_STORE.put(`tools:by-parent:${parentChittyId}:${chittyId}`, "1"));
  await Promise.all(writes);

  // Invalidate stats cache (optional-chain fix: don't call .catch on undefined).
  try { await env.REGISTRY_CACHE?.delete("stats"); } catch { /* cache misses are fine */ }

  return record;
}

// Signed snapshot of the whole catalog — clients pull this to sync.
async function getCatalogManifest(env) {
  const tools = await getTools(env, null);
  const manifest = {
    version: "1.0.0",
    generated_at: new Date().toISOString(),
    count: tools.length,
    entries: tools.map((t) => ({
      chitty_id: t.chitty_id,
      entity_type: t.entity_type,
      subtype: t.subtype,
      name: t.name,
      version: t.version,
      health: t.health,
      last_health_check: t.last_health_check,
      updated_at: t.updated_at,
    })),
  };
  // Content-addressable digest (clients can verify they have the latest snapshot).
  const body = new TextEncoder().encode(JSON.stringify(manifest.entries));
  const digest = await crypto.subtle.digest("SHA-256", body);
  manifest.content_hash = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  manifest.manifest_hash = manifest.content_hash;
  return manifest;
}

// Scheduled re-validation: ping each registered service's /health, mark stale.
async function runHealthSweep(env) {
  const tools = await getTools(env, null);
  const results = [];
  // Counts are unbounded (cheap); the per-record detail is capped so a large
  // registry cannot blow the Worker's memory or the response size.
  const SKIP_DETAIL_CAP = 100;
  const skipped = [];
  const skipCounts = {};
  let skippedTotal = 0;
  const cleared = [];
  const clearFailures = [];
  let clearedTotal = 0;
  let clearFailuresTotal = 0;
  // Skipping a record means we stop writing to it — which silently freezes
  // whatever health value it last had. For a record we skip BECAUSE the old
  // value was wrong (a loopback host we could never reach, our own origin
  // 522ing), that leaves the false reading published forever, with a stale
  // last_health_check and nothing marking it as no longer maintained.
  //
  // So for policy exclusions on records that are otherwise well-formed, replace
  // the stale reading with an explicit "excluded" state instead of abandoning
  // it. Only reasons listed here write; the rest must not, because a record
  // without a usable chitty_id has no safe key to write to.
  const CLEAR_STALE_ON = new Set(["loopback_or_private_host", "self_origin"]);
  const skip = async (tool, reason) => {
    skippedTotal++;
    skipCounts[reason] = (skipCounts[reason] ?? 0) + 1;
    if (skipped.length < SKIP_DETAIL_CAP) {
      skipped.push({ name: tool.name ?? null, chitty_id: tool.chitty_id ?? null, reason });
    }
    if (!tool.chitty_id || !CLEAR_STALE_ON.has(reason)) return;
    if (tool.health === "excluded" && tool.last_health_error === reason) return; // already clean
    const updated = {
      ...tool,
      health: "excluded",
      last_health_check: new Date().toISOString(),
      last_health_error: reason,
    };
    // A failed clear must not abort the sweep. This write is housekeeping on a
    // record we have already decided not to probe; letting it throw would
    // propagate out of the for-of loop and cost every remaining service its
    // health check for this run. Record the failure and carry on.
    try {
      await env.REGISTRY_STORE.put(`tools:item:${tool.chitty_id}`, JSON.stringify(updated));
      if (cleared.length < SKIP_DETAIL_CAP) {
        cleared.push({ name: tool.name ?? null, chitty_id: tool.chitty_id, reason });
      }
      clearedTotal++;
    } catch (e) {
      clearFailuresTotal++;
      if (clearFailures.length < SKIP_DETAIL_CAP) {
        clearFailures.push({ name: tool.name ?? null, error: e.message });
      }
    }
  };
  for (const tool of tools) {
    // A record with no chitty_id would serialize its KV key as
    // `tools:item:undefined`, collapsing every such record onto one key.
    // Skip before any write path can reach it.
    if (!tool.chitty_id) { await skip(tool, "missing_chitty_id"); continue; }
    if (tool.entity_type !== "T") { await skip(tool, "entity_type_not_T"); continue; }
    if (!["service", "mcp-server"].includes(tool.subtype)) { await skip(tool, "subtype_not_swept"); continue; }
    const healthUrl = pickHealthUrl(tool);
    if (!healthUrl) { await skip(tool, "no_resolvable_health_url"); continue; }
    if (isUnsweepableHost(healthUrl)) { await skip(tool, "loopback_or_private_host"); continue; }
    if (isOwnOrigin(healthUrl, env)) { await skip(tool, "self_origin"); continue; }
    let health = "unknown";
    let error = null;
    try {
      // redirect: "manual" is load-bearing, for two reasons.
      //
      // 1. Security: Workers follow redirects by default, and the host checks
      //    above only ever see the FIRST hop. A public endpoint that 302s to
      //    http://127.0.0.1/ or 169.254.169.254 would sail straight past them.
      // 2. Correctness: an Access-gated endpoint 302s to a Cloudflare Access
      //    login page that returns 200, so following the redirect recorded the
      //    service as "healthy" when it was never actually reached.
      //
      // A /health that redirects has not answered, so treat 3xx as its own
      // non-healthy state rather than chasing it.
      const resp = await fetch(healthUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      if (resp.status >= 300 && resp.status < 400) {
        health = "unverifiable";
        const target = resp.headers.get("location");
        let targetHost = "unknown";
        try { targetHost = new URL(target, healthUrl).host; } catch { /* keep unknown */ }
        error = `HTTP ${resp.status} redirect to ${targetHost} (not followed)`;
      } else {
        health = resp.ok ? "healthy" : "unhealthy";
        if (!resp.ok) error = `HTTP ${resp.status}`;
      }
    } catch (e) {
      health = "unreachable";
      error = e.message;
    }
    const updated = { ...tool, health, last_health_check: new Date().toISOString(), last_health_error: error };
    await env.REGISTRY_STORE.put(`tools:item:${tool.chitty_id}`, JSON.stringify(updated));
    results.push({ chitty_id: tool.chitty_id, health, error });

    // Notify Discovery of stale services.
    if (health !== "healthy" && env.CHITTY_DISCOVERY_SERVICE_TOKEN) {
      fetch(`https://discovery.chitty.cc/api/v1/services/stale`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.CHITTY_DISCOVERY_SERVICE_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ chitty_id: tool.chitty_id, reason: health, error }),
      }).catch(() => {});
    }
  }
  try { await env.REGISTRY_CACHE?.delete("stats"); } catch { /* cache misses are fine */ }
  if (skippedTotal) {
    console.warn(`[health-sweep] skipped ${skippedTotal} of ${tools.length} records`, skipCounts);
  }
  return {
    swept_at: new Date().toISOString(),
    total: tools.length,
    count: results.length,
    skipped_count: skippedTotal,
    skipped_by_reason: skipCounts,
    skipped,
    skipped_detail_truncated: skippedTotal > skipped.length,
    cleared_stale_count: clearedTotal,
    cleared_stale: cleared,
    clear_failures_count: clearFailuresTotal,
    clear_failures: clearFailures,
    results,
  };
}

// Cloudflare cannot fetch a Worker's own zone from inside that Worker — the
// request loops back and returns 522. Scoring our own /health as an outage is
// an artifact, not a signal. (F-007; the original fix landed in the undeployed
// HealthMonitor.ts, so it never took effect here.)
function isOwnOrigin(healthUrl, env) {
  const self = env?.REGISTRY_PUBLIC_ORIGIN ?? "https://registry.chitty.cc";
  try { return new URL(healthUrl).origin === new URL(self).origin; } catch { return false; }
}

// Loopback and private hosts are unreachable from a Worker by definition.
// Scoring them produces a permanent false failure (e.g. openclaw's 403 on
// http://127.0.0.1:18789/health), so exclude them rather than grade them.
function isUnsweepableHost(healthUrl) {
  let host;
  try { host = new URL(healthUrl).hostname; } catch { return true; }
  // URL() keeps IPv6 literals bracketed; strip for comparison.
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const h = bare.toLowerCase().replace(/\.$/, ""); // trailing dot is the same name

  if (h === "localhost" || h.endsWith(".localhost")) return true;

  // IPv6: loopback, unique-local (fc00::/7), link-local (fe80::/10),
  // unspecified, and IPv4-mapped forms like ::ffff:127.0.0.1.
  if (h.includes(":")) {
    if (h === "::1" || h === "::") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isUnsweepableHost(`http://${mapped[1]}/`);
    return true; // any other raw IPv6 literal is not a registry endpoint
  }

  // A bare integer, hex, or octal host is an alternate encoding of an IPv4
  // address (http://2130706433/ === http://127.0.0.1/). No legitimate registry
  // endpoint is addressed this way, so refuse the whole class rather than
  // trying to decode each form.
  if (/^(0x[0-9a-f]+|\d+)$/.test(h)) return true;
  if (/^0\d/.test(h)) return true;

  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^0\./.test(h)) return true;
  return false;
}

function pickHealthUrl(tool) {
  // Prefer explicit health endpoint, else derive from first endpoint's host.
  if (!Array.isArray(tool.endpoints) || tool.endpoints.length === 0) return null;
  const explicit = tool.endpoints.find((e) => typeof e === "string" && e.endsWith("/health"));
  if (explicit) {
    try { new URL(explicit); return explicit; } catch { /* path-only — need a base */ }
  }
  const anyFullUrl = tool.endpoints.find((e) => { try { new URL(e); return true; } catch { return false; } });
  if (anyFullUrl) {
    try { const u = new URL(anyFullUrl); return `${u.origin}/health`; } catch { return null; }
  }
  return null;
}

async function getChittyChatRecommendations(env, context) {
  // Get recommendations specifically for ChittyChat integration
  return await getIntelligentRecommendations(env, context);
}

async function triggerRegistryScan(env) {
  // Trigger background registry scan
  return {
    id: "scan_" + Date.now(),
    estimatedCompletion: new Date(Date.now() + 300000).toISOString(), // 5 minutes
  };
}

async function cleanupDuplicates(env) {
  return {
    count: 0,
    backupLocation: "~/.chittyos/duplicates_backup",
    report: "No duplicates found",
  };
}

async function registerClaudeProject(env, claudeData) {
  // Register Claude MD project
  return true;
}

async function getGlobalClaudeConfig(env) {
  return `# Global ChittyOS Configuration

This is the global configuration for all ChittyOS projects.

## Universal Commands
- /chittycheck - System validation
- /registry - Access ChittyRegistry
- /health - System health
`;
}

async function getAvailableCommands(env) {
  return [
    { name: "chittycheck", description: "Run system validation" },
    { name: "registry", description: "Access universal registry" },
    { name: "health", description: "Check system health" },
  ];
}

// ============================================
// MCP REGISTRY v0.1
// ============================================

// Best-effort ceiling on KV-stored MCP server registrations. See the POST
// /v0.1/servers handler for the derivation and concurrency limits.
const MCP_REGISTRY_MAX_KV_SERVERS = 100;

/**
 * Returns the built-in MCP server catalog entries that are always published.
 *
 * These seed records are merged with KV-backed registrations before public MCP
 * registry and allowed-list responses are formatted.
 */
function getMcpServerSeed() {
  const now = "2026-03-03T00:00:00Z";
  return [
    {
      name: "cc.chitty/chittymcp",
      description: "ChittyOS MCP Gateway — MemoryCloude, credentials, Notion, Neon, ecosystem",
      version: "2.0.0",
      websiteUrl: "https://chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittymcp", source: "github" },
      remotes: [{ transportType: "streamable-http", url: "https://mcp.chitty.cc/mcp" }],
      _internal: true,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "cc.chitty/chittyevidence-search",
      description: "ChittyEvidence AI semantic search over case documents and evidence",
      version: "1.0.0",
      websiteUrl: "https://chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittyevidence", source: "github" },
      remotes: [{ transportType: "streamable-http", url: "https://autorag.mcp.cloudflare.com/mcp" }],
      _internal: true,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "cc.chitty/chittymac",
      description: "Apple-native data MCP — Contacts, Calendar, Notes, Reminders, Mail access",
      version: "1.0.0",
      websiteUrl: "https://chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittymac", source: "github" },
      packages: [{ registryName: "npm", name: "chittymac", version: "1.0.0" }],
      _internal: true,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "cc.chitty/neon",
      description: "Neon PostgreSQL management — database operations, branching, migrations",
      version: "1.0.0",
      websiteUrl: "https://neon.tech",
      repository: { url: "https://github.com/neondatabase/mcp-server-neon", source: "github" },
      packages: [{ registryName: "npm", name: "@neondatabase/mcp-server-neon", version: "latest" }],
      _internal: true,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "com.github/github-mcp-server",
      description: "GitHub integration — repos, issues, PRs, actions, code search",
      version: "1.0.0",
      websiteUrl: "https://github.com",
      repository: { url: "https://github.com/anthropics/github-mcp-server", source: "github" },
      packages: [{ registryName: "npm", name: "@anthropic-ai/github-mcp-server", version: "latest" }],
      _internal: false,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "com.notion/notion-mcp-server",
      description: "Notion workspace integration — pages, databases, search, comments",
      version: "1.0.0",
      websiteUrl: "https://notion.so",
      repository: { url: "https://github.com/makenotion/notion-mcp-server", source: "github" },
      packages: [{ registryName: "npm", name: "@notionhq/notion-mcp-server", version: "latest" }],
      _internal: false,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "com.stripe/stripe-agent-toolkit",
      description: "Stripe payments integration — customers, invoices, subscriptions, refunds",
      version: "1.0.0",
      websiteUrl: "https://stripe.com",
      repository: { url: "https://github.com/stripe/agent-toolkit", source: "github" },
      packages: [{ registryName: "npm", name: "@stripe/agent-toolkit", version: "latest" }],
      _internal: false,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "com.cloudflare/mcp-server-cloudflare",
      description: "Cloudflare developer platform — Workers, KV, R2, D1, Hyperdrive",
      version: "1.0.0",
      websiteUrl: "https://developers.cloudflare.com",
      repository: { url: "https://github.com/cloudflare/mcp-server-cloudflare", source: "github" },
      packages: [{ registryName: "npm", name: "@cloudflare/mcp-server-cloudflare", version: "latest" }],
      _internal: false,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "io.modelcontextprotocol/filesystem",
      description: "Local filesystem access — read, write, search, and manage files",
      version: "1.0.0",
      websiteUrl: "https://modelcontextprotocol.io",
      repository: { url: "https://github.com/modelcontextprotocol/servers", source: "github" },
      packages: [{ registryName: "npm", name: "@modelcontextprotocol/server-filesystem", version: "latest" }],
      _internal: false,
      _publishedAt: now,
      _updatedAt: now,
    },
    {
      name: "cc.chitty/chittyagent-ship",
      description: "Development wrap-up agent — preflight checks, AI brainstorm, context checkpoint, branch management",
      version: "1.0.0",
      websiteUrl: "https://ship.chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittyagent", source: "github" },
      remotes: [{ transportType: "streamable-http", url: "https://ship.chitty.cc/mcp" }],
      _internal: true,
      _publishedAt: "2026-03-16T18:30:00Z",
      _updatedAt: "2026-03-16T18:30:00Z",
    },
    {
      name: "cc.chitty/chittyagent-notes",
      description: "Apple Notes MCP agent — sync, search, RAG-powered semantic retrieval over notes",
      version: "1.0.0",
      websiteUrl: "https://notes.chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittyagent", source: "github" },
      remotes: [{ transportType: "streamable-http", url: "https://notes.chitty.cc/mcp" }],
      _internal: true,
      _publishedAt: "2026-03-16T18:30:00Z",
      _updatedAt: "2026-03-16T18:30:00Z",
    },
    {
      name: "cc.chitty/chittyagent-gam",
      description: "ChittyAgent GAM — Multi-account Google Workspace admin proxy via GAMADV-XTD3 tunnel. User, group, alias, org, and domain management across Google Workspace accounts.",
      version: "1.0.0",
      websiteUrl: "https://gam.agent.chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittyentity", source: "github" },
      remotes: [{ transportType: "streamable-http", url: "https://gam.agent.chitty.cc/agent/message" }],
      _internal: true,
      _publishedAt: "2026-04-06T00:00:00Z",
      _updatedAt: "2026-04-06T00:00:00Z",
    },
    {
      name: "cc.chitty/chittyagent-neon",
      description: "ChittyAgent Neon — Neon PostgreSQL API proxy for ubiquitous MCP access. Project listing, SQL execution, branch management, connection strings, and schema introspection.",
      version: "1.0.0",
      websiteUrl: "https://neon.agent.chitty.cc",
      repository: { url: "https://github.com/CHITTYOS/chittyentity", source: "github" },
      remotes: [{ transportType: "streamable-http", url: "https://neon.agent.chitty.cc/agent/message" }],
      _internal: true,
      _publishedAt: "2026-04-06T00:00:00Z",
      _updatedAt: "2026-04-06T00:00:00Z",
    },
  ];
}

async function getAllMcpServers(env) {
  const seed = getMcpServerSeed();
  const seedNames = new Set(seed.map((s) => s.name));

  // Merge with any KV-stored servers
  const kvList = await env.REGISTRY_STORE?.list({ prefix: "mcp-servers:" });
  if (kvList?.keys?.length) {
    const raws = await Promise.all(kvList.keys.map((key) => env.REGISTRY_STORE.get(key.name)));
    for (const raw of raws) {
      if (!raw) continue;
      try {
        const server = JSON.parse(raw);
        if (
          !server ||
          typeof server.name !== "string" ||
          typeof server.description !== "string" ||
          typeof server.version !== "string"
        ) {
          continue;
        }

        // Seed entries are canonical; avoid overriding them with custom variants.
        if (seedNames.has(server.name)) {
          continue;
        }

        if (!seed.find((s) => s.name === server.name && s.version === server.version)) {
          seed.push(server);
        }
      } catch (_) {
        // skip malformed entries
      }
    }
  }

  return seed;
}

function formatMcpRegistryEntry(serverDef) {
  const entry = {
    server: {
      $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: serverDef.name,
      description: serverDef.description,
      version: serverDef.version,
    },
    _meta: {
      "io.modelcontextprotocol.registry/official": {
        status: "active",
        publishedAt: serverDef._publishedAt || new Date().toISOString(),
        updatedAt: serverDef._updatedAt || new Date().toISOString(),
        isLatest: true,
      },
    },
  };

  if (serverDef.websiteUrl) entry.server.websiteUrl = serverDef.websiteUrl;
  if (serverDef.repository) entry.server.repository = serverDef.repository;
  if (serverDef.remotes) entry.server.remotes = serverDef.remotes;
  if (serverDef.packages) entry.server.packages = serverDef.packages;

  return entry;
}

function parseMcpServerPath(path) {
  // Paths like /v0.1/servers/cc.chitty/chittymcp/versions/latest
  // or /v0.1/servers/cc.chitty/chittymcp/versions/2.0.0
  const prefix = "/v0.1/servers/";
  if (!path.startsWith(prefix)) return null;

  const safeDecode = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };

  const rest = path.slice(prefix.length);
  // rest = "cc.chitty/chittymcp/versions/latest" or "cc.chitty/chittymcp"
  const versionsIdx = rest.indexOf("/versions/");
  if (versionsIdx === -1) {
    return { name: safeDecode(rest), version: null };
  }

  const name = safeDecode(rest.slice(0, versionsIdx));
  const version = safeDecode(rest.slice(versionsIdx + "/versions/".length));
  return { name, version };
}

function renderAllowedListHtml(servers) {
  const internal = servers.filter((s) => s._internal);
  const external = servers.filter((s) => !s._internal);

  const renderRow = (s) => {
    let install = "";
    if (s.remotes?.length) {
      install = `<code>${escapeHtml(s.remotes[0].url || "")}</code>`;
    } else if (s.packages?.length) {
      install = `<code>npx ${escapeHtml(s.packages[0].name || "")}</code>`;
    }
    return `<tr>
      <td><strong>${escapeHtml(s.name)}</strong></td>
      <td>${escapeHtml(s.description)}</td>
      <td>${install}</td>
    </tr>`;
  };

  const tableHead = `<thead><tr><th>Name</th><th>Description</th><th>Install / URL</th></tr></thead>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ChittyRegistry — Approved MCP Servers</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
    h1 { border-bottom: 2px solid #0066cc; padding-bottom: 0.5rem; }
    h2 { margin-top: 2rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { text-align: left; padding: 0.5rem 0.75rem; border-bottom: 1px solid #ddd; }
    th { background: #f5f5f5; }
    code { background: #f0f0f0; padding: 0.15rem 0.35rem; border-radius: 3px; font-size: 0.9em; }
    .meta { color: #666; font-size: 0.9em; margin-top: 2rem; }
  </style>
</head>
<body>
  <h1>ChittyRegistry — Approved MCP Servers</h1>
  <p>MCP servers approved for use in the ChittyOS ecosystem. Configure <code>https://registry.chitty.cc</code> as your MCP Registry URL.</p>

  <h2>Internal (ChittyOS)</h2>
  <table>${tableHead}<tbody>${internal.map(renderRow).join("")}</tbody></table>

  <h2>External (Vetted Third-Party)</h2>
  <table>${tableHead}<tbody>${external.map(renderRow).join("")}</tbody></table>

  <p class="meta">Served by ChittyRegistry v2.0.0 &middot; ${servers.length} servers &middot; ${new Date().toISOString()}</p>
</body>
</html>`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
