import { test, expect } from "@playwright/test";

// Drives the PRD's "Watching the demo" stories end-to-end against a live
// sim host. Each assertion maps to a user story in
// docs/prd/0001-threejs-vda5050-warehouse-sim.md.
//
// Tests run in serial order (Playwright default). The "auto-fire" test
// runs first and confirms the scenario stimulus drives UC1a end-to-end.
// The "dispatch click" test runs second, when the AMR is parked at the
// charger and a fresh dispatch must visibly re-run the route.

test("UC1a auto-fire: stimulus drives the full route", async ({ page }) => {
  page.on("pageerror", (e) => console.error("[page error]", e));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[page console]", m.text());
  });

  await page.goto("/");
  await expect(page.locator("#hmi")).toBeVisible();
  await expect(page.locator("#masterState")).toHaveText("READY", { timeout: 20_000 });
  await expect(page.locator("#hmiSerial")).toHaveText("MiR-01");

  await expect(page.locator("#hmiMode")).toHaveText(/MOVING|DOCKING/, { timeout: 15_000 });
  await expect(page.locator("#hmiLast")).toHaveText("Storage-Pickup-Dock-01", { timeout: 60_000 });
  await expect(page.locator("#hmiLoad")).toContainText("cart-uc1a-001", { timeout: 30_000 });
  await expect(page.locator("#hmiLast")).toHaveText("LabAuto-Dropoff-Dock-01", { timeout: 60_000 });
  await expect(page.locator("#hmiLoad")).toHaveText("—", { timeout: 30_000 });
  await expect(page.locator("#hmiLast")).toHaveText("ChargingPoint-01", { timeout: 60_000 });
  await expect(page.locator("#hmiMode")).toHaveText("CHARGING", { timeout: 15_000 });

  const pctText = await page.locator("#hmiBatteryPct").innerText();
  expect(parseFloat(pctText)).toBeGreaterThan(80);
});

test("Dispatch click re-fires UC1a once the AMR is parked", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#masterState")).toHaveText("READY", { timeout: 20_000 });

  // The previous test left the AMR parked at the charger in CHARGING mode.
  // Now clicking Dispatch UC1a must produce a fresh orderId (no dedupe) and
  // visibly re-run the route.
  await expect(page.locator("#hmiMode")).toHaveText("CHARGING", { timeout: 60_000 });

  const dispatchBtn = page.locator("#dispatchBtn");
  await expect(dispatchBtn).toBeEnabled();
  await dispatchBtn.click();

  await expect(page.locator("#toast")).toContainText("ACCEPTED", { timeout: 10_000 });
  await expect(page.locator("#hmiMode")).toHaveText(/MOVING|DOCKING/, { timeout: 15_000 });
  await expect(page.locator("#hmiLast")).toHaveText("Storage-Pickup-Dock-01", { timeout: 60_000 });
});

test("Order Builder: preset + base/horizon slider + Send fires an order", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#masterState")).toHaveText("READY", { timeout: 20_000 });

  await expect(page.locator("#obNodeList .ob-node-pill").first()).toBeVisible({ timeout: 10_000 });

  await page.locator("#obPresetUc1a").click();
  await expect(page.locator("#obSequence li")).toHaveCount(5);
  await expect(page.locator("#obBaseLabel")).toHaveText("5 / 5");

  await page.locator("#obBase").fill("2");
  await expect(page.locator("#obBaseLabel")).toHaveText("2 / 5");

  await page.locator("#obSendBtn").click();
  await expect(page.locator("#toast")).toContainText("Order", { timeout: 6_000 });
});
