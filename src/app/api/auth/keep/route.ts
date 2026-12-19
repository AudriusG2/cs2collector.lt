import { cookies } from "next/headers";
import { SESSION_COOKIE, createSessionValue, getSessionSteamId, sessionCookieOptions } from "@/lib/session";

/** Pratesia prisijungima, kol puslapis atidarytas (components/KeepSession.tsx) */
export async function POST() {
  const steamId = await getSessionSteamId();
  if (!steamId) return new Response(null, { status: 401 });
  const store = await cookies();
  store.set(SESSION_COOKIE, createSessionValue(steamId), sessionCookieOptions);
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
