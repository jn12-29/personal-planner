import { Activity } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { productName } from "../../shared/model.ts";
import {
  networkDownloadBytes,
  networkUploadBytes,
} from "../../shared/network.ts";
import { request, requestResponse } from "../api.ts";

interface Measurements {
  latency: number;
  download: number;
  upload: number;
}

const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const megabitsPerSecond = (bytes: number, started: number) =>
  (bytes * 8) / (Math.max(performance.now() - started, 0.1) * 1_000);

async function measureNetwork(signal: AbortSignal): Promise<Measurements> {
  const options: RequestInit = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    redirect: "error",
  };
  const samples: number[] = [];
  for (let index = 0; index < 3; index++) {
    const started = performance.now();
    await request("/health", options);
    samples.push(performance.now() - started);
  }
  const latency = samples.sort((left, right) => left - right)[1];

  const downloadStarted = performance.now();
  const response = await requestResponse("/network/download", options);
  const received = await response.arrayBuffer();
  if (received.byteLength !== networkDownloadBytes)
    throw new Error("Invalid download size");
  const download = megabitsPerSecond(received.byteLength, downloadStarted);

  const data = new Uint8Array(received, 0, networkUploadBytes);
  const uploadStarted = performance.now();
  const uploaded = await requestResponse("/network/upload", {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
  if (uploaded.status !== 204) throw new Error("Invalid upload response");
  return {
    latency,
    download,
    upload: megabitsPerSecond(data.byteLength, uploadStarted),
  };
}

export function ServiceInfo({
  mode,
  version,
}: {
  mode: string;
  version: string;
}) {
  const [measurement, setMeasurement] = useState<
    Measurements | "running" | "failed"
  >();
  const active = useRef<AbortController>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function start() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setMeasurement("running");
    try {
      setMeasurement(await measureNetwork(controller.signal));
    } catch {
      if (!controller.signal.aborted) setMeasurement("failed");
    } finally {
      active.current = null;
    }
  }

  return (
    <section aria-labelledby="service-info-heading">
      <h2 id="service-info-heading">服务信息</h2>
      <div className="service-info-row">
        <p>
          {productName}{" "}
          <span className="muted">
            {version} · {mode === "development" ? "开发环境" : "生产环境"}
          </span>
        </p>
        <button
          className="button quiet"
          onClick={start}
          disabled={measurement === "running"}
          type="button"
        >
          <Activity size={15} aria-hidden="true" />
          {measurement === "running" ? "测速中…" : "网络测速"}
        </button>
      </div>
      <div role="status" aria-atomic="true">
        {measurement === "failed" && (
          <p className="field-error">测速未完成，请检查连接后重试。</p>
        )}
        {measurement && typeof measurement === "object" && (
          <dl className="network-readout" aria-label="到当前服务的网络测速结果">
            <div>
              <dt>延迟</dt>
              <dd>{format.format(measurement.latency)} ms</dd>
            </div>
            <div>
              <dt>下载</dt>
              <dd>{format.format(measurement.download)} Mbps</dd>
            </div>
            <div>
              <dt>上传</dt>
              <dd>{format.format(measurement.upload)} Mbps</dd>
            </div>
          </dl>
        )}
      </div>
    </section>
  );
}
