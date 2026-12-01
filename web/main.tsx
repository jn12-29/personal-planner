import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import "./styles.css";

createRoot(document.getElementById("root")!).render(<App />);

if (location.protocol === "https:" && "serviceWorker" in navigator) {
  const assets = [
    ...document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>(
      "script[type=module], link[rel=stylesheet], link[rel=modulepreload]",
    ),
  ].map((node) => (node instanceof HTMLScriptElement ? node.src : node.href));
  void navigator.serviceWorker
    .register("/sw.js")
    .then(async () => {
      const ready = await navigator.serviceWorker.ready;
      ready.active?.postMessage({ type: "cache-shell", assets });
    })
    .catch(() => {});
}
