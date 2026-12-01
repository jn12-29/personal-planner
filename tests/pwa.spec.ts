import { chromium, expect, test } from "@playwright/test";
import { serve } from "../server/http.js";
import { certificate } from "./tls.ts";
import { freePort, temporary } from "./helpers.ts";

test("A17 — HTTPS shell cold offline, capture, reconnect and no API cache", async ({}, info) => {
  test.skip(
    info.project.name !== "chromium",
    "Pinned ephemeral HTTPS fixture in Chromium.",
  );
  const storage = await temporary();
  const tls = await certificate(storage.directory);
  const host = await serve(
    {
      ...storage,
      tls,
      bind: "127.0.0.1",
      port: await freePort(),
      allowedIps: ["127.0.0.1"],
      hostnames: [],
    },
    {
      assetDir: process.env.PLANNER_TEST_ASSETS,
      autoBackup: false,
      signals: false,
    },
  );
  const browser = await chromium.launch({
    args: ["--ignore-certificate-errors-spki-list=" + tls.spki],
  });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(host.origin);
    await expect(page.getByRole("heading", { name: "我的规划" })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const cache = await caches.open("xu-private-shell-v1");
          return (
            !!navigator.serviceWorker.controller &&
            !!(await cache.match("/")) &&
            (await cache.keys()).some((request) =>
              request.url.includes("/assets/"),
            )
          );
        }),
      )
      .toBeTruthy();
    expect(
      await page.evaluate(async () =>
        (await (await caches.open("xu-private-shell-v1")).keys()).some(
          (request) => request.url.includes("/api/"),
        ),
      ),
    ).toBeFalsy();

    await context.setOffline(true);
    await page.reload();
    await expect(
      page.getByText("暂时无法连接。未同步的修改已保存在此设备。"),
    ).toBeVisible();
    const capture = page.getByRole("textbox", { name: "快速记录" });
    await capture.fill("HTTPS 冷启动的离线记录");
    await capture.press("Enter");
    await expect(capture).toHaveValue("");
    await context.setOffline(false);
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const response = await fetch(
            "/api/search?type=record&q=" + encodeURIComponent("冷启动"),
          );
          return (await response.json()).records.total;
        }),
      )
      .toBe(1);
    await context.close();
  } finally {
    await browser.close();
    await host.stop();
    await storage.dispose();
  }
});
