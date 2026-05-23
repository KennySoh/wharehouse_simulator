export default async function globalTeardown() {
  const pid = parseInt(process.env.__E2E_SIM_HOST_PID ?? "0", 10);
  if (!pid) return;
  try {
    // SIGTERM the group so child python under `uv run` also dies.
    process.kill(-pid, "SIGTERM");
  } catch {
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
}
