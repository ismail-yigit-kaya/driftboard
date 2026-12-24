/** Measures rendering in a visible browser window, so the real GPU and display are used. */
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApp } from "../server/app.ts";

const app = createApp({ dataDir: "data", distDir: join(import.meta.dirname, "../dist") });
await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/`;
const browser = await chromium.launch({ channel: process.env.BROWSER ?? "chrome", headless: false });
try {
  // One at a time: parallel runs would compete for the GPU.
  for (const [count, gpu] of [[10_000, ""], [100_000, ""], [500_000, ""], [100_000, "webgl2"]] as const) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    await page.goto(`${base}?bench=${count}${gpu && `&gpu=${gpu}`}`);
    await page.waitForFunction(() => "benchResult" in globalThis, null, { timeout: 60_000 });
    console.log(JSON.stringify(await page.evaluate(async () => {
      const info = (await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }))?.info;
      return { ...(globalThis as any).benchResult, adapter: `${info?.vendor} ${info?.architecture}` };
    })));
    if (count === 100_000 && !gpu && process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "bench.png") });
    await page.close();
  }
} finally {
  await browser.close();
  await app.close();
}
