import { defineConfig } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Sim host (WebSocket only) is started by global-setup.ts on this port so it
// doesn't collide with the docker-compose sim host that may be running on the
// default 8765. The Playwright webServer below only handles vite — Playwright's
// webServer block requires an HTTP probe, which the WS-only sim host can't
// satisfy.
const SIM_HOST_PORT = process.env.E2E_SIM_HOST_PORT ?? "8766";
const VITE_PORT     = process.env.E2E_VITE_PORT     ?? "5174";

export default defineConfig({
  testDir: "./tests",
  timeout: 120_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${VITE_PORT}`,
    trace: "retain-on-failure",
    headless: true,
    launchOptions: {
      // System libs vary across hosts; use the headless shell that ships with
      // playwright's chromium download instead of asking for system chrome.
      channel: undefined,
    },
  },
  globalSetup: path.resolve(__dirname, "tests/global-setup.ts"),
  globalTeardown: path.resolve(__dirname, "tests/global-teardown.ts"),
  // In live mode we lean on the docker viewer at :5173; no need to spin our
  // own vite. The "fresh" mode below uses :5174 to avoid colliding.
  webServer: process.env.E2E_LIVE === "1" ? undefined : {
    command: `npx vite --port ${VITE_PORT} --strictPort`,
    url: `http://localhost:${VITE_PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      VITE_WS_URL: `ws://localhost:${SIM_HOST_PORT}`,
    },
  },
});
