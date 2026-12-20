import { networkInterfaces } from "node:os";
import type { NextConfig } from "next";

/**
 * IPv4 addresses currently assigned to this machine (LAN, Tailscale, ...).
 *
 * LAN addresses come from DHCP and change over time (this host has been
 * seen as 10.93.67.15, 10.80.38.164, 10.133.54.115 and 10.40.40.115), so a
 * hardcoded list silently goes stale: any origin not listed gets its
 * dev-only resources (`/_next/*` chunks, HMR) rejected with 403, which
 * leaves client components such as Clerk's <SignIn/> unmounted — the page
 * HTML renders but the Clerk form never appears.
 *
 * Enumerating the machine's own non-loopback IPv4s at dev-server startup
 * keeps `allowedDevOrigins` correct across DHCP changes without opening
 * dev resources to arbitrary internet origins. Dev-only: this option has
 * no effect on production builds.
 */
function localIPv4Addresses(): string[] {
  const addresses: string[] = [];
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const iface of interfaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) {
        addresses.push(iface.address);
      }
    }
  }
  return addresses;
}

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
  allowedDevOrigins: [
    // Previously configured entries (preserved).
    "100.84.178.89",
    "10.93.67.15",
    "10.80.38.164",
    "fedora",
    "127.0.0.1",
    "localhost",
    // Tailscale address of this machine (stable, tailnet-assigned) and the
    // alternate LAN address in use when this was diagnosed (keep it working
    // even when DHCP has since moved the host to a different address).
    "100.83.202.21",
    "10.133.54.115",
    // Tailscale MagicDNS name (stable across DHCP changes; used for the
    // HTTPS phone access path — see scripts/dev-https-cert.sh).
    "fedora.tailda25cd.ts.net",
    // Whatever IPv4s the machine actually has right now (LAN/Tailscale),
    // so the next DHCP change does not break Clerk/dev assets again.
    ...localIPv4Addresses(),
    // RFC1918 private ranges (dev-server startup enumeration goes stale if
    // DHCP reassigns the address while the server is running — observed
    // twice in one session). Segment wildcards; dev-only, no prod effect.
    "10.*.*.*",
    "192.168.*.*",
  ],
};

export default nextConfig;
