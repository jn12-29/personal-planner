import type { CommandError } from "../shared/model.ts";

export class PlannerError extends Error {
  status: number;
  details: CommandError;
  constructor(
    status: number,
    code: string,
    message: string,
    extra: Partial<CommandError> = {},
  ) {
    super(message);
    this.status = status;
    this.details = { code, message, ...extra };
  }
}

export function reject(
  code: string,
  message: string,
  extra?: Partial<CommandError>,
): never {
  throw new PlannerError(422, code, message, extra);
}

export function conflict(
  code: string,
  message: string,
  extra?: Partial<CommandError>,
): never {
  throw new PlannerError(409, code, message, extra);
}
