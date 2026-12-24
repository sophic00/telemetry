const encoder = new TextEncoder();

export const API_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Robots-Tag": "noindex",
  Vary: "Authorization",
} as const;

export async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export async function requireBearerToken(
  request: Request,
  expectedToken: string | undefined,
): Promise<Response | null> {
  if (!expectedToken) {
    return Response.json(
      { ok: false, error: "Ingest token is not configured on Worker" },
      { status: 503, headers: API_SECURITY_HEADERS },
    );
  }
  const provided = extractBearerToken(request);
  if (!provided) {
    return Response.json(
      { ok: false, error: "Missing Bearer token" },
      { status: 401, headers: API_SECURITY_HEADERS },
    );
  }
  const valid = await timingSafeTokenEqual(provided, expectedToken);
  if (!valid) {
    return Response.json(
      { ok: false, error: "Invalid Bearer token" },
      { status: 401, headers: API_SECURITY_HEADERS },
    );
  }
  return null;
}

export async function checkDashboardAccess(
  request: Request,
  dashboardToken: string | undefined,
): Promise<Response | null> {
  if (!dashboardToken) {
    return Response.json(
      { ok: false, error: "Dashboard token is not configured on Worker" },
      { status: 503, headers: API_SECURITY_HEADERS },
    );
  }
  const bearer = extractBearerToken(request);
  if (bearer && (await timingSafeTokenEqual(bearer, dashboardToken))) {
    return null;
  }
  return Response.json(
    { ok: false, error: "Unauthorized" },
    { status: 401, headers: API_SECURITY_HEADERS },
  );
}
