// The interactive /pitch deck in a real headless Chromium (Playwright) against payg-staging in Miniflare:
// keyboard, buttons, progress, counter, deep links, live region, fullscreen, reduced motion, touch swipe,
// the mobile layout and the no-JavaScript fallback, with no console error or CSP violation. Every
// request the page makes is answered in-process by Miniflare's dispatchFetch; any other host is aborted
// and fails the test. Local only: no network, no deploy.
// Needs Playwright's Chromium (`npx playwright install --with-deps chromium`, as in CI).
// Screenshots of every slide (desktop 1280×800 and mobile 390×844) go to a temp dir, or to
// $PAYG_PITCH_SHOTS when set (the PR previews: docs/submission/deck/previews/interactive).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import { buildStagingWorker } from "../src/build.ts";
import { PITCH_SLIDE_COUNT } from "../src/staging/pitch-assets.ts";
import { STAGING, stagingWorkers } from "../src/staging/staging-layout.ts";

// Page-side code runs in the browser; this project compiles without the DOM lib.
const { document, getComputedStyle, getSelection, innerWidth, innerHeight, location } = globalThis as any;
type Element = any;
type HTMLElement = any;

const ORIGIN = STAGING.origin;
const SHOTS = process.env.PAYG_PITCH_SHOTS ?? privateTempDir("payg-pitch-shots-");
const TITLES = ["Cover", "Problem", "Solution", "Architecture", "Existing progress", "Market opportunity", "Founder and roadmap"];

let mf: Miniflare;
let browser: Browser;
const external: string[] = [];

before(async () => {
  const { script, assetsDir } = await buildStagingWorker({ outDir: privateTempDir("payg-pitch-browser-build-") });
  const secrets = {
    INTROSPECT_MASTER: randomBytes(32).toString("base64url"),
    COMPOSITE_SEAL_SECRET: randomBytes(32).toString("base64url"),
  };
  const outboundService = () => new Response("pitch browser test: outbound network refused", { status: 599 });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: stagingWorkers({ script, assetsDir, secrets, env: { PAYG_DEMO_DATA: "0" }, outboundService }),
    } as any),
  );
  await mf.ready;
  browser = await chromium.launch();
  mkdirSync(SHOTS, { recursive: true });
});
after(async () => {
  await browser?.close();
  await mf?.dispose();
});

async function open(path: string, opts: BrowserContextOptions = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...opts });
  await ctx.route("**/*", async (route) => {
    const q = route.request();
    const u = new URL(q.url());
    if (u.origin !== ORIGIN) {
      external.push(q.url());
      return route.abort();
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(q.headers())) if (["accept", "origin"].includes(k)) headers[k] = v;
    const res = (await mf.dispatchFetch(q.url(), { method: q.method(), headers, redirect: "manual" })) as unknown as Response;
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      out[k] = v;
    });
    return route.fulfill({ status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()) });
  });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" || /Content Security Policy/i.test(m.text())) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${ORIGIN}${path}`);
  return { ctx, page, errors };
}

const counter = (p: Page) => p.getByTestId("counter").textContent();
const visibleSlides = (p: Page) =>
  p.$$eval("[data-testid=slide]", (els) => els.map((e, i) => (e.getBoundingClientRect().height > 0 ? i + 1 : 0)).filter(Boolean));
const current = async (p: Page) => {
  const v = await visibleSlides(p);
  assert.equal(v.length, 1, `exactly one slide visible, got ${v}`);
  return v[0];
};
const live = (p: Page) => p.getByTestId("live").textContent();

describe("Pitch deck in Chromium: the interactive /pitch", () => {
  test("keyboard, buttons, progress, counter, live region and deep links; every slide fits its 16:9 canvas", async () => {
    const { ctx, page, errors } = await open("/pitch");
    await page.getByTestId("controls").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("slide").count(), PITCH_SLIDE_COUNT);
    assert.equal(await counter(page), "1 / 7");
    assert.equal(await current(page), 1);
    assert.equal(await live(page), "", "nothing announced on load");
    assert.ok(await page.getByTestId("prev").isDisabled());
    assert.equal(await page.getByTestId("progress").locator("button").count(), 7);

    await page.keyboard.press("ArrowRight");
    assert.equal(await counter(page), "2 / 7");
    assert.equal(await live(page), "Slide 2 of 7: Problem");
    assert.equal(new URL(page.url()).hash, "#slide-2");
    await page.keyboard.press("Space");
    assert.equal(await current(page), 3);
    await page.keyboard.press("ArrowLeft");
    assert.equal(await current(page), 2);
    await page.keyboard.press("Shift+Space");
    assert.equal(await current(page), 1);
    await page.keyboard.press("End");
    assert.equal(await counter(page), "7 / 7");
    assert.ok(await page.getByTestId("next").isDisabled());
    await page.keyboard.press("ArrowRight");
    assert.equal(await current(page), 7, "stops at the last slide");
    await page.keyboard.press("Home");
    assert.equal(await current(page), 1);

    // Controls are real, focusable buttons; Space or Enter on a focused button presses it once.
    await page.getByTestId("next").focus();
    await page.keyboard.press("Space");
    assert.equal(await current(page), 2, "Space on the Next button advances once, not twice");
    await page.keyboard.press("Enter");
    assert.equal(await current(page), 3);
    await page.getByTestId("prev").click();
    assert.equal(await current(page), 2);
    await page.getByTestId("progress").locator("button").nth(4).click();
    assert.equal(await current(page), 5);
    assert.equal(await page.getByTestId("progress").locator("button").nth(4).getAttribute("aria-current"), "step");
    assert.equal(await page.getByTestId("progress").locator("button").nth(4).getAttribute("aria-label"), "Slide 5: Existing progress");
    // Focus is now on that indicator; Space still moves through the deck (and does not re-press it).
    await page.keyboard.press("Space");
    assert.equal(await current(page), 6, "Space advances after a click on a slide indicator");
    await page.keyboard.press("Shift+Space");
    assert.equal(await current(page), 5);

    // Every slide: its title, text (not an image), and nothing overflows the canvas.
    for (let i = 1; i <= PITCH_SLIDE_COUNT; i++) {
      await page
        .getByTestId("progress")
        .locator("button")
        .nth(i - 1)
        .click();
      const slide = page.locator(`#slide-${i}`);
      assert.equal(await counter(page), `${i} / 7`);
      assert.equal(await slide.getAttribute("aria-label"), `${i} of 7: ${TITLES[i - 1]}`);
      const box = await slide.evaluate((e) => {
        const r = e.getBoundingClientRect();
        return { w: r.width, h: r.height, sh: e.scrollHeight, ch: e.clientHeight, sw: e.scrollWidth, cw: e.clientWidth };
      });
      assert.ok(Math.abs(box.w / box.h - 16 / 9) < 0.01, `slide ${i} is 16:9 (${box.w}x${box.h})`);
      assert.ok(box.sh <= box.ch + 1 && box.sw <= box.cw + 1, `slide ${i} content fits: ${JSON.stringify(box)}`);
      assert.ok(((await slide.innerText()) ?? "").length > 40, `slide ${i} has text`);
      await page.waitForTimeout(260);
      await slide.screenshot({ path: join(SHOTS, `desktop-slide-${i}.png`) });
    }
    await page.screenshot({ path: join(SHOTS, "desktop-page.png") });

    // Deep link and hash navigation.
    await page.goto(`${ORIGIN}/pitch#slide-4`);
    assert.equal(await current(page), 4);
    assert.equal(await counter(page), "4 / 7");
    await page.evaluate(() => {
      location.hash = "#slide-6";
    });
    await page.waitForFunction(() => document.getElementById("deck")?.dataset.current === "6");

    // Text is selectable.
    const sel = await page.evaluate(() => {
      const h = document.querySelector("#slide-6 h2") as HTMLElement;
      const r = document.createRange();
      r.selectNodeContents(h);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(r);
      return { text: String(getSelection()), userSelect: getComputedStyle(h).userSelect };
    });
    assert.equal(sel.text, "Agents are starting to pay. Rentals need more.");
    assert.notEqual(sel.userSelect, "none");

    assert.deepEqual(errors, [], "no console error or CSP violation");
    await ctx.close();
  });

  test("fullscreen: the button and F enter and leave it; the canvas fills the screen", async () => {
    const { ctx, page, errors } = await open("/pitch#slide-3");
    const fs = page.getByTestId("fullscreen");
    assert.equal(await fs.getAttribute("aria-pressed"), "false");
    await fs.click();
    await page.waitForFunction(() => document.getElementById("deck")?.dataset.fullscreen === "true");
    const mode = await page.evaluate(() => (document.fullscreenElement?.id === "deck" ? "native" : "overlay"));
    assert.equal(await fs.getAttribute("aria-pressed"), "true");
    assert.equal(await fs.textContent(), "Exit fullscreen");
    const w = await page.locator("#slide-3").evaluate((e) => e.getBoundingClientRect().width);
    const vw = await page.evaluate(() => innerWidth);
    const vh = await page.evaluate(() => innerHeight);
    assert.ok(w >= Math.min(vw - 40, ((vh - 96) * 16) / 9) - 2, `slide fills the screen (${w} of ${vw}x${vh}, ${mode})`);
    await page.keyboard.press("ArrowRight");
    assert.equal(await current(page), 4, "keys work in fullscreen");
    await page.waitForTimeout(260);
    await page.screenshot({ path: join(SHOTS, "desktop-fullscreen.png") });
    await fs.click();
    await page.waitForFunction(() => document.getElementById("deck")?.dataset.fullscreen === "false");
    assert.equal(await page.evaluate(() => document.fullscreenElement), null);
    await page.keyboard.press("f");
    await page.waitForFunction(() => document.getElementById("deck")?.dataset.fullscreen === "true");
    await page.keyboard.press("f");
    await page.waitForFunction(() => document.getElementById("deck")?.dataset.fullscreen === "false");
    console.log(`fullscreen mode in this Chromium: ${mode}`);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  test("mobile 390×844: reflowed cards, no horizontal overflow, touch swipe, every slide", async () => {
    const { ctx, page, errors } = await open("/pitch", {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await page.getByTestId("controls").waitFor({ state: "visible" });
    const cdp = await ctx.newCDPSession(page);
    const swipe = async (x0: number, x1: number) => {
      const y = await page.locator("[data-testid=slide]:visible").evaluate((e) => e.getBoundingClientRect().top + 60);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
      for (let k = 1; k <= 5; k++)
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + ((x1 - x0) * k) / 5, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await swipe(320, 80);
    assert.equal(await current(page), 2, "swipe left: next");
    await swipe(80, 320);
    assert.equal(await current(page), 1, "swipe right: previous");
    await swipe(200, 180);
    assert.equal(await current(page), 1, "a short drag does not change the slide");

    for (let i = 1; i <= PITCH_SLIDE_COUNT; i++) {
      if (i > 1) await page.getByTestId("next").click();
      assert.equal(await counter(page), `${i} / 7`);
      const m = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        vw: innerWidth,
        font: parseFloat(getComputedStyle(document.querySelector(".slide:not([hidden])") as Element).fontSize),
      }));
      assert.ok(m.doc <= m.vw, `slide ${i}: no horizontal overflow (${m.doc} > ${m.vw})`);
      assert.ok(m.font >= 14, `slide ${i}: readable text (${m.font}px)`);
      const slide = page.locator(`#slide-${i}`);
      const overflow = await slide.evaluate(
        (e) => [...e.querySelectorAll("*")].filter((c) => c.getBoundingClientRect().right > e.getBoundingClientRect().right + 1).length,
      );
      assert.equal(overflow, 0, `slide ${i}: nothing sticks out of the card`);
      await page.waitForTimeout(260);
      await slide.screenshot({ path: join(SHOTS, `mobile-slide-${i}.png`) });
    }
    await page.getByTestId("progress").locator("button").first().click();
    const logo = await page.locator(".cover-logo").evaluate((e) => e.getBoundingClientRect().width);
    assert.ok(logo < 100, `cover logo stays small on mobile (${logo}px)`);
    const ctl = await page.getByTestId("controls").evaluate((e) => e.getBoundingClientRect().right);
    assert.ok(ctl <= 390, "controls fit the width");
    await page.getByTestId("fullscreen").click();
    await page.waitForFunction(() => document.getElementById("deck")?.dataset.fullscreen === "true");
    await page.screenshot({ path: join(SHOTS, "mobile-fullscreen.png") });
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  test("reduced motion: no slide animation", async () => {
    const { ctx, page } = await open("/pitch", { reducedMotion: "reduce" });
    await page.keyboard.press("ArrowRight");
    const anim = await page.locator("#slide-2").evaluate((e) => ({ cls: e.className, name: getComputedStyle(e).animationName }));
    assert.equal(anim.name, "none", JSON.stringify(anim));
    await ctx.close();
    const m = await open("/pitch");
    await m.page.keyboard.press("ArrowRight");
    assert.equal(await m.page.locator("#slide-2").evaluate((e) => getComputedStyle(e).animationName), "slide-in");
    await m.ctx.close();
  });

  test("without JavaScript: all seven slides readable, stacked; no controls", async () => {
    const { ctx, page } = await open("/pitch", { javaScriptEnabled: false });
    assert.deepEqual(await visibleSlides(page), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(await page.getByTestId("controls").isVisible(), false);
    assert.equal(await page.getByTestId("pitch-download").getAttribute("href"), "/payg-pitch-deck.pdf");
    await ctx.close();
  });

  test("the landing page still renders and links the deck; nothing left the sandbox", async () => {
    const { ctx, page, errors } = await open("/");
    assert.equal(await page.locator('a[href="/pitch"]').first().isVisible(), true);
    assert.deepEqual(errors, []);
    await ctx.close();
    assert.deepEqual(external, [], "no request to any other host");
  });
});
