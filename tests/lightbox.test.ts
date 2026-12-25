// Runs the built extension in headless Firefox on small stand-in pages. Every request is
// answered here, so nothing reaches the real sites. `bun run test` builds first.
// Set FIREFOX to use another binary, or LIGHTBOX_EXT to test another build.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

const link = (name: string) => `<p><a target="_blank" href="/o/r/${name}.svg"><img src="/o/r/${name}.svg" width="80" height="60" alt="${name}"></a></p>`;
const body = `<div class="markdown-body">${link("wide")}${link("tall")}${link("viewbox")}</div>`;
const page = `<!doctype html><body>${body}<div style="height:3000px"></div></body>`;
const svg = (attrs: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><rect width="100%" height="100%" fill="teal"/></svg>`;
const IMAGES: Record<string, string> = {
  wide: svg('width="1600" height="1400"'),
  "tall": svg('width="300" height="1200"'),
  viewbox: svg('viewBox="0 0 400 200"'),
};

let browser: Browser;
let tab: Page;

beforeAll(async () => {
  browser = await puppeteer.launch({ browser: "firefox", executablePath: process.env.FIREFOX ?? "/usr/bin/firefox", headless: true });
  await browser.installExtension(resolve(process.env.LIGHTBOX_EXT ?? "dist/extension"));
  tab = (await browser.pages())[0] ?? await browser.newPage();
  await tab.setViewport({ width: 1200, height: 800 });
  await tab.setCacheEnabled(false);
  await tab.setRequestInterception(true);
  tab.on("request", (req) => {
    const name = new URL(req.url()).pathname.match(/\/([\w-]+)\.svg$/)?.[1];
    if (!name) return void req.respond({ status: 200, contentType: "text/html", body: page });
    void req.respond({ status: 200, contentType: "image/svg+xml", headers: { "cache-control": "no-store" }, body: IMAGES[name] }).catch(() => {}); // the tab may have moved on
  });
}, 60_000);
afterAll(() => browser?.close(), 30_000);

beforeEach(async () => {
  await tab.goto("https://github.com/o/r");
}, 20_000);

const state = () =>
  tab.evaluate(() => {
    const overlay = document.querySelector(".gil-open-state");
    const image = overlay?.querySelector<HTMLImageElement>(".gil-image");
    const box = image?.getBoundingClientRect();
    return {
      open: !!overlay && overlay.getClientRects().length > 0,
      locked: getComputedStyle(document.documentElement).overflowY === "hidden",
      count: overlay?.querySelector(".gil-count")?.textContent,
      size: box && [Math.round(box.width), Math.round(box.height)],
      focus: document.activeElement?.closest(".gil-backdrop") ? document.activeElement.className : document.activeElement?.tagName,
      backdrops: document.querySelectorAll(".gil-backdrop").length,
    };
  });
const open = async (name: string) => {
  await tab.click(`img[alt="${name}"]`);
  await tab.waitForFunction(() => document.querySelector<HTMLImageElement>(".gil-open-state .gil-image")?.style.width, { timeout: 5000 });
};

test("opens fitted to the window, steps with the arrow keys and closes with Escape", async () => {
  await open("wide");
  expect(await state()).toMatchObject({ open: true, locked: true, count: "1 / 3", size: [768, 672] });
  await tab.keyboard.press("ArrowLeft");
  expect((await state()).count).toBe("3 / 3");
  await tab.keyboard.press("Escape");
  expect(await state()).toMatchObject({ open: false, locked: false, backdrops: 0 });
}, 20_000);

test("an SVG with only a viewBox is visible", async () => {
  await tab.click('img[alt="viewbox"]');
  await Bun.sleep(300);
  expect((await state()).size![0]).toBeGreaterThan(100);
}, 20_000);

test("opens again after the page replaces its body", async () => {
  await open("wide");
  await tab.keyboard.press("Escape");
  await tab.evaluate((html) => {
    const next = document.createElement("body");
    next.innerHTML = html;
    document.body.replaceWith(next);
  }, body);
  await tab.click('img[alt="wide"]');
  await Bun.sleep(300);
  expect((await state()).open).toBe(true);
}, 20_000);

test("key combinations stay with the browser", async () => {
  await open("wide");
  await tab.keyboard.down("Alt");
  await tab.keyboard.press("ArrowRight");
  await tab.keyboard.up("Alt");
  expect((await state()).count).toBe("1 / 3");
}, 20_000);

test("Tab stays on the overlay's controls and focus returns to the page", async () => {
  await open("wide");
  expect((await state()).focus).toStartWith("gil-backdrop");
  const seen: string[] = [];
  for (let i = 0; i < 5; i++) {
    await tab.keyboard.press("Tab");
    seen.push((await state()).focus!);
  }
  expect(seen.map((c) => c.split(" ").at(-1)!)).toEqual(["gil-open", "gil-close", "gil-prev", "gil-next", "gil-open"]);
  await tab.keyboard.press("Escape");
  expect((await state()).focus).toBe("A");
}, 20_000);

test("sideways wheel movement does not zoom out", async () => {
  await open("wide");
  await tab.click(".gil-image");
  const zoomed = (await state()).size;
  await tab.mouse.wheel({ deltaX: 120 });
  await Bun.sleep(150);
  expect((await state()).size).toEqual(zoomed);
}, 20_000);

test("replacing the body while open restores the page's overflow before and after reopening", async () => {
  await tab.evaluate(() => (document.documentElement.style.overflow = "auto"));
  const overflow = () => tab.evaluate(() => document.documentElement.style.overflow);
  for (const immediate of [false, true]) {
    await open("wide");
    await tab.evaluate(({ body, immediate }) => {
      const next = document.createElement("body");
      next.innerHTML = body;
      document.body.replaceWith(next);
      if (immediate) next.querySelector("img")!.click();
    }, { body, immediate });
    if (!immediate) {
      expect(await overflow()).toBe("auto");
      await open("wide");
    }
    expect((await state()).open).toBe(true);
    await tab.keyboard.press("Escape");
    expect(await overflow()).toBe("auto");
  }
}, 20_000);

test("closing after replacement preserves a single overflow axis and its priority", async () => {
  await tab.evaluate(() => document.documentElement.style.setProperty("overflow-y", "scroll", "important"));
  await open("wide");
  await tab.evaluate(() => {
    document.body.replaceWith(document.createElement("body"));
    window.dispatchEvent(new Event("popstate"));
  });
  const result = await tab.evaluate(() => {
    const style = document.documentElement.style;
    return [style.overflowX, style.overflowY, style.getPropertyPriority("overflow-y")];
  });
  expect(result).toEqual(["", "scroll", "important"]);
}, 20_000);

test("removing the backdrop from the same body unlocks scrolling and releases the keyboard", async () => {
  await tab.evaluate(() => {
    window.addEventListener("keydown", (e) => (document.body.dataset.keys += e.key));
  });
  for (const clearBody of [false, true]) {
    await open("wide");
    await tab.evaluate((clear) => {
      document.body.dataset.keys = "";
      if (clear) document.body.innerHTML = "";
      else document.querySelector(".gil-backdrop")!.remove();
    }, clearBody);
    expect(await state()).toMatchObject({ open: false, locked: false, backdrops: 0 });
    for (const key of ["ArrowLeft", "ArrowRight", "Escape", "Tab"] as const) await tab.keyboard.press(key);
    expect(await tab.evaluate(() => document.body.dataset.keys)).toBe("ArrowLeftArrowRightEscapeTab");
  }
}, 20_000);
