import { API_SECURITY_HEADERS, checkDashboardAccess, requireBearerToken } from "./auth.ts";
import { handleIngest } from "./ingest.ts";
import {
  getAgents,
  getDashboard,
  getDataVersion,
  getModels,
  getProjects,
  getSessions,
  getSummary,
  getTools,
  parseStatsFilter,
  type StatsFilter,
} from "./stats.ts";

const D1_LIMIT_ERROR_RE = /free tier|exceeded.*limit|code:\s*7500/i;

function withApiHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(API_SECURITY_HEADERS)) {
    if (k === "Cache-Control" && headers.has("Cache-Control")) continue;
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function cachedStatsJson(
  env: Env,
  ctx: ExecutionContext,
  pathname: string,
  filter: StatsFilter,
  extraKey: string,
  compute: () => Promise<unknown>,
): Promise<Response> {
  const version = await getDataVersion(env.DB);
  const cacheUrl =
    `https://telemetry-cache.internal${pathname}` +
    `?range=${encodeURIComponent(filter.range)}` +
    `&start=${encodeURIComponent(filter.startDate ?? "")}` +
    `&end=${encodeURIComponent(filter.endDate ?? "")}` +
    `&project=${encodeURIComponent(filter.project ?? "")}` +
    `&agent=${encodeURIComponent(filter.agent ?? "")}` +
    `${extraKey}&schema=2&v=${version}`;
  const cacheReq = new Request(cacheUrl, { method: "GET" });

  try {
    const hit = await caches.default.match(cacheReq);
    if (hit) {
      const body = await hit.text();
      return withApiHeaders(
        new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "private, max-age=15",
            "X-Cache": "HIT",
          },
        }),
      );
    }
  } catch {
    // Proceed without cache if Cache API is unavailable.
  }

  const data = await compute();
  const json = JSON.stringify(data);

  try {
    const cacheRes = new Response(json, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    });
    ctx.waitUntil(caches.default.put(cacheReq, cacheRes).catch(() => {}));
  } catch {
  }

  return withApiHeaders(
    new Response(json, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, max-age=15",
        "X-Cache": "MISS",
      },
    }),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      if (pathname === "/api/health" && request.method === "GET") {
        return withApiHeaders(Response.json({ ok: true, service: "telemetry" }));
      }

      if (pathname === "/api/ingest") {
        if (request.method !== "POST") {
          return withApiHeaders(Response.json({ ok: false, error: "Method not allowed" }, { status: 405 }));
        }
        const authErr = await requireBearerToken(request, env.INGEST_TOKEN);
        if (authErr) return authErr;

        const res = await handleIngest(request, env.DB);
        console.log(
          JSON.stringify({
            message: "ingest handled",
            status: res.status,
            path: pathname,
          }),
        );
        return withApiHeaders(res);
      }

      if (pathname.startsWith("/api/stats/")) {
        if (request.method !== "GET") {
          return withApiHeaders(Response.json({ ok: false, error: "Method not allowed" }, { status: 405 }));
        }
        const dashboardToken = Reflect.get(env, "DASHBOARD_TOKEN");
        const dashAuthErr = await checkDashboardAccess(
          request,
          typeof dashboardToken === "string" ? dashboardToken : undefined,
        );
        if (dashAuthErr) return dashAuthErr;

        const filter = parseStatsFilter(url);

        if (pathname === "/api/stats/dashboard") {
          return await cachedStatsJson(env, ctx, pathname, filter, "", () => getDashboard(env.DB, filter));
        }
        if (pathname === "/api/stats/summary") {
          return await cachedStatsJson(env, ctx, pathname, filter, "", () => getSummary(env.DB, filter));
        }
        if (pathname === "/api/stats/agents") {
          return await cachedStatsJson(env, ctx, pathname, filter, "", async () => ({
            filter,
            agents: await getAgents(env.DB, filter),
          }));
        }
        if (pathname === "/api/stats/projects") {
          return await cachedStatsJson(env, ctx, pathname, filter, "", async () => ({
            filter,
            projects: await getProjects(env.DB, filter),
          }));
        }
        if (pathname === "/api/stats/models") {
          return await cachedStatsJson(env, ctx, pathname, filter, "", async () => ({
            filter,
            models: await getModels(env.DB, filter),
          }));
        }
        if (pathname === "/api/stats/tools") {
          return await cachedStatsJson(env, ctx, pathname, filter, "", async () => ({
            filter,
            ...(await getTools(env.DB, filter)),
          }));
        }
        if (pathname === "/api/stats/sessions") {
          const rawLimit = Number(url.searchParams.get("limit") ?? "30");
          const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.round(rawLimit))) : 30;
          return await cachedStatsJson(env, ctx, pathname, filter, `&limit=${limit}`, async () => ({
            filter,
            sessions: await getSessions(env.DB, filter, limit),
          }));
        }
        return withApiHeaders(Response.json({ ok: false, error: "Not found" }, { status: 404 }));
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path: pathname,
          method: request.method,
          error: msg,
        }),
      );
      if (D1_LIMIT_ERROR_RE.test(msg)) {
        return withApiHeaders(
          Response.json(
            { ok: false, error: "D1 daily limit exceeded" },
            { status: 429, headers: { "Retry-After": "1800" } },
          ),
        );
      }
      return withApiHeaders(Response.json({ ok: false, error: "Internal server error" }, { status: 500 }));
    }
  },
} satisfies ExportedHandler<Env>;
