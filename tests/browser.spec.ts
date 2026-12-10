import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  expect,
  test as base,
  type Locator,
  type Page,
} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { serve } from "../server/http.js";
import { openDatabase } from "../server/db.ts";
import {
  agentRequest,
  freePort,
  performanceBudgetMs,
  scenario,
  temporary,
} from "./helpers.ts";
import { seed } from "./fixture.ts";
import { addDays, addMonths, todayIn } from "../shared/dates.ts";

const test = base.extend<{
  host: { origin: string; dataDir: string };
  large: boolean;
  agentEnabled: boolean;
}>({
  large: [false, { option: true }],
  agentEnabled: [false, { option: true }],
  host: async ({ large, agentEnabled, context }, use) => {
    const storage = await temporary();
    const port = await freePort();
    if (large) {
      await mkdir(storage.dataDir);
      const db = openDatabase(join(storage.dataDir, "planner.sqlite"));
      seed(db, 5_000, 1_000, 10_000);
      db.close();
    }
    const server = await serve(
      {
        ...storage,
        bind: "127.0.0.1",
        port,
        allowedIps: ["127.0.0.1"],
        hostnames: [],
        agentEnabled,
      },
      {
        autoBackup: false,
        signals: false,
        assetDir: process.env.PLANNER_TEST_ASSETS,
      },
    );
    try {
      await use({ origin: server.origin, dataDir: storage.dataDir });
    } finally {
      // Close the client's polling and request connections before the HTTP listener.
      try {
        await context.close();
      } finally {
        await server.stop();
        await storage.dispose();
      }
    }
  },
});

async function ready(page: Page, origin: string) {
  await page.goto(origin);
  await expect(page.getByRole("heading", { name: "我的规划" })).toBeVisible();
  await expect
    .poll(async () =>
      (await page.request.get(origin + "/api/bootstrap"))
        .json()
        .then((value) => value.settings.timezone),
    )
    .toBeTruthy();
}

const row = (page: Page, title: string) =>
  page
    .locator("[data-row]")
    .filter({ has: page.getByRole("button", { name: title, exact: true }) });
const nav = (page: Page, name: string) =>
  page
    .getByRole("navigation")
    .getByRole("button", { name, exact: true })
    .filter({ visible: true });
const journalPending = (page: Page) =>
  page
    .getByRole("group", { name: "随想记视图" })
    .getByRole("button", { name: "待整理", exact: true });
async function dragPointer(
  page: Page,
  from: Locator,
  to: Locator,
  touch: boolean,
  targetY?: number,
) {
  await from.scrollIntoViewIfNeeded();
  await from.evaluate((element) =>
    element.scrollIntoView({ block: "center", inline: "center" }),
  );
  const source = (await from.boundingBox())!;
  const start = {
    x: source.x + source.width / 2,
    y: source.y + source.height / 2,
  };
  const touchPointer = (type: string, point: typeof start) =>
    page.evaluate(
      ({ type, point }) => {
        const receiver =
          type === "pointerdown"
            ? document.elementFromPoint(point.x, point.y)!
            : window;
        receiver.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 21,
            pointerType: "touch",
            isPrimary: true,
            button: 0,
            clientX: point.x,
            clientY: point.y,
          }),
        );
      },
      { type, point },
    );
  if (touch) await touchPointer("pointerdown", start);
  else {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
  }
  const move = (point: typeof start) =>
    touch
      ? touchPointer("pointermove", point)
      : page.mouse.move(point.x, point.y, { steps: 6 });
  await move({ ...start, x: start.x - 8 });
  const destination = async () => {
    const box = (await to.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + (targetY ?? box.height / 2) };
  };
  const initial = await destination();
  const height = page.viewportSize()!.height;
  if (initial.y < 60 || initial.y > height - 60) {
    await move({ x: initial.x, y: initial.y < 60 ? 22 : height - 22 });
    await expect
      .poll(async () => {
        const { y } = await destination();
        return y >= 60 && y <= height - 60;
      })
      .toBe(true);
  }
  const end = await destination();
  await move(end);
  if (touch) await touchPointer("pointerup", end);
  else await page.mouse.up();
}
const activateControl = (target: Locator) =>
  test.info().project.use.hasTouch ? target.tap() : target.click();

const createFromCapture = (page: Page) =>
  activateControl(
    page
      .locator(".capture-alternatives")
      .getByRole("button", { name: "新建事项", exact: true }),
  );

async function capture(page: Page, title: string, name = "快速记录") {
  const input = page.getByRole("textbox", { name, exact: true });
  await input.fill(title);
  if (name === "快速记录") await createFromCapture(page);
  else await input.press("Enter");
}
async function detail(page: Page, title: string, itemRow = row(page, title)) {
  const direct = itemRow.getByRole("button", {
    name: "查看 " + title + " 详情",
  });
  if (await direct.isVisible()) await activateControl(direct);
  else {
    await activateControl(itemRow.locator("summary").first());
    await activateControl(
      itemRow.getByRole("button", { name: "查看详情", exact: true }),
    );
  }
  await expect(
    page.getByRole("complementary", { name: "事项详情" }),
  ).toBeVisible();
}

test.describe("Personal Agent", () => {
  test.use({ agentEnabled: true });

  test("AG04 — automatic organization appears in the browser and a person can undo it", async ({
    page,
    host,
    isMobile,
  }, testInfo) => {
    const activate = (target: Locator) =>
      isMobile ? target.tap() : target.click();
    await ready(page, host.origin);
    await capture(page, "想想周末安排");
    await activate(nav(page, "随想记"));
    await activate(journalPending(page));
    await expect(row(page, "想想周末安排")).toBeVisible();
    const snapshot = async () =>
      (await page.request.get(host.origin + "/api/bootstrap")).json();
    await expect.poll(async () => (await snapshot()).items.length).toBe(1);
    const before = await snapshot();
    const item = before.items[0];
    const batch = {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: before.epoch,
      baseRevision: before.revision,
      payload: {
        kind: "agentBatch",
        summary: "整理周末安排",
        actions: [
          { kind: "move", id: item.id, attention: "next" },
          {
            kind: "update",
            id: item.id,
            fields: { title: "列出周末计划" },
            base: { title: item.title },
          },
        ],
      },
    };
    expect(await agentRequest(host.dataDir, "/preview", batch)).toMatchObject({
      status: 200,
      data: { preview: true, undoId: null },
    });
    await expect(row(page, "想想周末安排")).toBeVisible();
    expect(await agentRequest(host.dataDir, "/apply", batch)).toMatchObject({
      status: 200,
      data: { preview: false, undoId: batch.commandId },
    });
    await expect(row(page, "想想周末安排")).toHaveCount(0);
    await activateControl(nav(page, "规划"));
    await expect(row(page, "列出周末计划")).toBeVisible();
    await activateControl(nav(page, "历史"));
    await activateControl(page.getByRole("button", { name: "Agent 活动" }));
    await expect(
      page.getByRole("heading", { name: "整理周末安排" }),
    ).toBeVisible();
    await activateControl(page.getByText("涉及 1 项", { exact: true }));
    await expect(page.getByText("列出周末计划", { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("agent-activity.png") });
    await activateControl(page.getByRole("button", { name: "撤销这批修改" }));
    await expect(
      page.locator(".agent-activity").getByText("已撤销", { exact: true }),
    ).toBeVisible();
    await activate(nav(page, "随想记"));
    await activate(journalPending(page));
    await expect(row(page, "想想周末安排")).toBeVisible();
    await page.reload();
    await expect(row(page, "想想周末安排")).toBeVisible();
  });
});

test("A01–A05 A14 A20 — capture, IME, notes, edit, search, complete, undo, redo and history", async ({
  page,
  host,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await ready(page, host.origin);
  await expect(page.locator("[data-row]")).toHaveCount(0);
  const input = page.getByRole("textbox", { name: "快速记录" });
  await input.fill("中文 IME");
  await input.dispatchEvent("keydown", {
    key: "Enter",
    code: "Enter",
    isComposing: true,
  });
  await expect(input).toHaveValue("中文 IME");
  await input.press("Shift+Enter");
  await input.type("note across lines");
  await createFromCapture(page);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  await capture(page, "English item");
  await expect(
    page.getByRole("button", { name: /2 项.*待整理/ }),
  ).toBeVisible();
  await activateControl(page.getByRole("button", { name: /2 项.*待整理/ }));
  await expect(row(page, "中文 IME")).toBeVisible();
  await detail(page, "中文 IME");
  await expect(
    page.getByRole("textbox", { name: "备注", exact: true }),
  ).toHaveValue("note across lines");
  await activateControl(page.getByRole("button", { name: "关闭详情" }));
  await activateControl(
    row(page, "中文 IME").getByRole("button", {
      name: "中文 IME",
      exact: true,
    }),
  );
  const editor = page.getByRole("textbox", { name: "编辑事项标题" });
  await editor.fill("草稿");
  await editor.press("Escape");
  await expect(row(page, "中文 IME")).toBeVisible();
  await activateControl(
    row(page, "中文 IME").getByRole("button", {
      name: "中文 IME",
      exact: true,
    }),
  );
  await editor.fill("保留的中文标题");
  await editor.press("Enter");
  await expect(row(page, "保留的中文标题")).toBeVisible();
  await expect
    .poll(async () =>
      (
        await page.request.get(
          host.origin + "/api/search?q=" + encodeURIComponent("保留的中文标题"),
        )
      )
        .json()
        .then((v) => v.total),
    )
    .toBe(1);
  await activateControl(
    page.getByRole("button", { name: "搜索", exact: true }),
  );
  await page
    .getByRole("textbox", { name: "搜索", exact: true })
    .fill("note across");
  await expect(
    page
      .getByRole("dialog", { name: "搜索事项" })
      .getByRole("button", { name: /保留的中文标题.*事项/ }),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "搜索", exact: true }).press("Enter");
  await expect(page.getByRole("textbox", { name: "事项标题" })).toHaveValue(
    "保留的中文标题",
  );
  await page.goBack();
  await expect(page.getByRole("heading", { name: "随想记" })).toBeVisible();
  await activateControl(
    row(page, "保留的中文标题").getByRole("button", {
      name: "完成 保留的中文标题",
    }),
  );
  await expect(row(page, "保留的中文标题")).toHaveCount(0);
  await activateControl(
    page.getByRole("button", { name: "撤销", exact: true }),
  );
  await expect(row(page, "保留的中文标题")).toBeVisible();
  await page.locator("h1").focus();
  await page.keyboard.press("Control+Shift+z");
  await expect(row(page, "保留的中文标题")).toHaveCount(0);
  await activateControl(nav(page, "历史"));
  await activateControl(
    row(page, "保留的中文标题").getByRole("button", {
      name: "恢复 保留的中文标题",
    }),
  );
  await expect(row(page, "保留的中文标题")).toHaveCount(0);
  await page.reload();
  await activateControl(nav(page, "随想记"));
  await activateControl(journalPending(page));
  await expect(row(page, "保留的中文标题")).toBeVisible();
  expect(errors).toEqual([]);
});

test("A05 — success feedback expires under the pointer and keyboard undo remains available", async ({
  page,
  host,
  isMobile,
}) => {
  await ready(page, host.origin);
  await capture(page, "检查自动关闭提示");
  const feedback = page.locator(".feedback");
  await expect(feedback.getByRole("status")).toBeVisible();
  await expect(feedback.getByRole("button", { name: "撤销" })).toBeVisible();
  if (!isMobile) await feedback.hover();
  await expect(feedback).toHaveCount(0, { timeout: 5_000 });
  await page.getByRole("textbox", { name: "快速记录" }).blur();
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () =>
      (await page.request.get(host.origin + "/api/bootstrap"))
        .json()
        .then((value) => value.items.length),
    )
    .toBe(0);
});

test("A07 A09 A10 A12 A15 A16 A24 — organize, wait, date, trash and review", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  await activateControl(page.getByRole("button", { name: "添加到当前" }));
  await capture(page, "Project Parent", "添加到当前");
  await detail(page, "Project Parent");
  await activateControl(
    page.getByRole("button", { name: "添加子事项", exact: true }),
  );
  await capture(page, "分解工作", "添加子事项");
  await expect(
    page.getByRole("button", { name: "分解工作", exact: true }),
  ).toBeVisible();
  await activateControl(
    page
      .getByRole("complementary", { name: "事项详情" })
      .getByRole("button", { name: "完成", exact: true }),
  );
  await expect(
    page.getByRole("dialog", { name: "还有 1 个未完成事项" }),
  ).toBeVisible();
  await activateControl(
    page.getByRole("button", { name: "查看子事项", exact: true }),
  );
  await expect(
    page.getByRole("heading", { name: "Project Parent" }),
  ).toBeVisible();
  await detail(page, "分解工作");
  await activateControl(
    page.getByRole("button", { name: "设为等待", exact: true }),
  );
  await expect(
    page.getByRole("button", { name: "解除等待", exact: true }),
  ).toBeVisible();
  await page.getByLabel("添加日期").selectOption("followupDate");
  await activateControl(
    page
      .getByRole("complementary", { name: "事项详情" })
      .getByRole("button", { name: "今天", exact: true }),
  );
  await expect
    .poll(async () =>
      (
        await page.request.get(
          host.origin + "/api/search?q=" + encodeURIComponent("分解工作"),
        )
      )
        .json()
        .then((v) => v.rows[0].item.followupDate),
    )
    .toBeTruthy();
  await activateControl(page.getByRole("button", { name: "关闭详情" }));
  await activateControl(nav(page, "日程"));
  await activateControl(
    page.getByRole("button", { name: "列表", exact: true }),
  );
  await expect(page.getByRole("heading", { name: /待跟进/ })).toBeVisible();
  await activateControl(
    page.getByRole("button", { name: "月览", exact: true }),
  );
  await expect(
    page.getByRole("button", { name: "月览", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await detail(page, "分解工作", row(page, "分解工作").first());
  await activateControl(
    page.getByRole("button", { name: "解除等待", exact: true }),
  );
  await expect(
    page.getByRole("button", { name: "设为等待", exact: true }),
  ).toBeVisible();
  await activateControl(page.getByRole("button", { name: "关闭详情" }));
  await activateControl(nav(page, "全部事项"));
  await detail(page, "Project Parent");
  await activateControl(
    page.getByRole("button", { name: "移入回收站", exact: true }),
  );
  await expect(page.getByText("将 2 项移入回收站，可恢复。")).toBeVisible();
  await activateControl(
    page
      .getByRole("dialog")
      .getByRole("button", { name: "移入回收站", exact: true }),
  );
  await activateControl(nav(page, "历史"));
  await activateControl(
    page.getByRole("button", { name: "回收站", exact: true }),
  );
  await expect(row(page, "Project Parent")).toBeVisible();
  await activateControl(page.getByRole("button", { name: "清空回收站" }));
  await expect(
    page.getByRole("dialog", { name: "永久删除 2 项？" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "取消" }),
  ).toBeFocused();
  await activateControl(
    page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }),
  );
  await expect(row(page, "Project Parent")).toBeVisible();
  await activateControl(
    row(page, "Project Parent").getByRole("button", {
      name: "恢复 Project Parent",
    }),
  );
  await expect(row(page, "Project Parent")).toHaveCount(0);
  await activateControl(page.getByRole("button", { name: "回顾最近 7 天" }));
  await expect(page.getByText("这段时间没有已结束事项。")).toBeVisible();
  await activateControl(page.getByRole("button", { name: "最近 30 日" }));
  await expect(page.getByText("这段时间没有已结束事项。")).toBeVisible();
});

test("A10 — editing a waiting item keeps it waiting until explicit completion", async ({
  page,
  host,
}) => {
  const fixture = scenario(openDatabase(join(host.dataDir, "planner.sqlite")));
  fixture.send({ kind: "settings", timezone: "Asia/Shanghai" });
  const id = fixture.create("等待对方回复", { attention: "now" });
  fixture.send({ kind: "wait", id });
  fixture.db.close();
  const item = () =>
    page.request
      .get(host.origin + "/api/items/" + id)
      .then(async (response) => {
        const data = await response.json();
        return data.item;
      });

  await page.goto(host.origin + "/?view=tree");
  const waitingRow = page.locator(`[data-row="${id}"]`);
  const inspector = page.getByRole("complementary", { name: "事项详情" });
  await activateControl(waitingRow.locator(".item-check"));
  await expect(inspector).toBeVisible();
  await inspector
    .getByRole("textbox", { name: "事项标题" })
    .fill("等待审批回复");
  await inspector.getByLabel("添加日期").selectOption("plannedDate");
  await activateControl(
    inspector.getByRole("button", { name: "明天", exact: true }),
  );
  await expect.poll(item).toMatchObject({
    title: "等待审批回复",
    plannedDate: addDays(todayIn("Asia/Shanghai"), 1),
    lifecycle: "waiting",
    endedAt: null,
  });
  await expect(waitingRow.locator(".pending-label")).toHaveCount(0);
  await inspector.getByLabel("安排").selectOption("next");
  await expect.poll(item).toMatchObject({
    attention: "next",
    lifecycle: "waiting",
    endedAt: null,
  });
  await expect(waitingRow.locator(".pending-label")).toHaveCount(0);

  await activateControl(inspector.getByRole("button", { name: "关闭详情" }));
  await waitingRow.press("Space");
  await expect(
    inspector.getByRole("button", { name: "解除等待" }),
  ).toBeVisible();
  await activateControl(
    inspector.getByRole("button", { name: "完成事项", exact: true }),
  );
  await expect.poll(async () => (await item()).lifecycle).toBe("done");
});

test("A17 A18 — durable offline outbox, reload, reconnection and conflict resolution", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  await capture(page, "Existing");
  await expect(
    page.getByRole("button", { name: /1 项.*待整理/ }),
  ).toBeVisible();
  await activateControl(page.getByRole("button", { name: /1 项.*待整理/ }));
  await expect(row(page, "Existing")).toBeVisible();
  await expect
    .poll(async () =>
      (await page.request.get(host.origin + "/api/search?q=Existing"))
        .json()
        .then((v) => v.total),
    )
    .toBe(1);

  const api = "**/api/**";
  await page.route(api, (route) => route.abort("internetdisconnected"));
  await activateControl(page.getByRole("button", { name: "添加到待整理事项" }));
  await capture(page, "Away", "添加到待整理");
  await expect(
    page.getByText("暂时无法连接。未同步的修改已保存在此设备。"),
  ).toBeVisible();
  await activateControl(
    row(page, "Existing").getByRole("button", {
      name: "Existing",
      exact: true,
    }),
  );
  const edit = page.getByRole("textbox", { name: "编辑事项标题" });
  await edit.fill("本机改动");
  await edit.press("Enter");
  await expect(row(page, "本机改动")).toBeVisible();
  await page.reload();
  await expect(row(page, "Away")).toBeVisible();

  const boot = await (
    await page.request.get(host.origin + "/api/bootstrap")
  ).json();
  const id = boot.items.find(
    (item: { title: string }) => item.title === "Existing",
  ).id;
  const incoming = await page.request.post(host.origin + "/api/commands", {
    headers: { Origin: host.origin },
    data: {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: boot.epoch,
      baseRevision: boot.revision,
      payload: {
        kind: "update",
        id,
        fields: { title: "远端改动" },
        base: { title: "Existing" },
      },
    },
  });
  expect(incoming.ok()).toBeTruthy();
  await page.unroute(api);
  await activateControl(page.getByRole("button", { name: "重试连接" }));
  await expect(page.getByText("有修改需要处理。")).toBeVisible();
  await activateControl(page.getByRole("button", { name: "查看待同步" }));
  await expect(
    page
      .getByRole("dialog", { name: "本机待同步" })
      .getByText("远端改动", { exact: true }),
  ).toBeVisible();
  await activateControl(page.getByRole("button", { name: "保留本机内容" }));
  await activateControl(
    page
      .getByRole("dialog", { name: "本机待同步" })
      .getByRole("button", { name: "关闭", exact: true }),
  );
  await expect(row(page, "本机改动")).toBeVisible();
  await expect
    .poll(async () =>
      (await page.request.get(host.origin + "/api/search?q=Away"))
        .json()
        .then((v) => v.total),
    )
    .toBe(1);
  await expect
    .poll(async () =>
      (await page.request.get(host.origin + "/api/items/" + id))
        .json()
        .then((v) => v.item.title),
    )
    .toBe("本机改动");
});

test("A21 A22 S04 — responsive rendering, reduced motion, scan and escaped text", async ({
  page,
  host,
}, testInfo) => {
  await ready(page, host.origin);
  await activateControl(page.getByRole("button", { name: "添加到当前" }));
  await capture(
    page,
    "很长的中英文标题 " + "wideword".repeat(25) + " <b>literal</b>",
    "添加到当前",
  );
  await expect(page.locator("[data-row]")).toHaveCount(1);
  expect(await page.locator("[data-row] b").count()).toBe(0);
  for (const width of [320, 390, 768, 1280, 1440]) {
    await page.setViewportSize({ width, height: 840 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 1,
        ),
      )
      .toBeTruthy();
  }
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  expect(
    await page
      .locator("html")
      .evaluate((element) => getComputedStyle(element).colorScheme),
  ).toBe("dark");
  const findings = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    findings.violations.map((violation) => [
      violation.id,
      violation.nodes.map((node) => [node.target, node.failureSummary]),
    ]),
  ).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("tested-plan.png") });
});

async function initializeItems(
  page: Page,
  origin: string,
  titles: [string, string][],
) {
  const bootstrap = await (
    await page.request.get(origin + "/api/bootstrap")
  ).json();
  let revision: number = bootstrap.revision;
  const clientId = randomUUID();
  const ids: string[] = [];
  for (const [title, attention] of titles) {
    const id = randomUUID();
    const response = await page.request.post(origin + "/api/commands", {
      headers: { Origin: origin },
      data: {
        clientId,
        commandId: randomUUID(),
        epoch: bootstrap.epoch,
        baseRevision: revision,
        payload: { kind: "create", id, title, attention },
      },
    });
    expect(response.ok()).toBeTruthy();
    revision = (await response.json()).revision;
    ids.push(id);
  }
  return ids;
}

test("A07 A09 — cross-group drag and explicit selection, ordering and membership", async ({
  page,
  host,
}, testInfo) => {
  const [first] = await initializeItems(page, host.origin, [
    ["Review proposal", "now"],
    ["Call the repair shop", "next"],
    ["First capture", "inbox"],
    ["Second capture", "inbox"],
  ]);
  await ready(page, host.origin);
  const touch = testInfo.project.use.hasTouch ?? false;
  const activate = (control: Locator) =>
    touch ? control.tap() : control.click();
  await dragPointer(
    page,
    row(page, "Review proposal").locator(".drag-handle"),
    row(page, "Call the repair shop"),
    touch,
    8,
  );
  await expect
    .poll(async () =>
      (await page.request.get(host.origin + "/api/items/" + first))
        .json()
        .then((v) => v.item.attention),
    )
    .toBe("next");
  await activate(nav(page, "随想记"));
  await activate(journalPending(page));
  await activate(row(page, "First capture").locator("summary").first());
  await activate(
    row(page, "First capture").getByRole("button", {
      name: "选择",
      exact: true,
    }),
  );
  const second = row(page, "Second capture").getByRole("button", {
    name: "选择 Second capture",
    exact: true,
  });
  await second.evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  await activate(second);
  await expect(page.getByText("已选 2 项", { exact: true })).toBeVisible();
  await page.getByLabel("批量安排").selectOption("later");
  await expect(page.getByText("暂无待整理事项。")).toBeVisible();
  const later = await (
    await page.request.get(host.origin + "/api/bootstrap")
  ).json();
  expect(
    later.items.filter(
      (item: { attention: string }) => item.attention === "later",
    ),
  ).toHaveLength(2);
  expect(
    later.items.every((item: { parentId: string | null }) => !item.parentId),
  ).toBeTruthy();
});

test("A11 A13 D01 — set recurrence from details, complete, verify successor, back up", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  await capture(page, "Weekly check");
  await activateControl(nav(page, "随想记"));
  await activateControl(journalPending(page));
  await detail(page, "Weekly check");
  const panel = page.getByRole("complementary", { name: "事项详情" });
  await panel.getByLabel("添加日期").selectOption("plannedDate");
  await activateControl(
    panel.getByRole("button", { name: "今天", exact: true }),
  );
  await activateControl(panel.locator("summary").filter({ hasText: "重复" }));
  await activateControl(
    panel.getByRole("button", { name: "设置重复", exact: true }),
  );
  await expect(
    panel.getByRole("button", { name: "停止重复", exact: true }),
  ).toBeVisible();
  await activateControl(
    panel.getByRole("button", { name: "完成", exact: true }),
  );
  await expect(page.getByText(/已完成；下次/)).toBeVisible();
  let boot = await (
    await page.request.get(host.origin + "/api/bootstrap")
  ).json();
  expect(boot.items).toHaveLength(1);
  expect(boot.items[0]).toMatchObject({
    title: "Weekly check",
    attention: "none",
    recurrence: { period: "week" },
  });
  await activateControl(
    page.getByRole("button", { name: "撤销", exact: true }),
  );
  await expect(row(page, "Weekly check")).toBeVisible();
  boot = await (await page.request.get(host.origin + "/api/bootstrap")).json();
  expect(boot.items[0].attention).toBe("inbox");
  await activateControl(
    page.getByRole("button", { name: "设置", exact: true }),
  );
  await activateControl(
    page.getByRole("button", { name: "立即备份", exact: true }),
  );
  await expect(page.getByText(/最近一次备份：/)).toBeVisible();
  expect(
    (await (await page.request.get(host.origin + "/api/backup")).json())
      .lastSuccess,
  ).toBeTruthy();
});

test("settings — network check stays inline and retries failed transfers", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  await activateControl(
    page.getByRole("button", { name: "设置", exact: true }),
  );
  const service = page.getByRole("region", { name: "服务信息" });
  const button = service.getByRole("button", { name: "网络测速" });
  const status = service.getByRole("status");
  await expect(status).toBeEmpty();

  await page.route("**/api/network/download", (route) => route.abort(), {
    times: 1,
  });
  await activateControl(button);
  await expect(status).toHaveText("测速未完成，请检查连接后重试。");

  await activateControl(button);
  await expect(status).toHaveText(
    /延迟\s*[\d,.]+ ms\s*下载\s*[\d,.]+ Mbps\s*上传\s*[\d,.]+ Mbps/,
  );
});

test("visual evidence — isolated workspace rendered in light, dark and details", async ({
  page,
  host,
}, testInfo) => {
  await initializeItems(page, host.origin, [
    ["校对发布清单", "now"],
    ["给新书整理阅读顺序", "now"],
    ["准备本周分享材料", "next"],
    ["记录工作区布置想法", "inbox"],
    ["为植物添置支架", "later"],
  ]);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await ready(page, host.origin);
  await expect(page).toHaveTitle("Personal Planner");
  const brand = page.locator(".brand");
  if (await brand.isVisible())
    await expect(brand).toHaveAccessibleName("Personal Planner");
  expect(
    await (
      await page.request.get(host.origin + "/manifest.webmanifest")
    ).json(),
  ).toMatchObject({ name: "Personal Planner", short_name: "Personal Planner" });
  await expect(row(page, "校对发布清单")).toBeVisible();
  const screenshot = async (name: string) => {
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    await page.screenshot({
      path: testInfo.outputPath(name),
      animations: "disabled",
      caret: "hide",
    });
  };
  await screenshot("plan-light.png");
  await detail(page, "校对发布清单");
  const inspector = page.getByRole("complementary", { name: "事项详情" });
  await expect(
    inspector.getByRole("textbox", { name: "事项标题" }),
  ).toHaveValue("校对发布清单");
  await screenshot("detail.png");
  await activateControl(page.getByRole("button", { name: "关闭详情" }));
  await expect(inspector).toHaveCount(0);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect
    .poll(() =>
      page
        .locator("html")
        .evaluate((element) =>
          getComputedStyle(element).getPropertyValue("--background").trim(),
        ),
    )
    .toBe("#161917");
  await screenshot("plan-dark.png");
  await activateControl(nav(page, "全部事项"));
  await expect(page.getByRole("heading", { name: "全部事项" })).toBeVisible();
  await screenshot("tree.png");
  await activateControl(
    page.getByRole("button", { name: "设置", exact: true }),
  );
  await expect(
    page.locator(".settings").getByText(/Personal Planner/),
  ).toBeVisible();
});

test("agent documents — settings edit persists and protects a newer version", async ({
  page,
  host,
}, testInfo) => {
  const activate = (locator: Locator) =>
    testInfo.project.use.hasTouch ? locator.tap() : locator.click();
  await ready(page, host.origin);
  await activate(
    page
      .getByRole("button", { name: "设置", exact: true })
      .filter({ visible: true }),
  );
  const command = page.getByRole("textbox", { name: "CLI 连接命令" });
  await expect(command).toHaveValue(`planner config --server "${host.origin}"`);
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await activate(page.getByRole("button", { name: "复制命令", exact: true }));
  await expect(command).toBeFocused();
  await activate(page.getByRole("button", { name: "AGENTS.md", exact: true }));
  const agents = page.getByRole("dialog", { name: "AGENTS.md" });
  const guide = agents.getByRole("textbox", { name: "AGENTS.md 正文" });
  await expect(guide).toHaveValue(/写周报/);
  await guide.fill("# 周报写作约定\n按项目归纳，附来源。");
  await activate(agents.getByRole("button", { name: "保存" }));
  await expect(agents.getByRole("status")).toHaveText("已保存");
  await activate(agents.getByRole("button", { name: "关闭" }));

  await activate(page.getByRole("button", { name: "MEMORY.md", exact: true }));
  const memory = page.getByRole("dialog", { name: "MEMORY.md" });
  const memo = memory.getByRole("textbox", { name: "MEMORY.md 正文" });
  await expect(memo).toHaveValue(/Personal Planner 备忘录/);
  const path = host.origin + "/api/agent/documents/MEMORY.md";
  const current = await (await page.request.get(path)).json();
  const otherEdit = await page.request.post(path, {
    headers: { Origin: host.origin },
    data: { body: "CLI 写入的偏好", version: current.version },
  });
  expect(otherEdit.ok()).toBeTruthy();
  await memo.fill("网页编辑：周报列明来源。");
  await activate(memory.getByRole("button", { name: "保存" }));
  await expect(memory.getByRole("alert")).toContainText("此文件已在别处更新");
  await activate(memory.getByRole("button", { name: "查看最新版本" }));
  await expect(memory.getByText("CLI 写入的偏好")).toBeVisible();
  await expect(memo).toHaveValue("网页编辑：周报列明来源。");
  await activate(memory.getByRole("button", { name: "保存" }));
  await expect(memory.getByRole("status")).toHaveText("已保存");

  await page.reload();
  await activate(page.getByRole("button", { name: "MEMORY.md", exact: true }));
  await expect(memo).toHaveValue("网页编辑：周报列明来源。");
  await activate(memory.getByRole("button", { name: "关闭" }));
  await activate(page.getByRole("button", { name: "AGENTS.md", exact: true }));
  await expect(guide).toHaveValue("# 周报写作约定\n按项目归纳，附来源。");
});

test("A16 — trash is loaded on entry and pages whole deletion batches", async ({
  page,
  host,
}, testInfo) => {
  const { db, create, send } = scenario(
    openDatabase(join(host.dataDir, "planner.sqlite")),
  );
  for (let index = 0; index < 50; index++) {
    const id = create("删除事项 " + index);
    send({ kind: "trash", id });
  }
  const root = create("删除分支");
  create("删除分支子项", { parentId: root });
  send(
    { kind: "trash", id: root, branch: true },
    { now: new Date("2026-12-02T09:00:00Z") },
  );
  db.close();
  const trashRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/history" &&
      url.searchParams.get("scope") === "trash"
    )
      trashRequests.push(url.searchParams.get("offset")!);
  });
  const activate = (locator: Locator) =>
    testInfo.project.use.hasTouch ? locator.tap() : locator.click();
  await ready(page, host.origin);
  await activate(nav(page, "历史"));
  await expect(page.getByText("这里暂时没有记录。")).toBeVisible();
  expect(trashRequests).toEqual([]);
  await activate(page.getByRole("button", { name: "回收站", exact: true }));
  await expect(page.locator("[data-row]")).toHaveCount(50);
  await expect(row(page, "删除分支")).toBeVisible();
  await expect(row(page, "删除分支子项")).toHaveCount(0);
  await expect(page.getByText("1–50 / 51")).toBeVisible();
  await activate(page.getByRole("button", { name: "下一页" }));
  await expect(page.locator("[data-row]")).toHaveCount(1);
  await expect(row(page, "删除分支")).toHaveCount(0);
  await expect(page.getByText("51–51 / 51")).toBeVisible();
  expect(trashRequests).toEqual(["0", "50"]);
});

test.describe("large fixture", () => {
  test.use({ large: true });
  test("A23 — browser first content, visibility feedback and frame sampling", async ({
    browser,
    page,
    host,
  }, testInfo) => {
    test.setTimeout(performanceBudgetMs(120_000));
    const first: number[] = [];
    const recordFirst: number[] = [];
    const requests: number[] = [];
    const planBytes: number[] = [];
    const mobile = testInfo.project.use.isMobile;
    const activate = (locator: Locator) =>
      mobile ? locator.tap() : locator.click();
    for (let i = 0; i < 24; i++) {
      const context = await browser.newContext({
        timezoneId: "Asia/Shanghai",
        viewport: testInfo.project.use.viewport,
        isMobile: mobile,
        hasTouch: testInfo.project.use.hasTouch,
      });
      try {
        const sample = await context.newPage();
        await sample.addInitScript(() => {
          const track = (selector: string, name: string) => {
            const observer = new MutationObserver(() => {
              if (!document.querySelector(selector)) return;
              observer.disconnect();
              requestAnimationFrame(() =>
                requestAnimationFrame(() => performance.mark(name)),
              );
            });
            observer.observe(document, { childList: true, subtree: true });
          };
          track(".section [data-row]", "plan-first-content");
          track(".journal-entry", "records-first-content");
        });
        const firstMark = async (name: string) =>
          (
            await sample.waitForFunction(
              (mark) => performance.getEntriesByName(mark)[0]?.startTime,
              name,
            )
          ).jsonValue() as Promise<number>;
        const snapshots: string[] = [];
        sample.on("request", (request) => {
          const url = new URL(request.url());
          if (url.pathname === "/api/bootstrap")
            snapshots.push(url.searchParams.get("scope") ?? "all");
        });
        const planResponse = sample.waitForResponse(
          (response) =>
            new URL(response.url()).searchParams.get("scope") === "plan" &&
            new URL(response.url()).pathname === "/api/bootstrap",
        );
        await sample.goto(host.origin, { waitUntil: "domcontentloaded" });
        await expect(
          sample.locator(".section").first().locator("[data-row]").first(),
        ).toBeVisible();
        first.push(await firstMark("plan-first-content"));
        planBytes.push((await (await planResponse).body()).byteLength);
        const journalTab = nav(sample, "随想记");
        await journalTab.evaluate((el) =>
          el.addEventListener("click", () => performance.mark("records-open"), {
            once: true,
          }),
        );
        await activate(journalTab);
        await expect(sample.locator(".journal-entry").first()).toBeVisible();
        const shown = await firstMark("records-first-content");
        recordFirst.push(shown - (await firstMark("records-open")));
        expect(snapshots).toEqual(["plan"]);
        expect(
          await sample.locator(".journal-entry").count(),
        ).toBeLessThanOrEqual(25);
        const requestStart = performance.now();
        const health = await sample.request.get(host.origin + "/api/health");
        expect(health.ok()).toBeTruthy();
        requests.push(performance.now() - requestStart);
        if (i === 0) {
          const tree = nav(sample, "全部事项");
          if (!mobile) {
            await tree.hover();
            await expect.poll(() => snapshots).toEqual(["plan", "all"]);
            await expect(
              sample.getByRole("heading", { name: "随想记" }),
            ).toBeVisible();
          }
          await activate(tree);
          await expect(row(sample, "验证事项 0 Searchable 文献")).toBeVisible();
          expect(snapshots).toEqual(["plan", "all"]);
        }
      } finally {
        await context.close();
      }
    }
    await ready(page, host.origin);
    const local = await page.evaluate(async () => {
      const feedback: number[] = [];
      const inputToFrame: number[] = [];
      const frames: number[] = [];
      const idle: number[] = [];
      let previous = 0;
      let clock = 0;
      const control =
        document.querySelector<HTMLButtonElement>(".section-toggle")!;
      const content = control.closest(".section")!.lastElementChild!;
      const longTasks: number[] = [];
      const observer = PerformanceObserver.supportedEntryTypes.includes(
        "longtask",
      )
        ? new PerformanceObserver((entries) =>
            longTasks.push(
              ...entries.getEntries().map((entry) => entry.duration),
            ),
          )
        : null;
      observer?.observe({ type: "longtask" });
      for (let frame = 0; frame <= 30; frame++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame((at) => {
            if (frame) idle.push(at - previous);
            previous = at;
            resolve();
          }),
        );
      }
      previous = 0;
      while (frames.length < 48) {
        const start = performance.now();
        if (clock % 3 === 0) {
          // Measure the visibility change separately from the runner's frame cadence.
          await new Promise<void>((resolve) => {
            const visibility = new MutationObserver(() => {
              feedback.push(performance.now() - start);
              visibility.disconnect();
              resolve();
            });
            visibility.observe(content, {
              attributes: true,
              attributeFilter: ["hidden"],
            });
            control.click();
          });
        }
        await new Promise<void>((resolve) =>
          requestAnimationFrame((at) => {
            if (previous) frames.push(at - previous);
            if (clock % 3 === 0) inputToFrame.push(performance.now() - start);
            previous = at;
            resolve();
          }),
        );
        clock++;
      }
      observer?.disconnect();
      return {
        feedback,
        inputToFrame,
        frames,
        idle,
        longTasks,
        longTasksSupported: !!observer,
      };
    });
    const percentile = (values: number[]) =>
      values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
    const result = {
      project: testInfo.project.name,
      firstContentP95Ms: percentile(first),
      planResponseBytes: Math.max(...planBytes),
      recordFirstContentP95Ms: percentile(recordFirst),
      loopbackHealthRoundTripP95Ms: percentile(requests),
      visibilityCommitP95Ms: percentile(local.feedback),
      inputToFrameP95Ms: percentile(local.inputToFrame),
      frameP95Ms: percentile(local.frames),
      idleFrameP95Ms: percentile(local.idle),
      longTaskCount: local.longTasksSupported ? local.longTasks.length : null,
      samples: first.length,
    };
    console.log("PERFORMANCE_BROWSER", JSON.stringify(result));
    await testInfo.attach("performance", {
      body: JSON.stringify(result, null, 2),
      contentType: "application/json",
    });
    expect(result.firstContentP95Ms).toBeLessThanOrEqual(
      performanceBudgetMs(1500),
    );
    expect(result.recordFirstContentP95Ms).toBeLessThanOrEqual(
      performanceBudgetMs(1000),
    );
    expect(result.visibilityCommitP95Ms).toBeLessThanOrEqual(
      performanceBudgetMs(100),
    );
    await activate(nav(page, "随想记"));
    const entries = page.locator(".journal-entry");
    await expect(entries).toHaveCount(25);
    await expect(entries.first()).toContainText("基准记录 0");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(entries.nth(25)).toContainText("基准记录 25");
    await expect(entries.first()).toContainText("基准记录 0");
    await page
      .getByRole("searchbox", { name: "关键词" })
      .fill("末尾核验 50% +");
    await expect(entries.nth(1)).toContainText("基准记录 10");
    await activate(entries.first().getByRole("button", { name: "展开全文" }));
    await expect(entries.first().locator(".journal-body")).toContainText(
      "末尾核验 50% +",
    );
  });
});

test("A08 — sort all items, manually reorder, and reload", async ({
  page,
  host,
}, testInfo) => {
  await initializeItems(page, host.origin, [
    ["项目 10", "now"],
    ["项目 2", "none"],
    ["项目 30", "next"],
  ]);
  await page.goto(host.origin + "/?view=tree");
  const titles = page.locator(".page [data-row] .row-title");
  await expect(titles).toHaveText(["项目 10", "项目 2", "项目 30"]);
  const touch = testInfo.project.use.hasTouch ?? false;
  const activate = (control: Locator) =>
    touch ? control.tap() : control.click();
  await activate(page.locator(".tree-sort > summary"));
  await expect(page.getByRole("button", { name: /按计划时间/ })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("tree-sort-menu.png"),
    animations: "disabled",
  });
  await activate(page.getByRole("button", { name: /按名称/ }));
  await expect(titles).toHaveText(["项目 2", "项目 10", "项目 30"]);
  await expect(page.getByText("已按名称排序", { exact: true })).toBeVisible();
  // The DOM order changes before the rows finish moving to their new positions.
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll(".page [data-row]")).every(
      (row) => getComputedStyle(row).transform === "none",
    ),
  );
  await dragPointer(
    page,
    row(page, "项目 10").locator(".drag-handle"),
    row(page, "项目 2"),
    touch,
    6,
  );
  await expect(titles).toHaveText(["项目 10", "项目 2", "项目 30"]);
  await expect(page.getByText("已调整位置", { exact: true })).toBeVisible();
  await page.reload();
  await expect(titles).toHaveText(["项目 10", "项目 2", "项目 30"]);
});

test("A07 A12 — drag across planning groups and onto dates", async ({
  page,
  host,
}, testInfo) => {
  const [id, anchor] = await initializeItems(page, host.origin, [
    ["准备演示", "now"],
    ["清点事项", "next"],
  ]);
  const story = async () =>
    (await page.request.get(host.origin + "/api/bootstrap")).json();
  const snapshot = await story();
  const today = todayIn("Asia/Shanghai");
  const dateSetup = await page.request.post(host.origin + "/api/commands", {
    headers: { Origin: host.origin },
    data: {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: snapshot.epoch,
      baseRevision: snapshot.revision,
      payload: {
        kind: "update",
        id,
        fields: { plannedDate: today, dueDate: today },
        base: { plannedDate: null, dueDate: null },
      },
    },
  });
  expect(dateSetup.ok()).toBeTruthy();
  await ready(page, host.origin);
  const touch = testInfo.project.use.hasTouch ?? false;
  await dragPointer(
    page,
    row(page, "准备演示").locator(".drag-handle"),
    row(page, "清点事项"),
    touch,
    6,
  );
  const load = async (itemId = id) =>
    (await page.request.get(host.origin + "/api/items/" + itemId))
      .json()
      .then(({ item }) => item);
  await expect.poll(async () => (await load()).attention).toBe("next");
  expect((await load()).attentionRank).toBeLessThan(
    (await load(anchor)).attentionRank,
  );

  await page.goto(host.origin + "/?view=schedule");
  const tomorrow = addDays(today, 1);
  const planDay = addDays(today, 2);
  await dragPointer(
    page,
    page.locator(".timeline-marker .dueDate[data-drag-date]"),
    page.locator(`.timeline-grid thead [data-drop-date="${tomorrow}"]`),
    touch,
  );
  await expect.poll(async () => (await load()).dueDate).toBe(tomorrow);
  expect((await load()).plannedDate).toBe(today);

  const month = page.getByRole("button", { name: "月览", exact: true });
  await (touch ? month.tap() : month.click());
  await dragPointer(
    page,
    row(page, "准备演示").locator('[data-drag-fields="plannedDate"]').first(),
    page.locator(`[data-calendar-date="${planDay}"]`),
    touch,
  );
  await expect.poll(async () => (await load()).plannedDate).toBe(planDay);
  expect((await load()).dueDate).toBe(tomorrow);

  const list = page.getByRole("button", { name: "列表", exact: true });
  await (touch ? list.tap() : list.click());
  await dragPointer(
    page,
    row(page, "准备演示").locator('[data-drag-fields="dueDate"]'),
    page.locator(`section[data-drop-date="${planDay}"]`),
    touch,
  );
  await expect.poll(async () => (await load()).dueDate).toBe(planDay);
});

test("A07 A08 A12 — tree drop and focus, independent membership, merged calendar dates", async ({
  page,
  host,
}, testInfo) => {
  const [parent, child] = await initializeItems(page, host.origin, [
    ["Project A", "none"],
    ["Calendar task", "now"],
  ]);
  await ready(page, host.origin);
  const touch = testInfo.project.use.hasTouch ?? false;
  const activate = (control: Locator) =>
    touch ? control.tap() : control.click();
  await activate(nav(page, "全部事项"));
  await expect(row(page, "Project A")).toBeVisible();
  await dragPointer(
    page,
    row(page, "Calendar task").locator(".drag-handle"),
    row(page, "Project A"),
    touch,
  );
  const boot = () =>
    page.request
      .get(host.origin + "/api/bootstrap")
      .then((response) => response.json());
  const load = () =>
    page.request
      .get(host.origin + "/api/items/" + child)
      .then((response) => response.json());
  await expect.poll(async () => (await load()).item.parentId).toBe(parent);
  expect((await load()).item.attention).toBe("now");
  await activate(
    row(page, "Project A").getByRole("button", { name: /查看子事项/ }),
  );
  await expect(
    page.getByRole("heading", { name: "Project A", exact: true }),
  ).toBeVisible();
  await expect(row(page, "Calendar task")).toBeVisible();

  const snapshot = await boot();
  const today = await page.evaluate(() =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
  );
  const updated = await page.request.post(host.origin + "/api/commands", {
    headers: { Origin: host.origin },
    data: {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: snapshot.epoch,
      baseRevision: snapshot.revision,
      payload: {
        kind: "update",
        id: child,
        fields: { plannedDate: today, dueDate: today },
        base: { plannedDate: null, dueDate: null },
      },
    },
  });
  expect(updated.ok()).toBeTruthy();
  // Switching focus causes the normal visibility-triggered change poll.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await activate(nav(page, "日程"));
  await activate(page.getByRole("button", { name: "列表", exact: true }));
  await expect(row(page, "Calendar task")).toHaveCount(1);
  await expect(
    row(page, "Calendar task").getByRole("button", { name: "今天计划" }),
  ).toBeVisible();
  await expect(
    row(page, "Calendar task").getByRole("button", { name: "今天截止" }),
  ).toBeVisible();
  await activate(
    row(page, "Calendar task").getByRole("button", { name: "今天计划" }),
  );
  await activate(
    page.getByRole("dialog").getByRole("button", { name: "清除" }),
  );
  await expect.poll(async () => (await load()).item.plannedDate).toBeNull();
  expect((await load()).item.dueDate).toBe(today);
});

test("A17 — storage failure preserves the capture text", async ({
  page,
  host,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { value: undefined });
  });
  await page.goto(host.origin);
  await expect(
    page.getByText("无法在此设备保存修改。请保留当前页面并重试。").first(),
  ).toBeVisible();
  await capture(page, "不能丢失的草稿");
  await expect(page.getByRole("textbox", { name: "快速记录" })).toHaveValue(
    "不能丢失的草稿",
  );
  expect(
    (await (await page.request.get(host.origin + "/api/bootstrap")).json())
      .items,
  ).toHaveLength(0);
});

test("D04 — stale browser outbox survives a workspace replacement and asks before replay", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  const block = "**/api/**";
  await page.route(block, (route) => route.abort("internetdisconnected"));
  await capture(page, "保留的离线草稿");
  await expect(page.getByRole("textbox", { name: "快速记录" })).toHaveValue("");
  await expect(page.getByRole("button", { name: "重试连接" })).toBeVisible();
  const db = openDatabase(join(host.dataDir, "planner.sqlite"));
  db.prepare("UPDATE meta SET epoch = ? WHERE id = 1").run(randomUUID());
  db.close();
  await page.unroute(block);
  await activateControl(page.getByRole("button", { name: "重试连接" }));
  await expect(page.getByText("有修改需要处理。")).toBeVisible();
  expect(
    (await (await page.request.get(host.origin + "/api/bootstrap")).json())
      .items,
  ).toHaveLength(0);
  await activateControl(page.getByRole("button", { name: "查看待同步" }));
  const queue = page.getByRole("dialog", { name: "本机待同步" });
  await expect(queue.getByText("保留的离线草稿")).toBeVisible();
  await activateControl(queue.getByRole("button", { name: "确认重试" }));
  await expect
    .poll(async () =>
      (await page.request.get(host.origin + "/api/bootstrap"))
        .json()
        .then((data) => data.items.length),
    )
    .toBe(1);
});

test("T01 T03 T06 T11 — capture a record offline, reload, organize and find the original", async ({
  page,
  host,
  isMobile,
}, testInfo) => {
  const activate = (target: Locator) =>
    isMobile ? target.tap() : target.click();
  await ready(page, host.origin);
  const original =
    "实验原文 + 50%\n\n保留这个假设，不一定要安排。\n\n```text\nresult=42\n```";
  const block = "**/api/**";
  await page.route(block, (route) => route.abort("internetdisconnected"));
  const input = page.getByRole("textbox", { name: "快速记录", exact: true });
  await input.fill(original);
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(input).toHaveValue(original);
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await page.reload();
  await activate(nav(page, "随想记"));
  await expect(
    page.getByRole("button", { name: /查看记录详情 实验原文 \+ 50%/ }),
  ).toBeVisible();
  await page.unroute(block);
  await activate(page.getByRole("button", { name: "重试连接" }));
  const records = async () =>
    (await page.request.get(host.origin + "/api/records")).json();
  await expect.poll(async () => (await records()).rows[0]?.body).toBe(original);
  const { id } = (await records()).rows[0];
  const itemCount = async () =>
    (await (await page.request.get(host.origin + "/api/bootstrap")).json())
      .items.length;
  expect(await itemCount()).toBe(0);
  await activate(
    page.getByRole("button", { name: /查看记录详情 实验原文 \+ 50%/ }),
  );
  const drawer = page.getByRole("complementary", { name: "记录详情" });
  await expect(drawer.getByText("result=42")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("record-detail.png"),
    animations: "disabled",
  });
  await activate(drawer.getByRole("button", { name: "拆成事项" }));
  await drawer
    .getByRole("textbox", { name: "事项标题（每行一项）" })
    .fill("核对实验数值\n记录拟合方式");
  await activate(drawer.getByRole("button", { name: "创建并关联" }));
  await expect.poll(itemCount).toBe(2);
  const saved = await (
    await page.request.get(host.origin + "/api/records/" + id)
  ).json();
  expect(saved.body).toBe(original);
  expect(saved.triaged).toBe(true);
  expect(saved.links.map(({ role }: { role: string }) => role)).toEqual([
    "source",
    "source",
  ]);
  await activate(drawer.getByRole("button", { name: "关闭记录" }));
  await activate(page.getByRole("button", { name: "搜索", exact: true }));
  await page
    .getByRole("textbox", { name: "搜索", exact: true })
    .fill("result=42");
  await activate(
    page
      .getByRole("dialog", { name: "搜索事项" })
      .getByRole("button", { name: /实验原文 \+ 50%/ }),
  );
  await expect(drawer.getByText("result=42")).toBeVisible();
});

test("A03 — record reminders can be opted into and cleared from home", async ({
  page,
  host,
  isMobile,
}) => {
  const activate = (target: Locator) =>
    isMobile ? target.tap() : target.click();
  await ready(page, host.origin);
  const input = page.getByRole("textbox", { name: "快速记录" });
  const reminders = page.getByRole("region", { name: "随想提醒" });
  const drawer = page.getByRole("complementary", { name: "记录详情" });
  const toggle = drawer.getByRole("checkbox", { name: "在首页提醒" });
  const saved = async () =>
    (await page.request.get(host.origin + "/api/records?scope=home")).json();

  await input.fill("开启提醒的记录");
  await activate(
    page
      .locator("label.record-reminder-choice")
      .filter({ hasText: "在首页提醒" }),
  );
  await activate(page.getByRole("button", { name: "记录", exact: true }));
  const reminder = reminders.getByRole("button", { name: /开启提醒的记录/ });
  await expect(reminder).toBeVisible();
  await expect.poll(async () => (await saved()).total).toBe(1);
  expect((await saved()).rows[0].triaged).toBe(true);
  await input.fill("普通的随想记录");
  await expect(
    page.getByRole("checkbox", { name: "在首页提醒" }),
  ).not.toBeChecked();
  await input.press("Enter");
  await input.fill("需要整理的随想");
  await activate(page.getByRole("button", { name: "记为待整理", exact: true }));
  await activate(nav(page, "随想记"));
  const view = page.getByRole("group", { name: "随想记视图" });
  const all = view.getByRole("button", { name: "全部记录" });
  const inbox = view.getByRole("button", { name: "待整理", exact: true });
  const ordinary = page
    .locator(".journal-entry")
    .filter({ hasText: "普通的随想记录" });
  await expect(ordinary).toBeVisible();
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await activate(inbox);
  await expect(ordinary).toHaveCount(0);
  const flagged = page
    .locator(".journal-entry")
    .filter({ hasText: "需要整理的随想" });
  await expect(flagged).toBeVisible();
  const recordSection = page.getByRole("button", {
    name: "待整理记录 1",
    exact: true,
  });
  const itemSection = page.getByRole("button", {
    name: "待整理事项 0",
    exact: true,
  });
  await activate(recordSection);
  await expect(recordSection).toHaveAttribute("aria-expanded", "false");
  await expect(flagged).toBeHidden();
  await expect(itemSection).toHaveAttribute("aria-expanded", "true");
  await page.reload();
  await activate(inbox);
  await expect(recordSection).toHaveAttribute("aria-expanded", "false");
  await activate(recordSection);
  await expect(recordSection).toHaveAttribute("aria-expanded", "true");
  await activate(all);
  await activate(ordinary.getByRole("button", { name: /查看记录详情/ }));
  await expect(toggle).not.toBeChecked();
  await activate(toggle);
  await expect(toggle).toBeChecked();
  await expect.poll(async () => (await saved()).total).toBe(2);
  await activate(drawer.getByRole("button", { name: "关闭记录" }));
  await expect(ordinary).toContainText("首页提醒");
  await activate(nav(page, "规划"));
  await expect(
    reminders.getByRole("button", { name: /普通的随想记录/ }),
  ).toBeVisible();
  await activate(reminder);
  await expect(toggle).toBeChecked();
  await activate(toggle);
  await expect(toggle).not.toBeChecked();
  await expect.poll(async () => (await saved()).total).toBe(1);
  await activate(drawer.getByRole("button", { name: "关闭记录" }));
  await page.reload();
  await expect(
    reminders.getByRole("button", { name: /普通的随想记录/ }),
  ).toBeVisible();
  await expect(reminder).toHaveCount(0);
});

test("journal — capture, expand and edit a backdated Markdown entry in place", async ({
  page,
  host,
  isMobile,
}) => {
  const s = scenario(openDatabase(join(host.dataDir, "planner.sqlite")));
  s.send({ kind: "settings", timezone: "Asia/Shanghai" });
  const area = s.create("科研项目");
  const project = s.create("缓存实验", { parentId: area });
  s.db.close();
  const activate = (target: Locator) =>
    isMobile ? target.tap() : target.click();
  await ready(page, host.origin);
  await activate(nav(page, "随想记"));
  const composer = page.locator(".journal-editor").first();
  const input = composer.getByRole("textbox", { name: "快速记录" });
  const date = "2026-11-30";
  const original =
    "**实验结论**\n\n" +
    "每轮使用相同的固定输入。\n\n".repeat(85) +
    "原始记录尾部";
  await input.fill(original);
  await activate(
    composer.getByRole("button", { name: "关联项目", exact: true }),
  );
  await composer
    .getByRole("searchbox", { name: "筛选事项范围" })
    .fill("缓存实验");
  await activate(
    composer.getByRole("button", { name: "科研项目 / 缓存实验", exact: true }),
  );
  await activate(composer.getByText("日期与选项", { exact: true }));
  await composer.getByLabel("发生日期").fill(date);
  await activate(composer.getByRole("button", { name: "记录", exact: true }));
  const stored = async () =>
    (await (await page.request.get(host.origin + "/api/records")).json())
      .rows[0];
  await expect.poll(stored).toMatchObject({
    occurredOn: date,
    links: [{ itemId: project, role: "related" }],
    triaged: true,
  });
  const entry = page.locator(".journal-entry").filter({ hasText: "实验结论" });
  await expect(entry.locator("strong")).toHaveText("实验结论");
  await expect(
    entry.getByRole("button", { name: "科研项目 / 缓存实验", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "11月30日", exact: true }),
  ).toBeVisible();
  await expect(entry.getByText("原始记录尾部", { exact: true })).toHaveCount(0);
  await activate(entry.getByRole("button", { name: "展开全文" }));
  await expect(entry.getByText("原始记录尾部", { exact: true })).toBeVisible();
  await activate(entry.getByRole("button", { name: /^编辑记录/ }));
  const edit = entry.locator(".journal-editor");
  await expect(edit.getByRole("textbox", { name: "编辑记录正文" })).toHaveValue(
    original,
  );
  const updated = original + "\n\n复核通过。";
  await edit.getByRole("textbox", { name: "编辑记录正文" }).fill(updated);
  await activate(
    edit.getByRole("button", { name: "移除关联 科研项目 / 缓存实验" }),
  );
  await activate(edit.getByText(date, { exact: true }));
  await edit.getByLabel("发生日期").fill("2026-12-01");
  await activate(
    edit
      .locator("label.record-reminder-choice")
      .filter({ hasText: /^待整理$/ }),
  );
  await activate(edit.getByRole("button", { name: "保存", exact: true }));
  await expect(
    page.getByRole("complementary", { name: "记录详情" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "12月1日", exact: true }),
  ).toBeVisible();
  await expect
    .poll(stored)
    .toMatchObject({ occurredOn: "2026-12-01", links: [], triaged: false });
  const current = await stored();
  const detail = await (
    await page.request.get(host.origin + "/api/records/" + current.id)
  ).json();
  expect(detail.body).toBe(updated);
  await activate(
    page
      .getByRole("group", { name: "随想记视图" })
      .getByRole("button", { name: "待整理", exact: true }),
  );
  await expect(entry).toBeVisible();
  await page.screenshot({
    path: "test-results/journal-" + (isMobile ? "mobile" : "desktop") + ".png",
    animations: "disabled",
  });
});

test("record dates — month and day folds persist independently", async ({
  page,
  host,
}, testInfo) => {
  const { db, send } = scenario(
    openDatabase(join(host.dataDir, "planner.sqlite")),
  );
  send({ kind: "settings", timezone: "Asia/Shanghai" });
  for (const [body, at] of [
    ["十二月二日", "2026-12-02T01:00:00Z"],
    ["跨月后的记录", "2026-11-30T16:30:00Z"],
    ["十一月最后的记录", "2026-11-30T15:30:00Z"],
  ]) {
    send(
      { kind: "recordCreate", id: randomUUID(), body, triaged: false },
      { now: new Date(at) },
    );
  }
  db.close();
  const activate = (locator: Locator) =>
    testInfo.project.use.hasTouch ? locator.tap() : locator.click();
  await ready(page, host.origin);
  await activate(nav(page, "随想记"));
  const december = page.getByRole("button", {
    name: "2026年12月",
    exact: true,
  });
  const first = page.getByRole("button", { name: "12月1日", exact: true });
  const later = page.getByRole("button", { name: "12月2日", exact: true });
  const note = page
    .locator(".journal-body")
    .getByText("跨月后的记录", { exact: true });
  const novemberNote = page
    .locator(".journal-body")
    .getByText("十一月最后的记录", { exact: true });
  await expect(note).toBeVisible();
  await activate(first);
  await expect(note).toBeHidden();
  await expect(later).toBeVisible();
  await activate(december);
  await expect(later).toBeHidden();
  await expect(novemberNote).toBeVisible();
  await page.reload();
  await expect(december).toHaveAttribute("aria-expanded", "false");
  await activate(december);
  await expect(first).toHaveAttribute("aria-expanded", "false");
  await expect(later).toBeVisible();
  await activate(
    page
      .getByRole("group", { name: "随想记视图" })
      .getByRole("button", { name: "待整理", exact: true }),
  );
  await expect(note).toBeVisible();
  await activate(december);
  await expect(note).toBeHidden();
  await expect(novemberNote).toBeVisible();
});

test("A12 — schedule list shows all upcoming dates without gaps", async ({
  page,
  host,
}, testInfo) => {
  const today = todayIn("Asia/Shanghai");
  const week = addDays(today, 4);
  const far = addDays(today, 72);
  const { db, create, send } = scenario(
    openDatabase(join(host.dataDir, "planner.sqlite")),
  );
  send({ kind: "settings", timezone: "Asia/Shanghai" });
  const project = create("研究计划");
  create("整理实验数据", {
    parentId: project,
    plannedDate: today,
    dueDate: today,
  });
  create("整理本周议程", { parentId: project, plannedDate: today });
  const waiting = create("确认反馈", { parentId: project });
  send({ kind: "wait", id: waiting });
  send({
    kind: "update",
    id: waiting,
    fields: { followupDate: week },
    base: { followupDate: null },
  });
  create("查看文献清单", { parentId: project, plannedDate: week });
  create("撰写阶段报告", { parentId: project, dueDate: far });
  create("已逾期的事项", { parentId: project, dueDate: addDays(today, -1) });
  db.close();
  const activate = (target: Locator) =>
    testInfo.project.use.hasTouch ? target.tap() : target.click();
  await ready(page, host.origin);
  await activate(nav(page, "日程"));
  await activate(page.getByRole("button", { name: "列表", exact: true }));
  const cards = page.locator(".agenda-day");
  const dateHeaders = cards.locator("time");
  await expect(cards).toHaveCount(3);
  await expect(dateHeaders.first()).toHaveAttribute("datetime", today);
  await expect(dateHeaders.nth(1)).toHaveAttribute("datetime", week);
  await expect(cards.first().locator("[data-row]")).toHaveCount(2);
  await expect(
    cards.nth(1).getByRole("button", { name: /跟进日 · 跟进/ }),
  ).toBeVisible();
  await expect(
    cards.first().getByRole("button", { name: "研究计划", exact: true }),
  ).toHaveCount(2);
  await expect(
    page
      .getByRole("region", { name: "逾期截止" })
      .getByRole("button", { name: "已逾期的事项", exact: true }),
  ).toBeVisible();
  await expect(dateHeaders.last()).toHaveAttribute("datetime", far);
  await expect(
    cards.last().getByRole("button", { name: "撰写阶段报告", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("schedule-date-cards.png"),
    animations: "disabled",
  });
});

test("A12 — month agenda follows the visible month and date edits", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  const start = todayIn("Asia/Shanghai").slice(0, 7) + "-01";
  const day = addDays(start, 4);
  const later = addDays(start, 14);
  const next = addMonths(day, 1);
  const snapshot = await (
    await page.request.get(host.origin + "/api/bootstrap")
  ).json();
  const response = await page.request.post(host.origin + "/api/agent/apply", {
    headers: { Origin: host.origin },
    data: {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: snapshot.epoch,
      baseRevision: snapshot.revision,
      payload: {
        kind: "agentBatch",
        summary: "Prepare month agenda fixtures",
        actions: [
          ["月初计划", day, day],
          ["月中计划", later, null],
          ["下月计划", next, null],
        ].flatMap(([title, plannedDate, dueDate]) => {
          const id = randomUUID();
          return [
            { kind: "create", id, title },
            {
              kind: "update",
              id,
              fields: { plannedDate, dueDate },
              base: { plannedDate: null, dueDate: null },
            },
          ];
        }),
      },
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  await page.reload();
  await activateControl(nav(page, "日程"));
  await activateControl(
    page.getByRole("button", { name: "月览", exact: true }),
  );
  await activateControl(page.locator(`[data-calendar-date="${day}"]`));
  const agenda = page.locator(".month-agenda");
  const dates = () =>
    agenda
      .locator("time")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("datetime")),
      );
  await expect(
    agenda.getByRole("button", { name: "月初计划", exact: true }),
  ).toBeVisible();
  await expect(row(page, "月初计划")).toHaveCount(2);
  await expect(row(page, "月中计划")).toHaveCount(1);
  await expect(row(page, "下月计划")).toHaveCount(0);
  expect(await dates()).toEqual([day, later]);
  await activateControl(page.locator(`[data-calendar-date="${later}"]`));
  await expect(row(page, "月初计划")).toHaveCount(1);
  await expect(row(page, "月中计划")).toHaveCount(2);
  expect(await dates()).toEqual([day, later]);

  await activateControl(page.getByRole("button", { name: "下一段日期" }));
  await expect(
    agenda.getByRole("button", { name: "下月计划", exact: true }),
  ).toBeVisible();
  expect(await dates()).toEqual([next]);
  await activateControl(
    agenda.locator("[data-row]").getByRole("button", { name: "计划 " + next }),
  );
  const editor = page.getByRole("dialog", { name: "调整日期" });
  await editor.getByLabel("计划日", { exact: true }).fill(later);
  await editor.getByLabel("计划日", { exact: true }).press("Enter");
  await expect(agenda.getByText("这个月没有已安排事项。")).toBeVisible();
  await activateControl(page.getByRole("button", { name: "上一段日期" }));
  await expect(
    agenda.getByRole("button", { name: "下月计划", exact: true }),
  ).toBeVisible();
  expect(await dates()).toEqual([day, later]);
});

test("T12 T22–T26 — CLI loads a file and web edits, selects, applies and undoes it", async ({
  browser,
  page,
  host,
}, testInfo) => {
  await ready(page, host.origin);
  const activate = (control: Locator) =>
    testInfo.project.use.hasTouch ? control.tap() : control.click();
  const due = addDays(
    new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" }),
    3,
  );
  const main = randomUUID(),
    project = randomUUID();
  const start = async () =>
    (await page.request.get(host.origin + "/api/bootstrap")).json();
  const seed = await start();
  const writer = randomUUID();
  const created = await page.request.post(host.origin + "/api/commands", {
    headers: { Origin: host.origin },
    data: {
      clientId: writer,
      commandId: randomUUID(),
      epoch: seed.epoch,
      baseRevision: seed.revision,
      payload: {
        kind: "create",
        id: main,
        title: "既有事项",
        attention: "now",
      },
    },
  });
  expect(created.ok()).toBeTruthy();
  const nextHead = await start();
  expect(
    (
      await page.request.post(host.origin + "/api/commands", {
        headers: { Origin: host.origin },
        data: {
          clientId: writer,
          commandId: randomUUID(),
          epoch: nextHead.epoch,
          baseRevision: nextHead.revision,
          payload: {
            kind: "create",
            id: project,
            title: "资料审阅主线",
            attention: "now",
          },
        },
      })
    ).ok(),
  ).toBeTruthy();
  const before = await start();
  const intent = {
    title: "下周研究安排",
    groups: [
      {
        title: "添加阅读与记录",
        actions: [
          {
            kind: "create",
            title: "阅读建议",
            attention: "next",
            parent: "资料审阅主线",
          },
          {
            kind: "recordCreate",
            body: "报告建议",
            triaged: true,
          },
        ],
      },
      {
        title: "修改已有事项",
        actions: [
          {
            kind: "update",
            item: "既有事项",
            fields: { title: "建议标题", notes: "建议新增说明" },
          },
        ],
      },
      {
        title: "考虑取消",
        actions: [{ kind: "cancel", item: "既有事项" }],
      },
    ],
  };
  const pathname = testInfo.outputPath("next-week.json");
  const contextPath = testInfo.outputPath("context.json");
  const raw = JSON.stringify(intent, null, 2);
  await writeFile(pathname, raw);
  await writeFile(contextPath, JSON.stringify(before));
  const run = promisify(execFile);
  const release = testInfo.outputPath("candidate");
  const prefix = testInfo.outputPath("installed");
  await run("npm", ["run", "--silent", "pack:cli", "--", release]);
  await run("npm", [
    "install",
    "-g",
    "--offline",
    "--no-audit",
    "--no-fund",
    "--prefix",
    prefix,
    join(release, "planner-cli.tgz"),
  ]);
  const { stdout } = await run(
    join(prefix, "bin", "planner"),
    [
      "--server",
      host.origin,
      "changes",
      "load",
      pathname,
      "--context",
      contextPath,
      "--json",
    ],
    { env: { ...process.env, XDG_CONFIG_HOME: testInfo.outputDir } },
  );
  const staged = JSON.parse(stdout);
  const file = staged.file;
  const [createdItem, createdRecord] = file.groups[0].actions;
  const future = createdItem.id;
  const newRecord = createdRecord.id;
  expect(staged.url).toBe("/?changes=pending");
  expect((await start()).revision).toBe(before.revision);
  const changeLink = page.getByRole("button", { name: /待审阅/ });
  await activate(changeLink);
  const panel = page.getByRole("dialog", { name: "审阅变更" });
  const add = panel
    .locator(".change-group")
    .filter({ hasText: "添加阅读与记录" });
  const revise = panel
    .locator(".change-group")
    .filter({ hasText: "修改已有事项" });
  const apply = panel.getByRole("button", { name: /应用所选变更/ });
  await expect(
    panel.getByRole("heading", { name: "资料审阅主线", exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByRole("heading", { name: "既有事项", exact: true }),
  ).toBeVisible();
  await expect(apply).toBeEnabled();
  await activate(add.getByRole("button", { name: "编辑标题", exact: true }));
  await add
    .getByRole("textbox", { name: "标题", exact: true })
    .fill("阅读综述");
  await activate(add.getByRole("button", { name: "完成编辑", exact: true }));
  await activate(add.locator(".change-extra-fields summary").first());
  await activate(add.getByRole("button", { name: "编辑截止日", exact: true }));
  await add.getByLabel("截止日", { exact: true }).fill(due);
  await activate(add.getByRole("button", { name: "完成编辑", exact: true }));
  await activate(
    add.getByRole("button", { name: "编辑记录正文", exact: true }),
  );
  await add
    .getByRole("textbox", { name: "记录正文", exact: true })
    .fill("我修订后的报告");
  await activate(add.getByRole("button", { name: "完成编辑", exact: true }));
  const report = add.locator(".change-member").filter({ hasText: "新增记录" });
  await activate(report.locator(".change-extra-fields summary"));
  await activate(
    report.getByRole("button", { name: "编辑关联事项", exact: true }),
  );
  await activate(
    report.getByRole("button", { name: "添加关联事项", exact: true }),
  );
  await report.getByRole("searchbox").fill("阅读综述");
  await activate(
    report.getByRole("button", {
      name: "资料审阅主线 / 阅读综述",
      exact: true,
    }),
  );
  await report
    .getByRole("combobox", { name: "关联角色 1" })
    .selectOption("source");
  await activate(report.getByRole("button", { name: "完成编辑", exact: true }));
  const titleField = revise.locator(".change-field").filter({
    has: page.getByRole("button", { name: "编辑标题", exact: true }),
  });
  await activate(titleField.getByRole("button", { name: "保留当前值" }));
  await activate(add.getByRole("checkbox"));
  await expect(add.getByRole("checkbox")).not.toBeChecked();
  await panel.getByLabel("筛选").selectOption("ignored");
  await activate(add.getByRole("checkbox"));
  await panel.getByLabel("筛选").selectOption("all");
  await expect(
    add.getByRole("button", { name: "编辑标题", exact: true }),
  ).toHaveText("阅读综述");
  await expect(apply).toBeEnabled();
  expect((await start()).revision).toBe(before.revision);
  const view = async () =>
    (
      await page.request.get(host.origin + "/api/agent/changes/" + file.id)
    ).json();
  await expect
    .poll(async () => (await view()).groups[0].final[0].title)
    .toBe("阅读综述");
  const other = await browser.newContext({ timezoneId: "Asia/Shanghai" });
  try {
    const second = await other.newPage();
    await second.goto(host.origin + "/?changes=pending");
    await expect(
      second.getByRole("button", { name: "编辑截止日", exact: true }),
    ).toHaveText(due);
    await expect(
      second.getByRole("button", { name: "编辑记录正文", exact: true }),
    ).toHaveText("我修订后的报告");
    await expect(
      second.getByRole("button", { name: "编辑关联事项", exact: true }),
    ).toHaveText("资料审阅主线 / 阅读综述（派生来源）");
  } finally {
    await other.close();
  }
  await page.reload();
  await expect(
    panel.getByRole("button", { name: "编辑标题", exact: true }).first(),
  ).toHaveText("阅读综述");
  await expect(apply).toBeEnabled();
  await expect(apply).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: testInfo.outputPath("change-review.png"),
    animations: "disabled",
  });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(apply).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: testInfo.outputPath("change-review-dark.png"),
    animations: "disabled",
  });
  await page.emulateMedia({
    colorScheme: "light",
    reducedMotion: "no-preference",
  });
  await panel
    .locator(".change-review")
    .evaluate((element) => (element.scrollTop = element.scrollHeight));
  await expect(apply).toBeInViewport({ ratio: 1 });
  await activate(apply);
  await expect(panel.getByText("已应用所选变更")).toBeVisible();
  const applied = await start();
  expect(
    applied.items.find(({ id }: { id: string }) => id === future),
  ).toMatchObject({ title: "阅读综述", dueDate: due, parentId: project });
  expect(
    applied.items.find(({ id }: { id: string }) => id === main),
  ).toMatchObject({
    title: "既有事项",
    lifecycle: "open",
    notes: "建议新增说明",
  });
  const record = await (
    await page.request.get(host.origin + "/api/records/" + newRecord)
  ).json();
  expect(record.body).toBe("我修订后的报告");
  expect(record.links).toEqual([{ itemId: future, role: "source" }]);
  expect(await readFile(pathname, "utf8")).toBe(raw);
  await activate(
    panel.getByRole("button", { name: "撤销这批修改", exact: true }),
  );
  await expect.poll(async () => (await start()).items.length).toBe(2);
  await expect.poll(async () => (await view()).groups.length).toBe(1);
});

test("T19 T20 — timeline dates, field-specific editing and undated items", async ({
  page,
  host,
}, testInfo) => {
  await ready(page, host.origin);
  await capture(page, "带两个日期的事项");
  const boot = async () =>
    (await page.request.get(host.origin + "/api/bootstrap")).json();
  await expect.poll(async () => (await boot()).items.length).toBe(1);
  const begin = await boot();
  const today = await page.evaluate(() =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
  );
  const id = begin.items[0].id;
  const project = randomUUID();
  const dated = Array.from({ length: 5 }, (_, index) => ({
    id: randomUUID(),
    title: `同日测试 ${index}`,
  }));
  const further = { id: randomUUID(), title: "跨年安排" };
  const pending = { id: randomUUID(), title: "不设日期的当前事项" };
  const futureDay = addDays(today, 40);
  const updated = await page.request.post(host.origin + "/api/agent/apply", {
    headers: { Origin: host.origin },
    data: {
      clientId: randomUUID(),
      commandId: randomUUID(),
      epoch: begin.epoch,
      baseRevision: begin.revision,
      payload: {
        kind: "agentBatch",
        summary: "Prepare focused timeline fixtures",
        actions: [
          { kind: "create", id: project, title: "日程项目" },
          { kind: "move", id, parentId: project },
          {
            kind: "update",
            id,
            fields: { plannedDate: today, dueDate: today },
            base: { plannedDate: null, dueDate: null },
          },
          ...dated.flatMap(({ id, title }) => [
            { kind: "create", id, title, parentId: project },
            {
              kind: "update",
              id,
              fields: { plannedDate: today },
              base: { plannedDate: null },
            },
          ]),
          { kind: "create", ...further, attention: "next" },
          {
            kind: "update",
            id: further.id,
            fields: { dueDate: futureDay },
            base: { dueDate: null },
          },
          { kind: "create", ...pending, attention: "now" },
        ],
      },
    },
  });
  expect(updated.ok()).toBeTruthy();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await activateControl(nav(page, "日程"));
  await expect(
    page.getByRole("button", { name: "时间线", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const marker = page.getByRole("button", {
    name: new RegExp("带两个日期的事项.*" + today + ".*截止日.*计划日"),
  });
  await expect(marker).toBeVisible();
  const overflow = page.locator(".timeline-overflow summary").first();
  await expect(overflow).toHaveText(/另有 [34] 项/);
  await activateControl(overflow);
  await expect(
    page.getByRole("button", { name: new RegExp(`同日测试 4.*${today}`) }),
  ).toBeVisible();
  await page
    .getByRole("combobox", { name: "主线", exact: true })
    .selectOption(project);
  await expect(page.getByRole("heading", { name: "更远计划" })).toHaveCount(0);
  await page
    .getByRole("combobox", { name: "主线", exact: true })
    .selectOption("");
  await activateControl(
    page
      .locator(".timeline-aux summary")
      .filter({ hasText: futureDay.slice(0, 7) }),
  );
  await expect(
    page.getByRole("button", { name: new RegExp(`跨年安排.*${futureDay}`) }),
  ).toBeVisible();
  await activateControl(
    page.locator(".timeline-aux summary").filter({ hasText: "待定日期" }),
  );
  await expect(
    page.getByRole("button", { name: pending.title, exact: true }),
  ).toBeVisible();
  await activateControl(
    page.getByRole("button", { name: "30 日", exact: true }),
  );
  await expect(marker).toBeVisible();
  await activateControl(
    page.getByRole("button", { name: "7 日", exact: true }),
  );
  await page.screenshot({
    path: testInfo.outputPath("timeline.png"),
    animations: "disabled",
  });
  await activateControl(marker);
  await activateControl(
    page.getByRole("button", { name: "调整计划日", exact: true }),
  );
  await activateControl(
    page.getByRole("dialog").getByRole("button", { name: "清除", exact: true }),
  );
  const currentItem = async () =>
    (await boot()).items.find((item: { id: string }) => item.id === id);
  await expect.poll(async () => (await currentItem()).plannedDate).toBeNull();
  expect((await currentItem()).dueDate).toBe(today);
});

test("T19 — compact timeline removes only empty date columns", async ({
  page,
  host,
}, testInfo) => {
  const today = todayIn("Asia/Shanghai");
  const first = addDays(today, -2);
  const thirtieth = addDays(first, 29);
  const distant = addDays(today, 65);
  const database = join(host.dataDir, "planner.sqlite");
  const initial = scenario(openDatabase(database));
  initial.send({ kind: "settings", timezone: "Asia/Shanghai" });
  const project = initial.create("Z 研究计划", { attention: "now" });
  const other = initial.create("A 协作项目", { attention: "next" });
  initial.create("已过安排", { parentId: other, plannedDate: first });
  initial.create("协作截止", { parentId: other, dueDate: today });
  initial.create("今天的安排", { parentId: project, plannedDate: today });
  initial.create("独立安排", { plannedDate: today });
  initial.create("第三十日截止", { parentId: other, dueDate: thirtieth });
  initial.db.close();

  const activate = (target: Locator) =>
    testInfo.project.use.hasTouch ? target.tap() : target.click();
  await ready(page, host.origin);
  await activate(nav(page, "日程"));
  const options = page.getByRole("group", { name: "时间线尺度" });
  const all = options.getByRole("button", { name: "全部", exact: true });
  const seven = options.getByRole("button", { name: "7 日", exact: true });
  const thirty = options.getByRole("button", { name: "30 日", exact: true });
  const toggle = page.getByRole("button", { name: "紧凑布局", exact: true });
  const grid = page.locator(".timeline-grid");
  const headers = grid.locator("thead time");
  const axis = page.locator(".timeline-scroll");
  const rowHeaders = grid.locator("th[scope=row] button");
  const projectOrder = ["▾ Z 研究计划", "▾ A 协作项目", "▾ 独立事项"];
  const column = (date: string) =>
    grid.locator(`tr > [data-drop-date="${date}"]`).evaluateAll((cells) =>
      cells.map((cell) => ({
        content: cell.innerHTML,
        width: cell.getBoundingClientRect().width,
      })),
    );
  await expect(headers).toHaveCount(7);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(rowHeaders).toHaveText(projectOrder);
  const todayColumn = await column(today);
  await expect(grid.locator(`th[data-drop-date="${today}"] small`)).toHaveText(
    /^今天 · 周/,
  );
  await page.screenshot({
    path: testInfo.outputPath("full-schedule.png"),
    animations: "disabled",
  });
  await activate(toggle);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(rowHeaders).toHaveText(projectOrder);
  await expect(headers).toHaveCount(1);
  await expect(headers.first()).toHaveAttribute("datetime", today);
  expect(await column(today)).toEqual(todayColumn);
  await activate(thirty);
  await expect(headers).toHaveCount(30);
  const thirtiethColumn = await column(thirtieth);
  await expect(
    grid.locator(`th[data-drop-date="${thirtieth}"] small`),
  ).toHaveText(new RegExp(`^${thirtieth.slice(0, 4)} · 周`));
  await activate(toggle);
  await expect(headers).toHaveCount(2);
  await expect(rowHeaders).toHaveText(projectOrder);
  await expect(headers.last()).toHaveAttribute("datetime", thirtieth);
  expect(await column(thirtieth)).toEqual(thirtiethColumn);
  await activate(toggle);
  await expect(headers).toHaveCount(30);
  await activate(seven);
  await expect(headers).toHaveCount(1);
  await activate(all);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(headers).toHaveCount(30);
  await expect(headers.first()).toHaveAttribute("datetime", first);
  await expect(headers.last()).toHaveAttribute("datetime", thirtieth);

  const extended = scenario(openDatabase(database));
  extended.create("远期安排", { parentId: project, plannedDate: distant });
  extended.db.close();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(rowHeaders).toHaveText(projectOrder);
  await expect(headers).toHaveCount(4);
  expect(
    await headers.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("datetime")),
    ),
  ).toEqual([first, today, thirtieth, distant]);
  const distantColumn = await column(distant);
  await activate(toggle);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(headers).toHaveCount(68);
  await expect(headers.last()).toHaveAttribute("datetime", distant);
  await expect(rowHeaders).toHaveText(projectOrder);
  expect(await column(distant)).toEqual(distantColumn);
  await activate(toggle);
  await expect(headers).toHaveCount(4);
  const collaboration = grid.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: /协作项目/ }),
  });
  await expect(
    collaboration
      .locator(`td[data-drop-date="${first}"]`)
      .getByRole("button", { name: /已过安排/ }),
  ).toBeVisible();
  await expect(
    collaboration
      .locator(`td[data-drop-date="${thirtieth}"]`)
      .getByRole("button", { name: /第三十日截止/ }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "更远计划" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "下一段日期" })).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("compact-schedule.png"),
    animations: "disabled",
  });
  const distantMarker = page.getByRole("button", { name: /远期安排.*计划日/ });
  await activate(distantMarker);
  await expect(page.getByRole("dialog", { name: "远期安排" })).toBeVisible();
  await activate(page.getByRole("button", { name: "关闭", exact: true }));

  const many = scenario(openDatabase(database));
  many.send({ kind: "move", id: other, order: "tree", beforeId: project });
  for (let day = 0; day < 12; day++) {
    const mainline = many.create("后续主线 " + day);
    many.create("后续活动 " + day, {
      parentId: mainline,
      plannedDate: addDays(distant, day + 1),
    });
  }
  many.db.close();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(headers).toHaveCount(16);
  await expect(headers.first()).toHaveAttribute("datetime", first);
  await expect(headers.last()).toHaveAttribute(
    "datetime",
    addDays(distant, 12),
  );
  await expect(rowHeaders).toHaveCount(15);
  await expect(rowHeaders.first()).toHaveText("▾ A 协作项目");
  await expect(rowHeaders.nth(1)).toHaveText("▾ Z 研究计划");
  await expect(rowHeaders.last()).toHaveText("▾ 独立事项");
  const frozenColumn = grid.getByRole("columnheader", { name: "主线" });
  const left = await frozenColumn.evaluate(
    (cell) => cell.getBoundingClientRect().left,
  );
  expect(
    await axis.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBeGreaterThan(0);
  await axis.evaluate((element) =>
    element.scrollTo({ left: element.scrollWidth }),
  );
  await expect
    .poll(() => axis.evaluate((element) => element.scrollLeft))
    .toBeGreaterThan(0);
  expect(
    await frozenColumn.evaluate((cell) => cell.getBoundingClientRect().left),
  ).toBeCloseTo(left);
  await activate(page.getByRole("button", { name: /后续活动 11 ·/ }));
  await expect(page.getByRole("dialog", { name: "后续活动 11" })).toBeVisible();
  await activate(page.getByRole("button", { name: "关闭", exact: true }));
  await activate(seven);
  await expect(rowHeaders).toHaveText([
    "▾ A 协作项目",
    "▾ Z 研究计划",
    "▾ 独立事项",
  ]);
  await activate(toggle);
  await expect(headers).toHaveCount(7);
  await expect(page.getByRole("button", { name: "下一段日期" })).toBeVisible();
});

for (const [latency, interrupted] of [
  [0, false],
  [300, false],
  [900, false],
  [900, true],
] as const) {
  test(`Release — one apply click with ${latency} ms HTTP delay${interrupted ? " and lost response" : ""}`, async ({
    page,
    host,
  }, info) => {
    page.setDefaultTimeout(9000);
    await ready(page, host.origin);
    const path = "/api/agent/changes/";
    const json = async (uri: string) =>
      (await page.request.get(host.origin + uri)).json();
    const post = (uri: string, data: object) =>
      page.request.post(host.origin + uri, {
        headers: { Origin: host.origin },
        data,
      });
    const today = new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Shanghai",
    });
    const oldPlan = addDays(today, 1),
      proposed = addDays(today, 3),
      finalPlan = addDays(today, 2),
      due = addDays(today, 4);
    const { epoch, revision } = await json("/api/bootstrap");
    const clientId = randomUUID();
    const item = randomUUID(),
      oldRoot = randomUUID(),
      newRoot = randomUUID(),
      removed = randomUUID();
    const setup = await post("/api/agent/apply", {
      clientId,
      commandId: randomUUID(),
      epoch,
      baseRevision: revision,
      payload: {
        kind: "agentBatch",
        summary: "Timeline setup",
        actions: [
          { kind: "create", id: oldRoot, title: "第一条主线" },
          { kind: "create", id: newRoot, title: "第二条主线" },
          { kind: "create", id: item, title: "项目例会", parentId: oldRoot },
          {
            kind: "update",
            id: item,
            fields: { plannedDate: oldPlan, dueDate: due },
            base: { plannedDate: null, dueDate: null },
          },
          { kind: "create", id: removed, title: "拟取消的保留项目" },
          {
            kind: "update",
            id: removed,
            fields: { plannedDate: today },
            base: { plannedDate: null },
          },
        ],
      },
    });
    expect(setup.ok()).toBeTruthy();
    const prepared = await json("/api/bootstrap");
    const id = randomUUID();
    const loaded = await post(path + "load", {
      id,
      name: "week.json",
      context: { epoch, revision: prepared.revision },
      intent: {
        groups: [
          {
            title: "例会重新安排",
            actions: [
              { kind: "move", item: { id: item }, parent: { id: newRoot } },
              {
                kind: "update",
                item: { id: item },
                fields: { plannedDate: proposed, dueDate: proposed },
              },
            ],
          },
          {
            title: "补一项观察",
            actions: [
              {
                kind: "create",
                title: "记录会议进展",
                parent: { id: newRoot },
                attention: "next",
              },
            ],
          },
          {
            title: "拟议取消",
            actions: [{ kind: "cancel", item: { id: removed } }],
          },
        ],
      },
    });
    expect(loaded.ok()).toBeTruthy();
    const fresh = (await loaded.json()).file.groups[1].actions[0].id;

    let reviewRequests = 0,
      discardNextSubmit = interrupted,
      hideReadback = false,
      disconnect = false;
    const submits: unknown[] = [];
    const delay = () =>
      new Promise((resolve) => setTimeout(resolve, latency / 2));
    await page.route("**" + path + "pending", async (route) => {
      if (hideReadback) await route.abort("failed");
      else await route.continue();
    });
    await page.route("**" + path + "review", async (route) => {
      reviewRequests++;
      const request = route.request().postDataJSON();
      if (disconnect) {
        await route.abort("internetdisconnected");
        return;
      }
      await delay();
      const response = await route.fetch();
      await delay();
      if (request.submit) {
        submits.push(request);
        if (discardNextSubmit) {
          discardNextSubmit = false;
          hideReadback = true;
          await route.abort("failed");
          return;
        }
        hideReadback = false;
      }
      await route.fulfill({ response });
    });
    await page.goto(host.origin + "/?changes=pending");
    const dialog = page.getByRole("dialog", { name: "审阅变更" });
    const group = dialog
      .locator(".change-group")
      .filter({ hasText: "例会重新安排" });
    const preview = dialog.locator(".change-timeline");
    const timeline = preview.locator(".timeline");
    const all = preview.getByRole("button", { name: "全部安排", exact: true });
    const onlyChanges = preview.getByRole("button", {
      name: "仅看变化",
      exact: true,
    });
    const current = preview.getByRole("button", {
      name: "当前安排",
      exact: true,
    });
    const proposedPane = preview.getByRole("button", {
      name: "拟应用安排",
      exact: true,
    });
    const unchanged = timeline.getByText("拟取消的保留项目", { exact: true });
    const meetingDate = (date: string, type: string) =>
      timeline.getByLabel(new RegExp("项目例会 · " + date + " · .*" + type));
    await expect(preview.locator("summary").first()).toHaveText(
      /时间线预览 · 2 项/,
    );
    await activateControl(preview.locator("summary").first());
    await expect(
      preview.getByText(new RegExp("拟应用 第二条主线.*" + proposed)),
    ).toBeVisible();
    await activateControl(current);
    await expect(
      preview.getByText(new RegExp("当前 第一条主线.*" + oldPlan)),
    ).toBeVisible();
    await expect(onlyChanges).toHaveAttribute("aria-pressed", "true");
    await expect(unchanged).toHaveCount(0);
    if (latency === 0) {
      await activateControl(all);
      await expect(unchanged).toBeVisible();
      await expect(meetingDate(oldPlan, "计划日")).toBeVisible();
      await activateControl(proposedPane);
      await expect(unchanged).toBeVisible();
      await expect(meetingDate(proposed, "计划日")).toBeVisible();
      await activateControl(onlyChanges);
      await expect(unchanged).toHaveCount(0);
      await activateControl(all);
    }
    await activateControl(preview.locator("summary").first());

    const dueField = group.locator(".change-field").filter({
      has: page.getByRole("button", { name: "编辑截止日", exact: true }),
    });
    await activateControl(
      dueField.getByRole("button", { name: "保留当前值", exact: true }),
    );
    const freshGroup = dialog
      .locator(".change-group")
      .filter({ hasText: "补一项观察" });
    const includeObservation = freshGroup.getByRole("checkbox");
    await expect(includeObservation).toBeChecked();
    await activateControl(includeObservation);
    await expect(includeObservation).not.toBeChecked();
    await activateControl(includeObservation);
    await expect(includeObservation).toBeChecked();
    const planButton = group.getByRole("button", {
      name: "编辑计划日",
      exact: true,
    });
    await activateControl(planButton);
    const input = group.getByLabel("计划日", { exact: true });
    if (interrupted) {
      disconnect = true;
      await input.fill(addDays(today, 5));
      await expect(
        dialog.getByText("连接中断。已保留本机审阅草稿。"),
      ).toBeVisible();
      await page.reload();
      await expect(planButton).toHaveText(addDays(today, 5));
      await expect(
        dialog.getByText("连接中断。已保留本机审阅草稿。"),
      ).toBeVisible();
      disconnect = false;
      await activateControl(
        dialog.getByRole("button", { name: "重试同步草稿" }),
      );
      await activateControl(planButton);
    }
    const moment = performance.now();
    await input.fill(finalPlan);
    await expect(input).toHaveValue(finalPlan);
    const inputMs = performance.now() - moment;
    await activateControl(
      group.getByRole("button", { name: "完成编辑", exact: true }),
    );
    if (latency === 0) {
      await activateControl(preview.locator("summary").first());
      await expect(all).toHaveAttribute("aria-pressed", "true");
      await expect(meetingDate(finalPlan, "计划日")).toBeVisible();
      await expect(meetingDate(due, "截止日")).toBeVisible();
      await expect(unchanged).toBeVisible();
      await expect(meetingDate(proposed, "计划日")).toHaveCount(0);
      await page.screenshot({
        path: info.outputPath("review-timeline.png"),
        animations: "disabled",
      });
    }
    const apply = dialog.getByRole("button", { name: /应用所选变更/ });
    await expect(apply).toBeEnabled();
    expect(
      (await json("/api/bootstrap")).items.find(
        ({ id }: { id: string }) => id === item,
      ).plannedDate,
    ).toBe(oldPlan);
    const pressed = performance.now();
    await activateControl(apply);
    if (interrupted)
      await activateControl(
        dialog.getByRole("button", { name: "核对上次提交" }),
      );
    await expect(dialog.getByText("已应用所选变更")).toBeVisible();
    const elapsed = performance.now() - pressed;
    const actual = await json("/api/bootstrap");
    expect(actual.revision).toBe(prepared.revision + 1);
    expect(
      actual.items.find(({ id }: { id: string }) => id === item),
    ).toMatchObject({
      parentId: newRoot,
      plannedDate: finalPlan,
      dueDate: due,
    });
    expect(
      actual.items.find(({ id }: { id: string }) => id === removed).lifecycle,
    ).toBe("open");
    expect(
      actual.items.find(({ id }: { id: string }) => id === fresh),
    ).toBeTruthy();
    expect(submits.length).toBe(interrupted ? 2 : 1);
    if (submits.length === 2) expect(submits[0]).toEqual(submits[1]);
    console.log(
      "REVIEW_LATENCY",
      JSON.stringify({
        browser: info.project.name,
        latency,
        interrupted,
        inputMs,
        clickToResultMs: elapsed,
        reviewRequests,
        submitRequests: submits.length,
      }),
    );
    await activateControl(
      dialog.getByRole("button", { name: "关闭", exact: true }),
    );
    await activateControl(nav(page, "日程"));
    await expect(
      page.getByRole("button", {
        name: new RegExp("项目例会.*" + finalPlan + ".*计划日"),
      }),
    ).toBeVisible();
    await page.goto(
      host.origin +
        "/?changes=" +
        (submits[0] as { commandId: string }).commandId,
    );
    await activateControl(dialog.getByRole("button", { name: "撤销这批修改" }));
    await expect
      .poll(
        async () =>
          (await json("/api/bootstrap")).items.find(
            ({ id }: { id: string }) => id === item,
          ).plannedDate,
      )
      .toBe(oldPlan);
  });
}

test("Release — same-field conflict can be explicitly rebased in review", async ({
  page,
  host,
}) => {
  await ready(page, host.origin);
  const base = "/api/agent/changes/";
  const boot = async () =>
    (await page.request.get(host.origin + "/api/bootstrap")).json();
  const post = (uri: string, data: object) =>
    page.request.post(host.origin + uri, {
      headers: { Origin: host.origin },
      data,
    });
  const writer = randomUUID(),
    id = randomUUID(),
    file = randomUUID();
  const command = async (payload: object) => {
    const { epoch, revision } = await boot();
    expect(
      (
        await post("/api/commands", {
          clientId: writer,
          commandId: randomUUID(),
          epoch,
          baseRevision: revision,
          payload,
        })
      ).ok(),
    ).toBeTruthy();
  };
  await command({ kind: "create", id, title: "会前准备" });
  const { epoch, revision } = await boot();
  expect(
    (
      await post(base + "load", {
        id: file,
        name: "review.json",
        context: { epoch, revision },
        intent: {
          title: "改会议标题",
          actions: [
            { kind: "update", item: { id }, fields: { title: "原拟标题" } },
          ],
        },
      })
    ).ok(),
  ).toBeTruthy();
  await command({
    kind: "update",
    id,
    fields: { title: "另一设备修改" },
    base: { title: "会前准备" },
  });
  await page.goto(host.origin + "/?changes=pending");
  const dialogue = page.getByRole("dialog", { name: "审阅变更" });
  await expect(
    dialogue.getByText(
      "生成时 会前准备 · 服务器 另一设备修改 · 拟应用 原拟标题",
    ),
  ).toBeVisible();
  const apply = dialogue.getByRole("button", { name: /应用所选变更/ });
  await expect(apply).toBeDisabled();
  await activateControl(
    dialogue.getByRole("button", { name: "以服务器值为基线重审" }),
  );
  await dialogue
    .getByRole("textbox", { name: "标题", exact: true })
    .fill("人确认的最终标题");
  await activateControl(
    dialogue.getByRole("button", { name: "完成编辑", exact: true }),
  );
  expect((await boot()).items[0].title).toBe("另一设备修改");
  await activateControl(apply);
  await expect(dialogue.getByText("已应用所选变更")).toBeVisible();
  expect((await boot()).items[0].title).toBe("人确认的最终标题");
});

test("shared review groups a pending project across devices and keeps a later batch after partial approval", async ({
  page,
  host,
}, info) => {
  await ready(page, host.origin);
  const base = host.origin + "/api/agent/changes";
  const load = async (intent: object) => {
    const { epoch, revision, reviewRevision } = await (
      await page.request.get(base)
    ).json();
    const response = await page.request.post(base + "/load", {
      headers: { Origin: host.origin },
      data: {
        id: randomUUID(),
        name: "proposal.json",
        intent,
        context: { epoch, revision, reviewRevision },
      },
    });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).file.groups[0];
  };
  const project = await load({
    title: "研究项目建议",
    actions: [{ kind: "create", title: "秋季访谈" }],
  });
  await page.goto(host.origin + "/?changes=pending");
  const panel = page.getByRole("dialog", { name: "审阅变更" });
  const root = panel
    .locator(".change-group")
    .filter({ hasText: "研究项目建议" });
  await activateControl(
    root.getByRole("button", { name: "编辑标题", exact: true }),
  );
  await root
    .getByRole("textbox", { name: "标题", exact: true })
    .fill("秋季调研");
  await activateControl(root.getByRole("button", { name: "完成编辑" }));
  await expect
    .poll(
      async () =>
        (await (await page.request.get(base + "/pending")).json()).groups[0]
          .final[0].title,
    )
    .toBe("秋季调研");
  const child = await load({
    title: "准备访谈",
    actions: [
      {
        kind: "create",
        title: "复核笔记",
        parent: { id: project.actions[0].id },
        dueDate: "2027-02-01",
      },
    ],
  });
  await load({
    title: "下次讨论",
    actions: [{ kind: "recordCreate", body: "下次讨论参考材料" }],
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    panel.getByRole("heading", { name: "秋季调研", exact: true }),
  ).toBeVisible();
  await expect(panel.getByText("需要同时应用 研究项目建议")).toBeVisible();
  const other = panel.getByRole("checkbox", { name: "下次讨论" });
  await activateControl(other);
  const parentBox = panel.getByRole("checkbox", {
    name: "研究项目建议",
    exact: true,
  });
  const childBox = panel.getByRole("checkbox", { name: "准备访谈" });
  await activateControl(parentBox);
  await expect(childBox).not.toBeChecked();
  await activateControl(childBox);
  await expect(parentBox).toBeChecked();
  const apply = panel.getByRole("button", { name: "应用所选变更（2）" });
  await expect(apply).toBeInViewport();
  await page.screenshot({ path: info.outputPath("shared-review.png") });
  await activateControl(apply);
  await expect(panel.getByText("已应用所选变更")).toBeVisible();
  await activateControl(panel.getByRole("button", { name: "关闭" }));
  await expect(page.getByRole("button", { name: "待审阅 1" })).toBeVisible();
  const remaining = await (await page.request.get(base + "/pending")).json();
  expect(remaining.groups.map((g: { title: string }) => g.title)).toEqual([
    "下次讨论",
  ]);
  expect(remaining.draft.selected).toEqual([]);
  const item = await (
    await page.request.get(
      host.origin + "/api/agent/items/" + child.actions[0].id,
    )
  ).json();
  expect(item.item.parentId).toBe(project.actions[0].id);
});
