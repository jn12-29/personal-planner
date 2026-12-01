import { join } from "node:path";
import { databaseFile, development, loadProduction } from "./config.js";
import { openDatabase } from "./db.ts";
import { serve } from "./http.js";
import { backupDatabase, restoreDatabase } from "./backup.ts";
import { exportJson, exportMarkdown } from "./export.ts";
import { doctor } from "./doctor.ts";

process.umask(0o077);

const [command, ...args] = process.argv.slice(2);
const preserveSchema = command === "restore" && args[0] === "--preserve-schema";
if (preserveSchema) args.shift();

try {
  if (command === "dev" && args.length === 0) {
    await serve(development, { dev: true });
  } else if (command === "serve" && args.length <= 1) {
    await serve(loadProduction(args[0]));
  } else if (command === "backup" && args.length <= 1) {
    const result = await backupDatabase(loadProduction(args[0]), "manual");
    console.log("Snapshot written to " + result.path);
    if (result.lastError) console.error(result.lastError);
  } else if (command === "restore" && args.length >= 1 && args.length <= 2) {
    const result = await restoreDatabase(loadProduction(args[1]), args[0], {
      preserveSchema,
    });
    console.log("Database restored to " + result.path);
    if (result.previousPath)
      console.log("Previous database kept at " + result.previousPath);
  } else if (
    command === "export" &&
    args.length <= 2 &&
    ["json", "markdown"].includes(args[0])
  ) {
    const config = loadProduction(args[1]);
    const db = openDatabase(join(config.dataDir, databaseFile), true);
    try {
      process.stdout.write(
        args[0] === "json" ? exportJson(db) : exportMarkdown(db),
      );
    } finally {
      db.close();
    }
  } else if (command === "doctor" && args.length <= 1) {
    if (!(await doctor(loadProduction(args[0])))) process.exitCode = 1;
  } else {
    throw new Error(
      "Usage: node server/cli.js dev | {serve,backup,doctor} [CONFIG] | restore [--preserve-schema] SNAPSHOT [CONFIG] | export {json,markdown} [CONFIG]",
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
