import { test, expect } from "@playwright/test";

// Live-mode spec: targets the user's running docker-compose viewer at
// http://localhost:5173 and sim_host at ws://localhost:8765. Skipped by
// default; opt in with `E2E_LIVE=1 npx playwright test uc1a_live`.
//
// Run after a `docker compose restart sim_host` (so the new 0.0.0.0 bind
// takes effect and the WS becomes reachable from the host network).

const LIVE = process.env.E2E_LIVE === "1";
const LIVE_VIEWER = process.env.E2E_LIVE_VIEWER ?? "http://localhost:5173";

test.describe("UC1a live (docker compose)", () => {
  test.skip(!LIVE, "set E2E_LIVE=1 to run against the docker viewer");

  test("connects, dispatches, completes the cycle", async ({ page }) => {
    const consoleErrs: string[] = [];
    page.on("pageerror", (e) => consoleErrs.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrs.push(`console: ${m.text()}`);
    });

    await page.goto(LIVE_VIEWER);

    // Symptom we're chasing: "Sim host unreachable" toast appears when the WS
    // can't open. If the bind fix is live, masterState should resolve to
    // "READY" within a few seconds.
    await expect(page.locator("#masterState")).toHaveText("READY", { timeout: 15_000 });

    const dispatchBtn = page.locator("#dispatchBtn");
    await expect(dispatchBtn).toBeEnabled();
    await dispatchBtn.click();

    await expect(page.locator("#toast")).toContainText("ACCEPTED", { timeout: 10_000 });
    await expect(page.locator("#hmiLast")).toHaveText("Storage-Pickup-Dock-01", { timeout: 60_000 });
    await expect(page.locator("#hmiLoad")).toContainText("cart-uc1a-001", { timeout: 30_000 });
    await expect(page.locator("#hmiLast")).toHaveText("LabAuto-Dropoff-Dock-01", { timeout: 60_000 });
    await expect(page.locator("#hmiLast")).toHaveText("ChargingPoint-01", { timeout: 60_000 });
    await expect(page.locator("#hmiMode")).toHaveText("CHARGING", { timeout: 15_000 });

    if (consoleErrs.length) console.warn("page errors:", consoleErrs);
  });
});
