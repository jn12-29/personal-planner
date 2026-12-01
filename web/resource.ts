import { useCallback, useEffect, useState } from "react";
import { request } from "./api.ts";

export function useResource<T>(path: string | null, revision = 0, delay = 0) {
  const [result, setResult] = useState<{
    path: string;
    data?: T;
    error?: string;
  }>();
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const retryRequest = useCallback(() => setRetry((value) => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const spinner = window.setTimeout(() => setLoading(true), 150);
    const timer = window.setTimeout(async () => {
      try {
        const data = await request<T>(path, { signal: controller.signal });
        if (!controller.signal.aborted) setResult({ path, data });
      } catch (error) {
        if (!controller.signal.aborted)
          setResult((previous) => ({
            path,
            error: (error as Error).message,
            data: previous?.path === path ? previous.data : undefined,
          }));
      } finally {
        clearTimeout(spinner);
        if (!controller.signal.aborted) setLoading(false);
      }
    }, delay);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(spinner);
    };
  }, [path, revision, delay, retry]);
  return {
    data: result?.path === path ? result?.data : undefined,
    error: result?.path === path ? result?.error : undefined,
    loading,
    retry: retryRequest,
  };
}
