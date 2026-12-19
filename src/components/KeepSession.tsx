"use client";

import { useEffect } from "react";

const EVERY_MS = 45_000;
let timer: ReturnType<typeof setInterval> | null = null;

async function keep() {
  try {
    const res = await fetch("/api/auth/keep", { method: "POST" });
    if (res.status !== 401) return;
    if (timer) clearInterval(timer);
    timer = null;
    // Prisijungimas baigesi (pvz. kompiuteris miegojo) — neberodom asmeniniu duomenu
    if (window.location.pathname === "/mano") window.location.reload();
  } catch {
    /* laikinas tinklo trikdis — bandom kita karta */
  }
}

/**
 * Prates prisijungima, kol svetaine atidaryta. Laikmatis veikia ir perejus i kita
 * svetaines puslapi, o uzdarius korta dingsta — slapukas nustoja galioti per 2 min.
 */
export function KeepSession() {
  useEffect(() => {
    void keep();
    timer ??= setInterval(keep, EVERY_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void keep();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  return null;
}
