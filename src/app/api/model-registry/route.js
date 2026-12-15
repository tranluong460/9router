import { NextResponse } from "next/server";
import { getCodexCatalog, syncCodexModels, updateCodexSyncConfig } from "@/lib/modelRegistry/codexSync.js";

export async function GET() {
  return NextResponse.json(await getCodexCatalog(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch { /* empty body means sync all accounts */ }
  if (body.connectionId !== undefined && (typeof body.connectionId !== "string" || body.connectionId.length > 200)) {
    return NextResponse.json({ error: "connectionId must be a valid string" }, { status: 400 });
  }
  const result = await syncCodexModels({ reason: body.connectionId ? "manual-account" : "manual", connectionId: body.connectionId || null });
  return NextResponse.json(result, { status: result.error ? 502 : 200 });
}

export async function PATCH(request) {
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
