// OpenAPI 3 description built from the routes Fastify actually registers, so it cannot drift from the code.
// Every /api/... route is also reachable as /api/v1/... (the stable prefix; see rewriteUrl in app.ts).
export interface RouteInfo { method: string; url: string }

const METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);

export function buildSpec(routes: RouteInfo[], publicRoutes: Set<string>, version: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    if (!METHODS.has(r.method) || !r.url.startsWith("/api/")) continue;
    const params = [...r.url.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    const path = "/api/v1" + r.url.slice(4).replace(/:(\w+)/g, "{$1}").replace(/\/\*$/, "/{path}");
    (paths[path] ??= {})[r.method.toLowerCase()] = {
      tags: [r.url.split("/")[2] ?? "api"],
      operationId: (r.method + r.url).replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, ""),
      parameters: params.length ? params : undefined,
      security: publicRoutes.has(r.url) ? [] : [{ bearer: [] }],
      responses: { "200": { description: "OK" }, "401": { description: "Missing or invalid token" }, "403": { description: "Not allowed for this token or profile" } },
    };
  }
  return {
    openapi: "3.0.3",
    info: { title: "Nerdflix API", version, description: "Generated from the server's routes. Send `Authorization: Bearer <token>` (admin token or a paired device token); admin tokens may add `X-Profile: <id>` to act as another profile. Request and response bodies are JSON unless noted; see the web client (`web/api.js`) for usage." },
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    security: [{ bearer: [] }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
  };
}
