import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright-core");

export async function webCheck(base, admin) {
  const browser = await chromium.launch({
    channel: process.env.NERDFLIX_BROWSER || "chrome",
    headless: true,
  });
  const page = await browser.newPage({ serviceWorkers: "block" });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    route
      .request()
      .url()
      .startsWith(base + "/")
      ? route.continue()
      : route.abort(),
  );
  try {
    await page.goto(base + "/#/movies");
    const login = page.getByPlaceholder("Admin token");
    await login.fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await login.waitFor({ state: "hidden" });
    await page.locator('a[href="#/title/1"]').first().click();
    await page.getByRole("button", { name: "Play", exact: true }).first().click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("video")).some((v) => !v.paused && v.currentTime > 0.2),
    );
    await page
      .locator("video:visible")
      .first()
      .evaluate((v) => {
        v.currentTime = 16;
      });
    await page.waitForFunction(
      () => document.querySelector("video").currentTime >= 16 && !document.querySelector("video").seeking,
    );
    const saved = page.waitForResponse(
      (r) => r.url().endsWith("/api/media/1/progress") && r.request().method() === "PUT" && r.ok(),
    );
    await page.keyboard.press("Escape");
    await saved;
    await page.reload();
    await page
      .getByRole("button", { name: /^Resume / })
      .first()
      .click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("video")).some((v) => !v.paused && v.currentTime >= 15),
    );
    await page.keyboard.press("Escape");
    await page.goto(base + "/#/settings");
    await page.getByText("Sign out this browser", { exact: true }).click();
    await login.waitFor();
    assert.deepEqual(errors, []);
    console.log("Web sign-in, browse, play, seek, save, reload, resume and sign-out passed");
  } catch (error) {
    console.error("Page text:", (await page.locator("body").innerText()).slice(0, 350), errors);
    throw error;
  } finally {
    await browser.close();
  }
}
