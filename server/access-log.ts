import {
  createWriteStream,
  mkdirSync,
  readdirSync,
  unlinkSync,
  type WriteStream,
} from "node:fs";
import { join } from "node:path";
import { addDays } from "../shared/dates.ts";

export function accessLog(directory: string) {
  const logs = join(directory, "Logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  let day = "";
  let output: WriteStream | undefined;

  function write(entry: {
    at: string;
    address?: string;
    status: number;
    method: string;
    command?: string;
  }) {
    const nextDay = entry.at.slice(0, 10);
    if (day !== nextDay) {
      output?.end();
      day = nextDay;
      output = createWriteStream(join(logs, "access-" + day + ".jsonl"), {
        flags: "a",
        mode: 0o600,
      });
      output.on("error", (error: NodeJS.ErrnoException) =>
        console.error("Access log failed:", error.code),
      );
      const cutoff = addDays(day, -13);
      for (const file of readdirSync(logs)) {
        if (
          /^access-\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) &&
          file.slice(7, 17) < cutoff
        ) {
          try {
            unlinkSync(join(logs, file));
          } catch (error) {
            console.error(
              "Access log rotation failed:",
              (error as NodeJS.ErrnoException).code,
            );
          }
        }
      }
    }
    output?.write(JSON.stringify(entry) + "\n");
  }

  return {
    write,
    close: () =>
      new Promise<void>((resolve) =>
        output ? output.end(resolve) : resolve(),
      ),
  };
}
