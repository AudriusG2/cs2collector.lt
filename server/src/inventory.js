/**
 * Viesas Steam inventorius svetainei (be prisijungimo).
 *
 * Steam riboja uzklausas pagal IP, todel:
 *  - sekmingas atsakymas laikomas tik atmintyje ir ne ilgiau kaip 15 min (tada istrinamas);
 *  - vienodos vienu metu atejusios uzklausos sujungiamos i viena;
 *  - tarp uzklausu i Steam daromas tarpas.
 */
const FRESH_MS = 15 * 60 * 1000;
const GAP_MS = 1_500;
const MAX_WAIT_MS = 15_000; // ilgesnes eiles nelaukiam — svetaine vis tiek nutrauktu uzklausa
const MAX_CACHE = 100; // ~150 KB vienam inventoriui

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://steamcommunity.com/",
};

const cache = new Map(); // steamId -> { at, body }
const inflight = new Map(); // steamId -> Promise
let nextSlot = 0;

setInterval(() => {
  const now = Date.now();
  for (const [id, c] of cache) if (now - c.at >= FRESH_MS) cache.delete(id);
}, 60_000).unref();

const fail = (status, error) => ({ status, body: JSON.stringify({ error }) });

async function load(steamId) {
  const now = Date.now();
  const wait = Math.max(0, nextSlot - now);
  if (wait > MAX_WAIT_MS) return fail(429, "Per daug uzklausu");
  nextSlot = now + wait + GAP_MS;
  if (wait) await new Promise((r) => setTimeout(r, wait));

  try {
    const res = await fetch(`https://steamcommunity.com/inventory/${steamId}/730/2?l=english&count=2000`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.text();
    if (res.ok) {
      cache.delete(steamId); // kad atnaujintas irasas atsidurtu gale (seniausi metami pirmi)
      cache.set(steamId, { at: Date.now(), body });
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      return { status: 200, body };
    }
    // Vartotojas inventoriu paslepe — seno neberodom
    if (res.status === 403) {
      cache.delete(steamId);
      return fail(403, "Privatus");
    }
    console.error("Steam inventorius: HTTP", res.status);
    return fail(res.status === 401 ? 429 : res.status, "Steam klaida");
  } catch (err) {
    console.error("Steam inventorius:", err?.message || err);
    return fail(502, "Steam nepasiekiamas");
  }
}

/** @returns {Promise<{status: number, body: string}>} */
export function getInventory(steamId) {
  const cached = cache.get(steamId);
  if (cached && Date.now() - cached.at < FRESH_MS) return Promise.resolve({ status: 200, body: cached.body });
  let p = inflight.get(steamId);
  if (!p) {
    p = load(steamId).finally(() => inflight.delete(steamId));
    inflight.set(steamId, p);
  }
  return p;
}
