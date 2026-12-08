import type { CommandError } from "../shared/model.ts";

export class RequestError extends Error {
  readonly status: number;
  readonly info: CommandError;
  constructor(status: number, info: CommandError) {
    super(info.message);
    this.status = status;
    this.info = info;
  }
}

export async function requestResponse(
  path: string,
  options?: RequestInit,
): Promise<Response> {
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch("/api" + path, {
    ...options,
    cache: "no-store",
    signal: options?.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout,
  });
  if (response.ok) return response;
  let info: CommandError;
  try {
    info = await response.json();
  } catch {
    info = {
      code: response.status === 403 ? "FORBIDDEN" : "HTTP_ERROR",
      message: "请求未能完成。",
    };
  }
  throw new RequestError(response.status, info);
}

export async function request<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  return (await requestResponse(path, options)).json();
}

export function post<T>(path: string, data: unknown) {
  return request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}
