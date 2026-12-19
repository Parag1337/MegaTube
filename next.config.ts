import type { NextConfig } from "next";
import { networkInterfaces } from "node:os";

const localIPv4Origins = Object.values(networkInterfaces()).flatMap((addresses) =>
  (addresses ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address),
);

const nextConfig: NextConfig = {
  // Perf investigation: allows a second dev server (separate distDir) so
  // benchmarks run against local Postgres without touching the running one.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  /**
   * Dev-only: allow the dev server's internal resources (HMR websocket,
   * static chunks) to be requested from the LAN/Tailscale origins used to
   * test on real devices (e.g. Android Chrome over the tailnet).
   *
   * Without this, Next.js blocks cross-origin dev requests by default and
   * the phone's client runtime is degraded (dead HMR socket, stale chunks
   * after recompiles), which can make client-side navigation appear dead.
   *
   * This has no effect in production builds.
   */
  allowedDevOrigins: [...new Set([
    "100.84.178.89",
    "100.83.202.21",
    "10.83.202.21",
    "10.93.67.15",
    "10.80.38.164",
    "fedora",
    "127.0.0.1",
    ...localIPv4Origins,
  ])],
};

export default nextConfig;
