
const DAILY_LIMIT = 15;
const RESET_HOUR = 1;
const RESET_MINUTE = 30;
const TIME_ZONE = "Asia/Colombo";
const UPSTREAM_URL = "https://freelikes.chamaa.dev/freelike";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function getSriLankaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);

  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

function getServiceDay(date = new Date()) {
  const p = getSriLankaParts(date);
  let y = Number(p.year);
  let m = Number(p.month);
  let d = Number(p.day);

  const h = Number(p.hour);
  const min = Number(p.minute);

  if (h < RESET_HOUR || (h === RESET_HOUR && min < RESET_MINUTE)) {
    const previous = new Date(Date.UTC(y, m - 1, d) - 86400000);
    y = previous.getUTCFullYear();
    m = previous.getUTCMonth() + 1;
    d = previous.getUTCDate();
  }

  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function getLikesSummary(payload) {
  if (!payload || typeof payload !== "object") return null;

  const oldLikes = Number(payload.LikesBeforeCommand);
  const likesAdded = Number(payload.LikesGivenByAPI);
  const newLikes = Number(payload.LikesAfterCommand);

  if (![oldLikes, likesAdded, newLikes].every(Number.isSafeInteger)) {
    return null;
  }

  if (oldLikes < 0 || likesAdded < 0 || newLikes < 0) return null;

  // Confirm the provider's three values are mathematically consistent.
  if (oldLikes + likesAdded !== newLikes) return null;

  return { oldLikes, likesAdded, newLikes };
}

async function getSlotCount(env) {
  const day = getServiceDay();

  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM claims WHERE day_key = ? AND status = 'success'"
  ).bind(day).first();

  const used = Math.min(DAILY_LIMIT, Number(row?.total || 0));

  return {
    limit: DAILY_LIMIT,
    used,
    remaining: Math.max(0, DAILY_LIMIT - used),
    serviceDay: day
  };
}

async function sendLikes(request, env) {
  if (request.method !== "POST") {
    return json({ message: "Method not allowed." }, 405);
  }

  if (!env.DB || !env.FREE_LIKES_API_KEY) {
    return json({ message: "Backend configuration is incomplete." }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ message: "Invalid request." }, 400);
  }

  const uid = String(body.uid || "").trim();
  const server = String(body.server || "").trim().toUpperCase();
  const deviceId = String(body.deviceId || "").trim();

  if (!/^[0-9]{6,20}$/.test(uid)) {
    return json({ message: "Enter a valid Player UID." }, 400);
  }

  if (server !== "SG") {
    return json({ message: "Only SG server is available." }, 400);
  }

  if (!/^[a-zA-Z0-9-]{20,100}$/.test(deviceId)) {
    return json({ message: "Device ID is missing. Refresh the website." }, 400);
  }

  const day = getServiceDay();
  const now = new Date().toISOString();

  // Check existing successful or processing UID.
  const existing = await env.DB.prepare(
    "SELECT status FROM claims WHERE day_key = ? AND uid = ?"
  ).bind(day, uid).first();

  if (existing) {
    return json({ message: "This UID has already used today's free likes." }, 409);
  }

  // Check whether this device has already claimed today.
  const device = await env.DB.prepare(
    "SELECT uid FROM device_claims WHERE day_key = ? AND device_id = ?"
  ).bind(day, deviceId).first();

  if (device) {
    return json({ message: "This device has already used today's free likes." }, 409);
  }

  // Reserve the UID and daily slot atomically.
  try {
    const reservation = await env.DB.prepare(`
      INSERT INTO claims (day_key, uid, status, created_at)
      SELECT ?, ?, 'processing', ?
      WHERE
        (SELECT COUNT(*) FROM claims WHERE day_key = ?) < ?
        AND NOT EXISTS (
          SELECT 1 FROM claims WHERE day_key = ? AND uid = ?
        )
    `).bind(day, uid, now, day, DAILY_LIMIT, day, uid).run();

    if (reservation.meta?.changes !== 1) {
      return json({ message: "Today's 15 free likes slots are full." }, 429);
    }
  } catch (error) {
    console.error("CLAIM_RESERVATION_ERROR", error);
    return json({ message: "Could not reserve a slot. Try again." }, 503);
  }

  try {
    const upstream = new URL(UPSTREAM_URL);
    upstream.searchParams.set("api_key", env.FREE_LIKES_API_KEY);
    upstream.searchParams.set("uid", uid);
    upstream.searchParams.set("server_name", server);

    const response = await fetch(upstream.toString(), {
      headers: { "Accept": "application/json" }
    });

    const raw = await response.text();
    let payload;

    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("Provider returned invalid JSON.");
    }

    console.log("PROVIDER_RESULT", JSON.stringify({
      httpStatus: response.status,
      providerStatus: payload?.status,
      hasOld: payload?.LikesBeforeCommand !== undefined,
      hasAdded: payload?.LikesGivenByAPI !== undefined,
      hasNew: payload?.LikesAfterCommand !== undefined
    }));

    if (!response.ok || Number(payload?.status) !== 1) {
      await env.DB.prepare(
        "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
      ).bind(day, uid).run();

      return json({ message: "Provider did not confirm a successful request." }, 502);
    }

    const likesSummary = getLikesSummary(payload);

    if (!likesSummary) {
      // Do not display misleading values or automatically retry.
      // Keep the processing claim to avoid an accidental duplicate request.
      return json({
        message: "Provider returned an inconsistent likes result. Please contact support."
      }, 502);
    }

    // Save the successful claim.
    await env.DB.prepare(
      "UPDATE claims SET status = 'success' WHERE day_key = ? AND uid = ? AND status = 'processing'"
    ).bind(day, uid).run();

    // Reserve this device after confirmed success.
    await env.DB.prepare(
      "INSERT INTO device_claims (day_key, device_id, uid, created_at) VALUES (?, ?, ?, ?)"
    ).bind(day, deviceId, uid, now).run();

    const slots = await getSlotCount(env);

    return json({
      message: "Likes provider confirmed success.",
      likesSummary,
      slots
    });

  } catch (error) {
    console.error("SEND_LIKES_ERROR", error);

    // A network failure may happen after the provider processed the request.
    // Keep the claim reserved to prevent accidental duplicate requests.
    return json({
      message: "The result could not be confirmed. Please contact support before retrying."
    }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/send") {
      return sendLikes(request, env);
    }

    if (url.pathname === "/api/slots") {
      if (request.method !== "GET") {
        return json({ message: "Method not allowed." }, 405);
      }

      if (!env.DB) {
        return json({ message: "Database is not configured." }, 503);
      }

      try {
        return json(await getSlotCount(env));
      } catch (error) {
        console.error("SLOTS_ERROR", error);
        return json({ message: "Could not load slots." }, 503);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ message: "API route not found." }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
