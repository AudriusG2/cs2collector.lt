import type { NextConfig } from "next";

// Content-Security-Policy nustatoma src/proxy.ts — su nauju nonce kiekvienai uzklausai,
// todel be 'unsafe-inline'. Cia — tik pastovios antrastes.
const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // Vienintelis subdomenas www — irgi tik HTTPS (Vercel). „preload" sąmoningai nededam: jį sunku atšaukti.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
