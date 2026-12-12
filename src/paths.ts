import { homedir } from "node:os";
import { join } from "node:path";

// Leaf module: path constants only. log.ts reads JOB_ROOT at module init, so
// this file must never import a module that itself imports logging.
export const JOB_ROOT = join(homedir(), ".pi", "agent", "pi-minion");
