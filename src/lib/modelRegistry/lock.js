/** Process-local single-flight guard shared by API and scheduler callers. */
export function createSingletonLock() {
  let locked = false;
  return {
    acquire() {
      if (locked) return false;
      locked = true;
      return true;
    },
    release() { locked = false; },
    get locked() { return locked; },
  };
}

/** Exclusive data-directory lock shared by app processes on the same host. */
export function createRegistryFileLock(lockDirectory = null) {
  let local = false;
  let lockHandle = null;
  let lockPath = null;
  let token = null;
  return {
    async acquire() {
      if (local) return false;
      local = true;
      try {
        const [{ open, readFile, unlink, stat }, path, os] = await Promise.all([
          import("node:fs/promises"), import("node:path"), import("node:os"),
        ]);
        const { randomUUID } = await import("node:crypto");
        const { mkdir } = await import("node:fs/promises");
        const directory = lockDirectory || (await import("@/lib/dataDir")).DATA_DIR;
        await mkdir(directory, { recursive: true });
        lockPath = path.join(directory, "model-sync.lock");
        token = randomUUID();
        try {
          lockHandle = await open(lockPath, "wx", 0o600);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          let owner = null;
          try { owner = JSON.parse(await readFile(lockPath, "utf8")); } catch { /* incomplete lock write */ }
          if (!owner) {
            const ageMs = Date.now() - (await stat(lockPath).then((info) => info.mtimeMs).catch(() => Date.now()));
            if (ageMs < 60_000) { local = false; return false; }
          }
          const sameHost = owner?.hostname === os.hostname();
          let alive = false;
          if (sameHost && Number.isInteger(owner?.pid)) {
            try { process.kill(owner.pid, 0); alive = true; } catch (probe) { alive = probe.code === "EPERM"; }
          }
          if (alive || (owner && !sameHost && Number(owner.expiresAt) > Date.now())) {
            local = false;
            return false;
          }
          await unlink(lockPath).catch(() => {});
          lockHandle = await open(lockPath, "wx", 0o600);
        }
        await lockHandle.writeFile(JSON.stringify({ pid: process.pid, hostname: os.hostname(), token, expiresAt: Date.now() + 60 * 60 * 1000 }));
        return true;
      } catch (error) {
        local = false;
        throw error;
      }
    },
    async release() {
      if (!local) return;
      local = false;
      try {
        await lockHandle?.close();
        const { readFile, unlink } = await import("node:fs/promises");
        const owner = JSON.parse(await readFile(lockPath, "utf8"));
        if (owner?.token === token) await unlink(lockPath);
      } catch { /* lock is either gone or owned by a newer process */ }
      lockHandle = null;
      lockPath = null;
      token = null;
    },
  };
}
