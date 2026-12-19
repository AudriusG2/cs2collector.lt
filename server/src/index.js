#!/usr/bin/env node
/**
 * cs2collector.lt — Storage Unit serveris
 *
 * Parodo QR koda, priima nuskenavima Steam telefono programele ir perskaito
 * vartotojo CS2 saugyklas per zaidimo koordinatoriu. Vartotojui NEREIKIA nieko
 * diegti ar atsisiusti — tik nuskenuoti QR svetaineje.
 *
 * Sauguma:
 *  - Steam prisijungimo raktas (refresh token) laikomas TIK atmintyje ir TIK
 *    tas kelias sekundes, kol skaitomos saugyklos; i diska nerasoma nieko;
 *  - baigus (ar nutraukus) raktas atsaukiamas paciame Steam ir atsijungiama;
 *  - uzdarius puslapi sesija nutraukiama iskart, o jei narsykle nespejo
 *    pranesti — po SEEN_TTL_MS, nes nustoja klausti busenos;
 *  - zurnale nera jokiu asmens duomenu (SteamID, IP, zaidimu, saugyklu turinio);
 *  - kreiptis leidziama tik is leidziamu domenu (CORS allowlist);
 *  - tik skaitymas: jokie daiktai neperkeliami, neparduodami, nekeiciami.
 */
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import QRCode from "qrcode";
import { getInventory } from "./inventory.js";
import { DEF_STORAGE_UNIT, resolveHash } from "./resolve.js";

const require = createRequire(import.meta.url);
const SteamUser = require("steam-user");
const GlobalOffensive = require("globaloffensive");
const { LoginSession, EAuthTokenPlatformType } = require("steam-session");

// Steam bibliotekos gali mesti klaidas asinchroniskai (nutruksta rysys, netiketa bukle).
// Serveris NIEKADA neturi del to nulūžti — viena sesija negali numusti viso proceso.
process.on("uncaughtException", (err) => console.error("uncaughtException:", err?.message || err));
process.on("unhandledRejection", (err) => console.error("unhandledRejection:", err?.message || err));

const PORT = Number(process.env.PORT ?? 8787);
const MAP_URL = process.env.CS2C_MAP_URL ?? "https://cs2collector.lt/item-map.json";
const CS2_APP_ID = 730;
const GC_TIMEOUT_MS = 90_000;
const CLOSED_MESSAGE = "Puslapis uždarytas";
// Lipduko, muzikos, graffiti ir talismano rusies atributai
const KIND_ATTRS = new Set([113, 166, 233, 299, 314, 321]);
const BUSY_MESSAGE = "Tavo Steam paskyra šiuo metu žaidžia. Uždaryk žaidimą ir nuskaityk saugyklas dar kartą.";
const SESSION_TTL_MS = 6 * 60 * 1000; // sesija gyvuoja ne ilgiau nei 6 min
const SEEN_TTL_MS = Number(process.env.SEEN_TTL_MS ?? 20_000); // narsykle klausia kas 2,5 s; nutilo — puslapis uzdarytas
const RESULT_TTL_MS = 15_000; // tiek laukiam, kol narsykle pasiims rezultata
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE ?? 20);

// Vienas IP gali pradeti ne daugiau kaip START_LIMIT sesiju per START_WINDOW_MS,
// kad vienas zmogus negaletu uzimti visu MAX_ACTIVE vietu.
const START_LIMIT = Number(process.env.START_LIMIT ?? 3);
const START_WINDOW_MS = 10 * 60 * 1000;
const startsByIp = new Map(); // ip -> laiku sarasas

// Svetaine (Vercel, src/proxy.ts) persiuncia /api/storage/* cia, tad Fly-Client-IP tada yra
// Vercel serverio IP. Tikraji lankytojo IP svetaine atsiuncia X-Client-IP antrasteje kartu su
// slaptu PROXY_KEY — tik su teisingu raktu ja pasitikim.
const PROXY_KEY = Buffer.from(process.env.PROXY_KEY || "");

function fromProxy(req) {
  const got = Buffer.from(String(req.headers["x-proxy-key"] || ""));
  return PROXY_KEY.length > 0 && got.length === PROXY_KEY.length && timingSafeEqual(got, PROXY_KEY);
}

function clientIp(req) {
  if (fromProxy(req) && req.headers["x-client-ip"]) return String(req.headers["x-client-ip"]);
  // Fly.io proxy pats nustato Fly-Client-IP; kitu antrasciu (X-Forwarded-For) nepasitikim
  return String(req.headers["fly-client-ip"] || req.socket.remoteAddress || "unknown");
}

function allowStart(ip) {
  const now = Date.now();
  const recent = (startsByIp.get(ip) || []).filter((t) => now - t < START_WINDOW_MS);
  if (recent.length >= START_LIMIT) {
    startsByIp.set(ip, recent);
    return false;
  }
  recent.push(now);
  startsByIp.set(ip, recent);
  if (startsByIp.size > 10_000) startsByIp.clear(); // apsauga nuo atminties augimo
  return true;
}

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "https://cs2collector.lt,https://www.cs2collector.lt")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/* ------------------------------------------------------------------ */
/* Daiktu zemelapis (def_index -> market_hash_name)                    */
/* ------------------------------------------------------------------ */
let itemMap = null;
let itemMapAt = 0;
async function getItemMap() {
  if (itemMap && Date.now() - itemMapAt < 6 * 60 * 60 * 1000) return itemMap;
  const res = await fetch(MAP_URL, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Nepavyko gauti daiktų žemėlapio (${res.status})`);
  itemMap = await res.json();
  itemMapAt = Date.now();
  return itemMap;
}

/* ------------------------------------------------------------------ */
/* Sesijos                                                             */
/* ------------------------------------------------------------------ */
/**
 * state: qr → confirming → reading → done | error | expired
 * Reiksmingi laukai atiduodami narsyklei; refreshToken NIEKADA neatiduodamas.
 */
const sessions = new Map();

function publicView(s) {
  return {
    state: s.state,
    qrPng: s.state === "qr" || s.state === "confirming" ? s.qrPng : undefined,
    steamId: s.steamId ?? undefined,
    units: s.units ?? undefined,
    unresolvedCount: s.unresolvedCount || undefined,
    unresolvedSamples: s.unresolvedSamples || undefined,
    error: s.error ?? undefined,
  };
}

/** Pamirsta sesija: istrina rezultata ir, jei dar skaitoma, nutraukia darba (raktas atsaukiamas readCaskets) */
function destroySession(id) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.closed = true;
  try {
    s.login?.cancelLoginAttempt?.();
  } catch {
    /* nieko */
  }
  s.abort?.();
  s.units = s.unresolvedSamples = s.steamId = s.qrPng = null;
}

/**
 * Atsaukia prisijungimo rakta paciame Steam (Authentication.RevokeToken), kad jis
 * nebegaliotu net jei kas nors ji butu nugirdes, ir irenginys neliktu Steam paskyroje.
 * steam-user tokio metodo neturi, todel zinute (token = 1, revoke_action = 2) sudedam patys.
 */
function revokeToken(client, token) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve("be atsakymo"), REVOKE_TIMEOUT_MS);
    const finish = (r) => {
      clearTimeout(t);
      resolve(r);
    };
    client.once("disconnected", () => finish("Steam atjunge"));
    try {
      const tok = Buffer.from(token, "utf8");
      const len = [];
      let n = tok.length;
      for (; n > 127; n >>>= 7) len.push((n & 127) | 128);
      len.push(n);
      const body = Buffer.concat([Buffer.from([0x0a, ...len]), tok, Buffer.from([0x10, REVOKE_PERMANENT])]);
      client._send(
        { msg: EMSG_SERVICE_METHOD_CALL, proto: { target_job_name: "Authentication.RevokeToken#1" } },
        body,
        (_body, header) => finish(header?.proto?.eresult === 1 ? "OK" : `eresult ${header?.proto?.eresult}`),
      );
    } catch (err) {
      finish(err?.message || "klaida");
    }
  });
}
const REVOKE_TIMEOUT_MS = 4_000;
const REVOKE_PERMANENT = 1; // k_EAuthTokenRevokePermanent
const EMSG_SERVICE_METHOD_CALL = 151; // EMsg.ServiceMethodCallFromClient

const isStale = (s, now) => now > s.expiresAt || now - s.lastSeen > SEEN_TTL_MS;

// Periodinis valymas: pasenusios sesijos ir nebereikalingi IP adresai
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (isStale(s, now)) destroySession(id);
  for (const [ip, times] of startsByIp) if (now - times[times.length - 1] > START_WINDOW_MS) startsByIp.delete(ip);
}, 5_000).unref();

async function readCaskets(refreshToken, session) {
  // dataDirectory: null — biblioteka pagal nutylejima raso failus i diska, mums to negalima
  const client = new SteamUser({ autoRelogin: false, dataDirectory: null, saveAppTickets: false });
  const csgo = new GlobalOffensive(client);

  // Diagnostika serverio zurnale: tik busenos, jokiu asmens duomenu
  const tag = session.id.slice(0, 8);
  const log = (...a) => console.log(`[${tag}]`, ...a);

  // Steam/CS2 klaidos ir atsijungimas nutraukia darba is karto su tikra priezastimi.
  // Be siu klausytoju klaida dingdavo, o vartotojas po 90 s matydavo tik „laukimas baigėsi".
  let fail;
  const failed = new Promise((_, reject) => (fail = reject));
  failed.catch(() => {}); // klaida gali ateiti, kai jos dar (ar jau) niekas nelaukia
  client.on("error", (err) => {
    log("Steam klaida:", err?.message, err?.eresult ?? "");
    const replaced = err?.eresult === SteamUser.EResult.LoggedInElsewhere || err?.eresult === SteamUser.EResult.LogonSessionReplaced;
    fail(new Error(replaced ? BUSY_MESSAGE : `Steam: ${err?.message || "nežinoma klaida"}`));
  });
  client.on("disconnected", (eresult, msg) => {
    log("Steam atjunge:", eresult, msg ?? "");
    fail(new Error("Steam nutraukė ryšį — pabandyk dar kartą"));
  });
  csgo.on("error", (err) => {
    log("CS2 klaida:", err?.message, err?.code ?? "");
    fail(new Error(`CS2: ${err?.message || "nežinoma klaida"}`));
  });
  csgo.on("connectionStatus", (status) => log("CS2 koordinatoriaus busena:", status));

  const waitFor = (emitter, event, ms, message) => {
    let t;
    const ok = new Promise((resolve, reject) => {
      t = setTimeout(() => reject(new Error(typeof message === "function" ? message() : message)), ms);
      emitter.once(event, resolve);
    });
    return Promise.race([ok, failed]).finally(() => clearTimeout(t));
  };

  // Uzdarius puslapi skaitymas nutraukiamas is karto
  session.abort = () => fail(new Error(CLOSED_MESSAGE));
  if (session.closed) session.abort();

  const loggedOn = new Promise((resolve) => client.once("loggedOn", () => resolve(true)));
  client.logOn({ refreshToken });
  try {
    await waitFor(client, "loggedOn", 60_000, "Steam neatsako — pabandyk po kelių minučių");
    log("prisijungta prie Steam");
    return await readUnits(client, csgo, session, { log, failed, waitFor });
  } finally {
    // Visada, ir po klaidos ar uzdaryto puslapio: atsaukiam rakta ir atsijungiam.
    // Jei puslapis uzdarytas dar nespejus prisijungti — palaukiam, nes kitaip rakto neatsauktume.
    const on = client.steamID || (await Promise.race([loggedOn, new Promise((r) => setTimeout(r, 10_000, false))]));
    if (on) log("raktas atsauktas:", await revokeToken(client, refreshToken));
    try {
      client.logOff();
    } catch {
      /* nieko */
    }
    csgo.inventory = null;
  }
}

/** Perskaito saugyklas per jau prisijungusi klienta */
async function readUnits(client, csgo, session, { log, failed, waitFor }) {
  const map = await getItemMap();
  session.steamId = client.steamID.getSteamID64();

  // Steam leidzia zaisti tik vienoje vietoje: jei vartotojas dabar zaidzia, CS2 mums neatsakys.
  // Zaidimo neismetam — paprasom ji uzdaryti.
  await Promise.race([new Promise((r) => setTimeout(r, 2_000)), failed]); // playingState ateina iskart po prisijungimo
  if (client.playingState?.blocked) throw new Error(BUSY_MESSAGE);

  client.gamesPlayed([CS2_APP_ID]);
  await waitFor(csgo, "connectedToGC", GC_TIMEOUT_MS, () =>
    client.playingState?.blocked ? BUSY_MESSAGE : "CS2 serveris neatsako. Uždaryk CS2, jei jis įjungtas, ir pabandyk po kelių minučių.",
  );
  log("prisijungta prie CS2 koordinatoriaus");

  const caskets = (csgo.inventory || []).filter((i) => i.def_index === DEF_STORAGE_UNIT);
  const units = [];
  let unresolved = 0;
  const unresolvedSamples = []; // neatpazintu daiktu atributai vertimo klaidoms taisyti (be paskyros duomenu)

  for (const [idx, c] of caskets.entries()) {
    let t;
    const contents = new Promise((resolve, reject) => {
      t = setTimeout(() => reject(new Error("Saugyklos laukimas baigėsi")), GC_TIMEOUT_MS);
      csgo.getCasketContents(c.id, (err, list) => (err ? reject(err) : resolve(list || [])));
    });
    const items = await Promise.race([contents, failed]).finally(() => clearTimeout(t));
    const counts = new Map();
    for (const it of items) {
      const hash = resolveHash(it, map);
      if (!hash) {
        unresolved += 1;
        if (unresolvedSamples.length < 15) {
          unresolvedSamples.push({
            def_index: it.def_index,
            paint_index: it.paint_index ?? null,
            keychains: it.keychains ?? null,
            stickers: it.stickers ?? null,
            attributes: (it.attribute || []).map((a) => ({
              def_index: a.def_index,
              uint32: a.value_bytes?.length >= 4 ? a.value_bytes.readUInt32LE(0) : null,
            })),
          });
        }
        continue;
      }
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
    }
    units.push({
      name: c.custom_name || `Storage Unit ${idx + 1}`,
      items: [...counts].map(([hash, count]) => ({ hash, count })),
    });
  }

  log("saugyklos nuskaitytos");
  // Neatpazintu daiktu RUSYS (be sesijos zymos ir be unikaliu atributu, kaip sablonas ar
  // nusidevejimas) — pagal jas pataisomas resolve.js, o zmogaus is ju nustatyti neimanoma
  const kinds = new Set(
    unresolvedSamples.map((u) => {
      const attrs = u.attributes.filter((a) => KIND_ATTRS.has(a.def_index)).map((a) => `${a.def_index}=${a.uint32}`);
      return [`def ${u.def_index}`, `paint ${u.paint_index}`, ...attrs].join(" ");
    }),
  );
  for (const k of kinds) console.log("neatpazinta daikto rusis:", k);
  return { units, unresolved, unresolvedSamples };
}

async function startSession(session) {
  const login = new LoginSession(EAuthTokenPlatformType.SteamClient);
  login.loginTimeout = 5 * 60 * 1000;
  session.login = login;

  const start = await login.startWithQR();
  session.qrPng = await QRCode.toDataURL(start.qrChallengeUrl, { width: 320, margin: 2 });
  session.state = "qr";

  login.on("remoteInteraction", () => {
    if (session.state === "qr") session.state = "confirming";
  });

  login.on("authenticated", async () => {
    const refreshToken = login.refreshToken;
    login.refreshToken = null;
    session.login = null;
    session.state = "reading";
    try {
      const { units, unresolved, unresolvedSamples } = await readCaskets(refreshToken, session);
      if (session.closed) return; // puslapis uzdarytas — rezultato nebelaikom
      session.units = units;
      session.unresolvedCount = unresolved;
      session.unresolvedSamples = unresolvedSamples;
      session.state = "done";
    } catch (err) {
      console.error(`[${session.id.slice(0, 8)}] nuskaityti nepavyko:`, err?.message || err);
      session.state = "error";
      session.error = err?.message || "Nepavyko perskaityti saugyklų";
    } finally {
      session.abort = null;
      // Baigtos sesijos rezultatas dar palaikomas trumpai, kad narsykle spetu paimti
      session.expiresAt = Math.min(session.expiresAt, Date.now() + RESULT_TTL_MS);
    }
  });

  login.on("timeout", () => {
    if (session.state === "qr" || session.state === "confirming") {
      session.state = "expired";
      session.error = "QR kodas nebegalioja — pradėk iš naujo";
    }
  });

  login.on("error", (err) => {
    session.state = "error";
    session.error = err?.message || "Steam prisijungimo klaida";
  });
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */
function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

const json = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};

const server = createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.writeHead(204).end();

  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/storage/start") {
    // Isvalom pasenusias, kad MAX_ACTIVE riba butu teisinga
    const now = Date.now();
    for (const [id, s] of sessions) if (isStale(s, now)) destroySession(id);
    if (sessions.size >= MAX_ACTIVE) return json(res, 503, { error: "Serveris užimtas, pabandyk po minutės" });
    if (!allowStart(clientIp(req))) return json(res, 429, { error: "Per daug bandymų — pabandyk po kelių minučių" });

    const id = randomUUID();
    const session = { id, state: "starting", lastSeen: now, expiresAt: now + SESSION_TTL_MS };
    sessions.set(id, session);
    try {
      await startSession(session);
    } catch (err) {
      destroySession(id);
      return json(res, 502, { error: err?.message || "Nepavyko pradėti prisijungimo" });
    }
    return json(res, 200, { id, ...publicView(session) });
  }

  // Viesas inventorius svetainei: Steam riboja Vercel ir Cloudflare IP, o sio serverio — ne.
  // Tik su PROXY_KEY, kad nevirstu atviru Steam proxy.
  const inv = url.pathname.match(/^\/api\/inventory\/(7656119\d{10})$/);
  if (req.method === "GET" && inv) {
    if (!fromProxy(req)) return json(res, 404, { error: "Not found" });
    const r = await getInventory(inv[1]);
    res.writeHead(r.status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(r.body);
  }

  const m = url.pathname.match(/^\/api\/storage\/([0-9a-f-]{36})$/);
  if (req.method === "GET" && m) {
    const s = sessions.get(m[1]);
    if (!s) return json(res, 404, { state: "expired", error: "Sesija nebegalioja" });
    s.lastSeen = Date.now();
    return json(res, 200, publicView(s));
  }

  if (req.method === "POST" && m) {
    // Narsykle praso pamirsti sesija: rezultatas paimtas, atsaukta arba puslapis uzdarytas
    destroySession(m[1]);
    return json(res, 200, { ok: true });
  }

  json(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`cs2collector saugyklų serveris klauso :${PORT}`);
  console.log(`Leidžiami domenai: ${ALLOWED_ORIGINS.join(", ")} (+ localhost)`);
});
