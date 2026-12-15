import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { killAppProcesses, spawnUpdaterAndExit } from "@/lib/appUpdater";

export async function POST() {
  // Git/PM2 deployments must be updated through their repository deployment
  // workflow. The bundled updater installs the public npm package globally and
  // would replace this custom checkout with upstream 9Router.
  if (fs.existsSync(path.join(process.cwd(), ".git"))) {
    return NextResponse.json(
      { success: false, message: "This Git-managed installation must be updated from its repository deployment workflow." },
      { status: 409 }
    );
  }

  if (process.env.NODE_ENV !== "production") {
    return NextResponse.json(
      { success: false, message: "Update is only available in production build (9router CLI)" },
      { status: 403 }
    );
  }

  try {
    // Kill sibling processes (cloudflared, MITM, stray next-server) to release file locks on Windows
    await killAppProcesses();
  } catch { /* best effort */ }

  // Schedule detached updater then exit current server process
  spawnUpdaterAndExit();

  return NextResponse.json({ success: true, message: "Updater started. This app will exit shortly." });
}
