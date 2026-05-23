import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIM_HOST_PORT = parseInt(process.env.E2E_SIM_HOST_PORT ?? "8766", 10);
const REPO_ROOT = path.resolve(__dirname, "../..");

export default async function globalSetup() {
  // In live mode we target the user's already-running docker sim_host;
  // spawning our own would collide on port 8765 and is unnecessary.
  if (process.env.E2E_LIVE === "1") return;

  const child: ChildProcess = spawn(
    "uv",
    ["run", "python", "-m", "sim_host", "scenarios/blue_ocean/uc1a_smoke_single_amr.yaml"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        SIM_HOST_PORT: String(SIM_HOST_PORT),
        PYTHONUNBUFFERED: "1",
      },
      // Capture stdout so we can wait for the listening line; let stderr pass
      // through so failures are visible.
      stdio: ["ignore", "pipe", "inherit"],
    },
  );

  process.env.__E2E_SIM_HOST_PID = String(child.pid);
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      console.error(`sim host exited early with code ${code}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`sim host did not print a 'listening' line within 20s`)),
      20_000,
    );
    let buf = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      // Forward sim host output for debuggability.
      process.stdout.write(chunk);
      if (buf.includes(`listening on ws://`) && buf.includes(`:${SIM_HOST_PORT}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`sim host exited before listening; code=${code}`));
    });
  });
}
