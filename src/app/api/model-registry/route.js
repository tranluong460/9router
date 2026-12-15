import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";
import { getClientIp } from "@/lib/auth/loginLimiter";
import { getCodexCatalog, syncCodexModels, updateCodexSyncConfig } from "@/lib/modelRegistry/codexSync.js";

const lastMutationByIp = new Map();

async function isDashboardAuthorized() {
  const settings = await getSettings();
  if (settings.requireLogin === false) return true;
  const cookieStore = await cookies();
  return verifyDashboardAuthToken(cookieStore.get("auth_token")?.value);
}

function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

function isMutationRateLimited(request, cooldownMs = 2000) {
  const now = Date.now();
  const ip = getClientIp(request);
  const last = lastMutationByIp.get(ip) || 0;
  if (now - last < cooldownMs) return true;
  lastMutationByIp.set(ip, now);
  if (lastMutationByIp.size > 1000) {
    for (const [key, value] of lastMutationByIp) if (now - value > 60_000) lastMutationByIp.delete(key);
  }
  return false;
}

export async function GET() {
  if (!(await isDashboardAuthorized())) return unauthorized();
  return NextResponse.json(await getCodexCatalog(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request) {
  if (!(await isDashboardAuthorized())) return unauthorized();
  if (isMutationRateLimited(request)) return NextResponse.json({ error: "Sync request rate limited" }, { status: 429, headers: { "Retry-After": "2" } });
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  let body = {};
  try { body = await request.json(); } catch { /* empty body means sync all accounts */ }
  if (body.connectionId !== undefined && (typeof body.connectionId !== "string" || body.connectionId.length > 200)) {
    return NextResponse.json({ error: "connectionId must be a valid string" }, { status: 400 });
  }
  const result = await syncCodexModels({ reason: body.connectionId ? "manual-account" : "manual", connectionId: body.connectionId || null });
  return NextResponse.json(result, { status: result.error ? 502 : 200 });
}

export async function PATCH(request) {
  if (!(await isDashboardAuthorized())) return unauthorized();
  if (isMutationRateLimited(request, 1000)) return NextResponse.json({ error: "Settings request rate limited" }, { status: 429, headers: { "Retry-After": "1" } });
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  try {
    const body = await request.json();
    if (body?.autoSync !== undefined && typeof body.autoSync !== "boolean") {
      return NextResponse.json({ error: "autoSync must be boolean" }, { status: 400 });
    }
    const catalog = await updateCodexSyncConfig(body || {});
    return NextResponse.json(catalog);
  } catch (error) {
    return NextResponse.json({ error: error.message || "Invalid sync settings" }, { status: 400 });
  }
}
