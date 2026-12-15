import { createRegistryFileLock } from "../../src/lib/modelRegistry/lock.js";

const lock = createRegistryFileLock(process.argv[2]);
const acquired = await lock.acquire();
console.log(acquired ? "ACQUIRED" : "BUSY");
if (acquired) await lock.release();
