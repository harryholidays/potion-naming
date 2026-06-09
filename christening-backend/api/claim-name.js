/* =====================================================================
 * THE CHRISTENING — claim-name endpoint
 * ---------------------------------------------------------------------
 * One job: take { email, name } and either
 *   (a) reserve the name globally + write it to the Klaviyo profile  -> 200
 *   (b) tell the page the name was just taken                         -> 409
 *
 * Uniqueness is enforced with an ATOMIC Redis SADD against a single set
 * ("potion:names"). SADD returns 1 only for the first caller to add a
 * given member, so two people accepting the same name at the same moment
 * can never both win — the loser gets a 409 and the page makes them draw
 * again. This is the whole reason a backend exists: a static page cannot
 * guarantee global uniqueness.
 *
 * Deploy target: Vercel (Node serverless). Works on any Node host with
 * minor tweaks. Requires the env vars listed in .env.example.
 * ===================================================================== */

import crypto from "node:crypto";

const {
  UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN,
  KLAVIYO_API_KEY,            // Private API key, starts with "pk_"
  KLAVIYO_PROPERTY = "potion_name",
  LINK_SIGNING_SECRET,       // optional; if set, ?sig= is verified
  ALLOWED_ORIGIN = "*"       // set to your page's origin in production
} = process.env;

const KLAVIYO_REVISION = "2024-10-15";

/* ---------- small Upstash REST helpers (no SDK needed) ---------- */
async function redis(command) {
  const res = await fetch(UPSTASH_REDIS_REST_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command), // e.g. ["SADD", "potion:names", "ember vale"]
  });
  if (!res.ok) throw new Error(`redis ${res.status}`);
  const data = await res.json();
  return data.result;
}

/* ---------- helpers ---------- */
function normalise(name) {
  // Case/space-insensitive key so "Ember Vale" and "ember  vale" collide.
  return String(name).trim().toLowerCase().replace(/\s+/g, " ");
}

function verifySignature(email, sig) {
  if (!LINK_SIGNING_SECRET) return true; // signing disabled
  if (!sig) return false;
  const expected = crypto
    .createHmac("sha256", LINK_SIGNING_SECRET)
    .update(email.trim().toLowerCase())
    .digest("hex");
  // constant-time compare
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

/* ---------- Klaviyo: set a custom property on the profile by email ---------- */
async function writeNameToKlaviyo(email, displayName) {
  const headers = {
    Authorization: `Klaviyo-API-Key ${KLAVIYO_API_KEY}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    revision: KLAVIYO_REVISION,
  };

  // 1) Try to CREATE the profile with the property set.
  const createBody = {
    data: {
      type: "profile",
      attributes: { email, properties: { [KLAVIYO_PROPERTY]: displayName } },
    },
  };
  let r = await fetch("https://a.klaviyo.com/api/profiles/", {
    method: "POST",
    headers,
    body: JSON.stringify(createBody),
  });

  if (r.status === 201) return; // brand-new profile, done

  // 2) Already exists -> Klaviyo returns 409 with the existing profile id.
  if (r.status === 409) {
    const err = await r.json();
    const existingId =
      err?.errors?.[0]?.meta?.duplicate_profile_id ||
      err?.errors?.[0]?.source?.pointer; // fallback, rarely needed
    if (!existingId) throw new Error("klaviyo: no duplicate id returned");

    const patchBody = {
      data: {
        type: "profile",
        id: existingId,
        attributes: { properties: { [KLAVIYO_PROPERTY]: displayName } },
      },
    };
    const p = await fetch(`https://a.klaviyo.com/api/profiles/${existingId}/`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(patchBody),
    });
    if (!p.ok) throw new Error(`klaviyo patch ${p.status}`);
    return;
  }

  throw new Error(`klaviyo create ${r.status}`);
}

/* ---------- handler ---------- */
export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const email = String(body.email || "").trim();
    const sig = String(body.sig || "");
    const rawName = String(body.name || "");

    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.status(400).json({ error: "bad_email" });
    }
    if (!rawName) return res.status(400).json({ error: "no_name" });
    if (!verifySignature(email, sig)) {
      return res.status(403).json({ error: "bad_signature" });
    }

    const key = normalise(rawName);

    // ---- ATOMIC reservation. 1 = we got it, 0 = already taken. ----
    const added = await redis(["SADD", "potion:names", key]);
    if (added === 0) {
      return res.status(409).json({ error: "taken" });
    }

    // ---- Write the chosen (display-cased) name to the profile. ----
    try {
      await writeNameToKlaviyo(email, rawName.trim());
    } catch (e) {
      // Roll back the reservation so the name isn't lost if Klaviyo failed.
      await redis(["SREM", "potion:names", key]).catch(() => {});
      console.error("klaviyo write failed:", e);
      return res.status(502).json({ error: "klaviyo_write_failed" });
    }

    // Optional: keep an email -> name map so you can look it up later.
    await redis(["HSET", "potion:names:byEmail", email.toLowerCase(), rawName.trim()]).catch(() => {});

    return res.status(200).json({ ok: true, name: rawName.trim() });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "server" });
  }
}
