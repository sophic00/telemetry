import { checkDashboardAccess, requireBearerToken } from "./auth.ts";
import { handleIngest } from "./ingest.ts";
import {
  getAgents,
  getModels,
  getProjects,
  getSessions,
  getSummary,
  getTools,
  parseStatsFilter,
} from "./stats.ts";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      if (pathname === "/api/health" && request.method === "GET") {
        return Response.json({ ok: true, service: "telemetry" });
      }

      if (pathname === "/api/ingest") {
        if (request.method !== "POST") {
          return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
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
        return res;
      }

      if (pathname.startsWith("/api/stats/")) {
        if (request.method !== "GET") {
          return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
        }
        const dashboardToken = Reflect.get(env, "DASHBOARD_TOKEN");
        const dashAuthErr = await checkDashboardAccess(
          request,
          typeof dashboardToken === "string" ? dashboardToken : undefined,
        );
        if (dashAuthErr) return dashAuthErr;

        const filter = parseStatsFilter(url);

        if (pathname === "/api/stats/summary") {
          return Response.json(await getSummary(env.DB, filter));
        }
        if (pathname === "/api/stats/agents") {
          return Response.json({ filter, agents: await getAgents(env.DB, filter) });
        }
        if (pathname === "/api/stats/projects") {
          return Response.json({ filter, projects: await getProjects(env.DB, filter) });
        }
        if (pathname === "/api/stats/models") {
          return Response.json({ filter, models: await getModels(env.DB, filter) });
        }
        if (pathname === "/api/stats/tools") {
          const data = await getTools(env.DB, filter);
          return Response.json({ filter, ...data });
        }
        if (pathname === "/api/stats/sessions") {
          const limit = Number(url.searchParams.get("limit") ?? "30");
          return Response.json({
            filter,
            sessions: await getSessions(env.DB, filter, Number.isFinite(limit) ? limit : 30),
          });
        }
        return Response.json({ ok: false, error: "Not found" }, { status: 404 });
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
      return Response.json({ ok: false, error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
