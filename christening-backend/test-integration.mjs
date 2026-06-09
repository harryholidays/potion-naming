/* Live smoke test for The Christening backend.
   Reads christening-backend/.env, then exercises Upstash + Klaviyo exactly
   the way claim-name.js does. Prints status only — never secrets. */
import fs from "node:fs";

const env = {};
for (const line of fs.readFileSync(new URL("./.env", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}
const { UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN, KLAVIYO_API_KEY, KLAVIYO_PROPERTY = "potion_name" } = env;

const redis = async (cmd) => {
  const r = await fetch(UPSTASH_REDIS_REST_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) throw new Error(`Upstash HTTP ${r.status}`);
  return (await r.json()).result;
};

const KH = {
  Authorization: `Klaviyo-API-Key ${KLAVIYO_API_KEY}`,
  "Content-Type": "application/json",
  Accept: "application/json",
  revision: "2024-10-15",
};

const TEST_EMAIL = "christening-test@mixpotion.co";
const TEST_NAME = "High Priestess";
const TEST_KEY = "potion:names:__smoketest__";

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => { (cond ? pass++ : fail++); console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  ("+extra+")" : ""}`); };

try {
  // ---- 1. Upstash: atomic uniqueness ----
  await redis(["SREM", TEST_KEY, "claim-a"]).catch(() => {});
  const first = await redis(["SADD", TEST_KEY, "claim-a"]);
  const second = await redis(["SADD", TEST_KEY, "claim-a"]);
  ok("Upstash reachable + atomic SADD (first claim wins)", first === 1 && second === 0, `first=${first}, dup=${second}`);
  await redis(["SREM", TEST_KEY, "claim-a"]);

  // ---- 2. Klaviyo: write custom property via raw API (create -> 409 -> patch) ----
  let wrote = false, profileId = null;
  const create = await fetch("https://a.klaviyo.com/api/profiles/", {
    method: "POST", headers: KH,
    body: JSON.stringify({ data: { type: "profile", attributes: { email: TEST_EMAIL, properties: { [KLAVIYO_PROPERTY]: TEST_NAME } } } }),
  });
  if (create.status === 201) {
    wrote = true; profileId = (await create.json()).data.id;
  } else if (create.status === 409) {
    const err = await create.json();
    profileId = err?.errors?.[0]?.meta?.duplicate_profile_id;
    const patch = await fetch(`https://a.klaviyo.com/api/profiles/${profileId}/`, {
      method: "PATCH", headers: KH,
      body: JSON.stringify({ data: { type: "profile", id: profileId, attributes: { properties: { [KLAVIYO_PROPERTY]: TEST_NAME } } } }),
    });
    wrote = patch.ok;
  }
  ok("Klaviyo key valid + profile write accepted", wrote, `profile ${profileId}`);

  // ---- 3. Klaviyo: read the property back (with additional-fields=properties) ----
  const url = `https://a.klaviyo.com/api/profiles/?filter=${encodeURIComponent(`equals(email,"${TEST_EMAIL}")`)}&additional-fields[profile]=properties`;
  const read = await fetch(url, { headers: KH });
  const body = await read.json();
  const stored = body?.data?.[0]?.attributes?.properties?.[KLAVIYO_PROPERTY];
  ok(`Klaviyo ${KLAVIYO_PROPERTY} persisted and readable`, stored === TEST_NAME, `read back = ${JSON.stringify(stored)}`);
} catch (e) {
  fail++; console.log("ERROR ", e.message);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
