import { test, expect } from "@playwright/test";

// Drives the PRD's "Watching the demo" stories end-to-end against a live
// sim host. Each assertion maps to a user story in
// docs/prd/0001-threejs-vda5050-warehouse-sim.md.

test("UC1a end-to-end: dispatch → drive → pick → drop → charge", async ({ page }) => {
  page.on("pageerror", (e) => console.error("[page error]", e));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[page console]", m.text());
  });

  await page.goto("/");

  // user story 1 — page renders.
  await expect(page.locator("#hmi")).toBeVisible();

  // user story 15 — Master state visible. Master publishes "READY" on startup.
  await expect(page.locator("#masterState")).toHaveText("READY", { timeout: 20_000 });
  const dispatchBtn = page.locator("#dispatchBtn");
  await expect(dispatchBtn).toBeEnabled();

  // user story 12 — HMI shows the AMR serial.
  await expect(page.locator("#hmiSerial")).toHaveText("MiR-01");

  // Fire the dispatch (user story 5).
  await dispatchBtn.click();

  // user story 17 — assignment_results.decision ACCEPTED arrives.
  await expect(page.locator("#toast")).toContainText("ACCEPTED", { timeout: 10_000 });

  // user story 6 — AMR transitions to MOVING then DOCKING.
  await expect(page.locator("#hmiMode")).toHaveText(/MOVING|DOCKING/, { timeout: 15_000 });

  // user stories 9 & 10 — pick at Storage Dock, then drop at LabAuto Dock.
  await expect(page.locator("#hmiLast")).toHaveText("Storage-Pickup-Dock-01", { timeout: 60_000 });
  await expect(page.locator("#hmiLoad")).toContainText("cart-uc1a-001", { timeout: 30_000 });

  await expect(page.locator("#hmiLast")).toHaveText("LabAuto-Dropoff-Dock-01", { timeout: 60_000 });
  await expect(page.locator("#hmiLoad")).toHaveText("—", { timeout: 30_000 });

  // user story 11 — return to charger, mode CHARGING.
  await expect(page.locator("#hmiLast")).toHaveText("ChargingPoint-01", { timeout: 60_000 });
  await expect(page.locator("#hmiMode")).toHaveText("CHARGING", { timeout: 15_000 });

  // user story 33 — battery is being topped up (>80% near end of run).
  const pctText = await page.locator("#hmiBatteryPct").innerText();
  const pct = parseFloat(pctText);
  expect(pct).toBeGreaterThan(80);
});
