#!/usr/bin/env node
// 发布页浏览器回归测试（Playwright）。
//
// 需要：Node 18+、playwright-core 与一个无头 Chromium；服务需已运行。
//   npm i playwright-core && npx playwright-core install chromium-headless-shell
//   ARTIFACT_DATA=/tmp/ui-data uvicorn app.main:app --port 8000 &
//   node tests/ui_test.mjs
//
// 覆盖：换卷后点旧行只提示刷新不发包、脱挂/重新挂回原卷同样拒发、
//       刷新后新行下载到正确卷内容、迟到的旧快照不覆盖新结果、换卷不打断在途下载。
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname;
const BASE = process.env.ARTIFACT_URL || "http://127.0.0.1:8000";
const PORT = new URL(BASE).port || "8000";
const spawnServer = !process.env.ARTIFACT_URL;
const DATA = mkdtempSync("/tmp/ui-test-data-");
// 缺省用项目 .venv 里的 Python；可用 PYTHON=... 覆盖
const PYTHON = process.env.PYTHON ||
  (existsSync(new URL("../.venv/bin/python", import.meta.url)) ? new URL("../.venv/bin/python", import.meta.url).pathname : "python3");


let pass = 0, fail = 0;
const fails = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`[PASS] ${name}`); }
  else { fail++; fails.push(`${name}: ${detail}`); console.log(`[FAIL] ${name} — ${detail}`); }
}
const sha = (b) => createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function payload(seed, size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * seed + seed) & 0xff;
  return buf;
}

async function req(method, path, body, raw) {
  const opts = { method, headers: {} };
  if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  if (raw) { opts.headers["Content-Type"] = "application/octet-stream"; opts.body = raw; }
  const r = await fetch(BASE + path, opts);
  return { status: r.status, data: await r.json().catch(() => null) };
}

async function waitServer() {
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(BASE + "/api/status")).ok) return; } catch {}
    await sleep(200);
  }
  throw new Error("服务未就绪");
}

const lastLog = async (page) => {
  const l = await page.$$eval("#log .e", els => els.map(e => e.textContent));
  return l[l.length - 1] || "";
};

// 只关闭自动刷新，其余时间用手动刷新保证时序确定
async function disableAutoRefresh(page) {
  await page.evaluate(() => { document.querySelector("#autoRefresh").checked = false; });
}
async function manualRefreshUntil(page, predicate) {
  for (let i = 0; i < 30; i++) {
    await page.evaluate(() => { window.refresh(); });
    if (await page.evaluate(predicate)) return true;
    await sleep(100);
  }
  return false;
}
const rowBtn = (page) =>
  page.locator("#artBody tr", { hasText: "release.tgz" }).locator("button.dl").first();

async function main() {
  let proc, browser;
  try {
    if (spawnServer) {
      proc = spawn(PYTHON, ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", PORT],
        { cwd: ROOT, env: { ...process.env, ARTIFACT_DATA: DATA }, stdio: "ignore" });
    }
    await waitServer();
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    await page.goto(BASE + "/");
    await disableAutoRefresh(page);

    // 两卷各一份同名不同内容的包
    const name = "release.tgz";
    const v1 = payload(3, 3 * 1024 * 1024);
    const v2 = payload(7, 3 * 1024 * 1024);
    await req("POST", "/api/swap", { volume_id: "vol-1" });
    await req("POST", `/api/artifacts/upload?volume_id=vol-1&filename=${name}`, null, v1);
    await req("POST", "/api/swap", { volume_id: "vol-2" });
    await req("POST", `/api/artifacts/upload?volume_id=vol-2&filename=${name}`, null, v2);
    await req("POST", "/api/swap", { volume_id: "vol-1" });
    await manualRefreshUntil(page,
      () => document.querySelector("#artMeta").textContent.includes("vol-1"));
    check("页面列表显示 vol-1 的行", (await page.textContent("#artMeta")).includes("vol-1"), "");
    const snap1 = JSON.parse(await rowBtn(page).getAttribute("data-snap"));
    check("行按钮携带所属卷号与代号", snap1.volume_id === "vol-1" && snap1.generation > 0,
      JSON.stringify(snap1));

    // 拦截下载 iframe 的导航
    await page.evaluate(() => {
      window.__navUrls = [];
      const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src");
      Object.defineProperty(HTMLIFrameElement.prototype, "src", {
        set(v) { window.__navUrls.push(v); desc.set.call(this, v); },
        get() { return desc.get.call(this); },
      });
    });

    // 另一标签页换卷后，点原列表旧行 -> 只提示刷新，不发包
    await req("POST", "/api/swap", { volume_id: "vol-2" });
    await rowBtn(page).click();
    check("换卷后点旧行提示刷新", (await lastLog(page)).includes("请刷新"), await lastLog(page));
    check("换卷后点旧行没有发起下载",
      (await page.evaluate(() => window.__navUrls.length)) === 0,
      JSON.stringify(await page.evaluate(() => window.__navUrls)));

    // 脱挂后点旧行 -> 只提示刷新
    await req("POST", "/api/unmount");
    await rowBtn(page).click().catch(() => {});
    check("脱挂后点旧行提示刷新", (await lastLog(page)).includes("请刷新"), await lastLog(page));

    // 重新挂回原卷，旧行代号已变 -> 仍旧不发包
    await req("POST", "/api/mount", { volume_id: "vol-1" });
    await page.evaluate(() => { window.__navUrls = []; });
    await rowBtn(page).click().catch(() => {});
    check("重新挂回原卷后旧行仍提示刷新", (await lastLog(page)).includes("请刷新"), await lastLog(page));
    check("重新挂回后点旧行没有发起下载",
      (await page.evaluate(() => window.__navUrls.length)) === 0, "");

    // 刷新后新行可下载，内容为 vol-1 原包
    await manualRefreshUntil(page,
      () => document.querySelector("#artMeta").textContent.includes("vol-1"));
    const done = page.waitForEvent("download", { timeout: 8000 });
    await rowBtn(page).click();
    const dl1 = await done;
    const b1 = readFileSync(await dl1.path());
    check("刷新后新行下载到 vol-1 内容", sha(b1) === sha(v1), `${b1.length}B`);

    // 刷新交错：旧快照先拿到、后交付，不能覆盖新结果
    await req("POST", "/api/swap", { volume_id: "vol-2" });
    await manualRefreshUntil(page,
      () => document.querySelector("#artMeta").textContent.includes("vol-2"));
    await page.evaluate(() => {
      const realFetch = window.fetch;
      window.__held = [];
      window.__holdNext = true;
      window.fetch = async (url, opts) => {
        if (String(url).includes("/api/snapshot") && window.__holdNext) {
          window.__holdNext = false;
          const res = await realFetch(url, opts);        // 立刻取到（vol-2 快照）
          const body = await res.clone().text();
          await new Promise(r => window.__held.push(r)); // 但先扣住不交付
          return new Response(body, { status: res.status, headers: res.headers });
        }
        return realFetch(url, opts);
      };
    });
    await page.evaluate(() => { window.refresh(); });
    await page.waitForFunction(() => window.__held.length === 1, null, { timeout: 5000 });
    await req("POST", "/api/swap", { volume_id: "vol-1" });
    await page.evaluate(() => { window.__holdNext = false; window.refresh(); });
    await page.waitForFunction(
      () => document.querySelector("#artMeta").textContent.includes("vol-1"), null, { timeout: 6000 });
    const metaAfterNew = await page.textContent("#artMeta");
    await page.evaluate(() => window.__held.shift()());
    await sleep(400);
    const metaAfterLate = await page.textContent("#artMeta");
    check("迟到的旧快照不覆盖新结果",
      metaAfterNew.includes("vol-1") && metaAfterLate.includes("vol-1"),
      `new=${metaAfterNew} late=${metaAfterLate}`);

    // 换卷不打断已开始的下载（download 事件代表传输已开始）
    const nextDl = page.waitForEvent("download", { timeout: 8000 });
    await rowBtn(page).click();
    const dl2 = await nextDl;
    await req("POST", "/api/swap", { volume_id: "vol-2" });
    const b2 = readFileSync(await dl2.path());
    check("换卷不影响已开始的下载，传完 vol-1 原包", sha(b2) === sha(v1), `${b2.length}B`);
  } finally {
    if (browser) await browser.close();
    if (proc) proc.kill();
    rmSync(DATA, { recursive: true, force: true });
  }
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  if (fails.length) { console.log("失败项："); for (const f of fails) console.log(" -", f); }
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(2); });
