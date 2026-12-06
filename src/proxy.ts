import { NextResponse, type NextRequest } from "next/server";

/*
 * 1) Griežta CSP su nonce: kiekvienai užklausai naujas atsitiktinis raktas, todėl
 *    script-src / style-src apsieina be 'unsafe-inline'. Next pats paima nonce iš
 *    užklausos Content-Security-Policy antraštės ir prideda jį savo <script>.
 * 2) /api/storage/* ir /api/stats/* perduodami saugyklų serveriui (Fly) ir lankytojų
 *    skaitikliui (Cloudflare Worker) — naršyklė mato tik cs2collector.lt adresą.
 *    Kartu siunčiamas slaptas PROXY_KEY ir tikrasis lankytojo IP: be jo abu serveriai
 *    matytų tik Vercel IP (bendras visiems lankytojams), ir sugestų IP limitai bei
 *    unikalių lankytojų skaičiavimas.
 */

const STORAGE_UPSTREAM = (process.env.STORAGE_UPSTREAM || "https://cs2collector-storage.fly.dev").replace(/\/$/, "");
const STATS_UPSTREAM = (
  process.env.STATS_UPSTREAM || "https://cs2collector-stats.girgzdysaudrius.workers.dev"
).replace(/\/$/, "");

function upstream(request: NextRequest, target: string) {
  const headers = new Headers(request.headers);
  // Svetainės slapukų išoriniams serveriams nereikia
  headers.delete("cookie");
  const key = process.env.PROXY_KEY;
  if (key) {
    headers.set("x-proxy-key", key);
    // Vercel pats nustato x-real-ip (naršyklės atsiųstos reikšmės neperduoda)
    headers.set("x-client-ip", request.headers.get("x-real-ip") ?? "");
  } else {
    headers.delete("x-proxy-key");
    headers.delete("x-client-ip");
  }
  return NextResponse.rewrite(new URL(target + request.nextUrl.search), { request: { headers } });
}

function withCsp(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const dev = process.env.NODE_ENV === "development";
  const csp = [
    "default-src 'self'",
    // 'unsafe-eval' reikia tik React dev režimui
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'`,
    // Prekių paveikslėliai ir avatarai — Steam CDN; data: — Steam QR kodas iš saugyklų serverio
    "img-src 'self' data: https://*.steamstatic.com",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");

  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname.startsWith("/api/storage/")) return upstream(request, STORAGE_UPSTREAM + pathname);
  if (pathname.startsWith("/api/stats/")) return upstream(request, STATS_UPSTREAM + pathname.slice("/api/stats".length));
  if (pathname.startsWith("/api/")) return NextResponse.next();
  return withCsp(request);
}

export const config = {
  matcher: [
    // Saugyklos ir skaitiklio perdavimas — visada
    "/api/storage/:path*",
    "/api/stats/:path*",
    // Puslapiai — be statinių failų ir be išankstinio įkėlimo (prefetch) užklausų
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
