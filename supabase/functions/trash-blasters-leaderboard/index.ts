import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

const origins = new Set([
  "https://fufbla.github.io",
  "https://healthia.me",
  "https://www.healthia.me",
]);
const heroes = new Set(["summy", "sadie", "vee"]);
const runLifetime = 7 * 24 * 60 * 60 * 1000;
const maxBodyBytes = 1024;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const scoresURL = `${Deno.env.get("SUPABASE_URL")}/rest/v1/trash_blaster_scores`;
const scoreFields = "player_name,score,wave,hero";

function sign(payload: string) {
  return createHmac("sha256", serviceKey)
    .update("healthia:trash-blasters:run:v1:")
    .update(payload)
    .digest();
}

function createRun(hero: string) {
  const payload = `${crypto.randomUUID()}.${Date.now()}.${hero}`;
  return `${payload}.${sign(payload).toString("base64url")}`;
}

function readRun(ticket: unknown) {
  if (typeof ticket !== "string" || ticket.length > 120) return null;
  const [id, timestamp, hero, signature, extra] = ticket.split(".");
  if (extra !== undefined || !signature || !/^[\w-]{43}$/.test(signature)) return null;
  const signed = sign(`${id}.${timestamp}.${hero}`);
  const received = Buffer.from(signature, "base64url");
  if (received.length !== signed.length || !timingSafeEqual(received, signed)) return null;
  const elapsed = Date.now() - Number(timestamp);
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= runLifetime
    ? { id, hero, elapsed }
    : null;
}

function plausibleScore(score: number, wave: number, hero: string, elapsed: number) {
  // Full regular waves always award 10 points per enemy. Bosses appear every
  // 10 waves, award 10 points per hit, and add a separate defeat bonus.
  const bosses = Math.floor((wave - 1) / 10);
  let regularPoints = 0;
  for (let prior = 1; prior < wave && prior <= 12; prior++) {
    if (prior !== 10) regularPoints += 70 * (3 + Math.floor((prior - 1) / 3));
  }
  regularPoints += 420 * (Math.max(0, wave - 13) - Math.max(0, bosses - 1));

  const bossHits = 45 * bosses + 10 * bosses * (bosses + 1);
  const bonuses = 100 * bosses + 25 * bosses * (bosses + 1);
  // A boss can be hit by at most one charged attack, worth eight damage.
  const hitDiscount = hero === "vee" ? 0 : 7;
  const previousMin = regularPoints + (bossHits - hitDiscount * bosses) * 10;
  const previousMax = regularPoints + bossHits * 10;

  function isPossible(bonus: number, min: number, max: number) {
    const hitPoints = score - bonus;
    return hitPoints >= min && hitPoints <= max && hitPoints % 10 === 0
      && elapsed >= Math.max(2500, wave * 1500, hitPoints * 5);
  }

  if (wave % 10 !== 0) {
    const maxCurrent = 70 * Math.min(6, 3 + Math.floor((wave - 1) / 3));
    return isPossible(bonuses, previousMin, previousMax + maxCurrent);
  }
  const currentBossHits = 45 + (wave / 10) * 20;
  // A player can lose their last life on the same frame that they beat a boss.
  return isPossible(bonuses, previousMin, previousMax + (currentBossHits - 1) * 10)
    || isPossible(
      bonuses + 100 + wave * 5,
      previousMin + (currentBossHits - hitDiscount) * 10,
      previousMax + currentBossHits * 10,
    );
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("origin");
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    Vary: "Origin",
  });
  if (origin && origins.has(origin)) headers.set("Access-Control-Allow-Origin", origin);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers });

  if (origin && !origins.has(origin)) return json({ error: "origin" }, 403);
  if (request.method === "OPTIONS") {
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "content-type, apikey");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") return json({ error: "method" }, 405);
  if (!serviceKey) return json({ error: "unavailable" }, 503);

  // Bound request sizes even when a client omits Content-Length.
  let body: Record<string, unknown>;
  try {
    const reader = request.body?.getReader();
    if (!reader) return json({ error: "request" }, 400);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let raw = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        return json({ error: "request" }, 413);
      }
      raw += decoder.decode(value, { stream: true });
    }
    body = JSON.parse(raw + decoder.decode());
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "request" }, 400);
    }
  } catch {
    return json({ error: "request" }, 400);
  }

  if (body.action === "start") {
    if (typeof body.hero !== "string" || !heroes.has(body.hero)) {
      return json({ error: "invalid_run" }, 422);
    }
    return json({ ticket: createRun(body.hero) });
  }
  if (body.action !== "submit") return json({ error: "request" }, 400);

  const run = readRun(body.ticket);
  if (!run) return json({ error: "invalid_run" }, 422);
  const { score, wave, name } = body;
  if (typeof score !== "number" || !Number.isSafeInteger(score) || score < 0
      || typeof wave !== "number" || !Number.isInteger(wave) || wave < 1 || wave > run.elapsed / 1500
      || !plausibleScore(score, wave, run.hero, run.elapsed)) {
    return json({ error: "invalid_score" }, 422);
  }
  if (typeof name !== "string" || /[\u0000-\u001f\u007f]/.test(name)) {
    return json({ error: "invalid_name" }, 422);
  }
  const playerName = Array.from(name.trim()).slice(0, 18).join("") || "PLAYER";

  const dbHeaders = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json",
  };
  try {
    const saved = await fetch(`${scoresURL}?on_conflict=run_id&select=${scoreFields}`, {
      method: "POST",
      headers: { ...dbHeaders, Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify({ run_id: run.id, player_name: playerName, score, wave, hero: run.hero }),
      signal: AbortSignal.timeout(7000),
    });
    if (!saved.ok) {
      console.error("Trash Blasters insert failed", saved.status);
      return json({ error: "unavailable" }, 503);
    }
    const [row] = await saved.json();
    if (row) return json({ score: row }, 201);

    const previous = await fetch(`${scoresURL}?run_id=eq.${run.id}&select=${scoreFields}`, {
      headers: dbHeaders,
      signal: AbortSignal.timeout(4000),
    });
    if (previous.ok) {
      const [existing] = await previous.json();
      if (existing) return json({ score: existing });
    }
  } catch {
    console.error("Trash Blasters score storage unavailable");
  }
  return json({ error: "unavailable" }, 503);
});
