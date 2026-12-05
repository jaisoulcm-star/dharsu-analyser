import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "edge";

type RouteContext = { params: Promise<{ path: string[] }> };

function apiOrigin() {
  return (process.env.SENTINEL_API_INTERNAL_URL ?? "http://localhost:4000").replace(/\/$/, "");
}

function requestHeaders(request: NextRequest) {
  const headers = new Headers();
  for (const header of ["accept", "authorization", "content-type", "cookie", "x-api-key", "x-sentinel-role", "x-sentinel-actor"] as const) {
    const value = request.headers.get(header);
    if (value) headers.set(header, value);
  }
  return headers;
}

async function proxy(request: NextRequest, { params }: RouteContext) {
  const { path } = await params;
  const target = new URL(`/api/${path.map(encodeURIComponent).join("/")}`, apiOrigin());
  target.search = request.nextUrl.search;
  const hasBody = !["GET", "HEAD"].includes(request.method);
  const timeoutMs = path[0] === "evals" ? 125_000 : 15_000;
  try {
    const response = await fetch(target, {
      method: request.method,
      headers: requestHeaders(request),
      body: hasBody ? await request.arrayBuffer() : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs)
    });
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("connection");
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    return Response.json(
      { error: "Control-plane API unreachable", detail: error instanceof Error ? error.message : "Proxy fetch failed" },
      { status: 503 }
    );
  }
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
export const OPTIONS = proxy;
export const HEAD = proxy;
