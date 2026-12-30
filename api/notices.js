// Personal reminders for the web app. A closed page cannot fire its own
// notifications, so the app sends its reminder plan here and each reminder is
// scheduled with OneSignal for that browser's subscription alone. The app
// keeps the returned ids and sends only what changed on the next sync.
//
// Env: ONESIGNAL_APP_ID, ONESIGNAL_API_KEY (required), SITE_URL, NOTICES_SECRET (optional).

const SITE = (process.env.SITE_URL || "https://rakatain-website.vercel.app").replace(/\/$/, "");
const MAX_ITEMS = 80;
const HORIZON_MS = 5 * 86_400_000;
// Mobile carriers put many people behind one address, so the address limit is
// loose and each subscription has its own, tighter one.
const HOURLY_LIMIT = 60;
const HOURLY_LIMIT_ADDRESS = 1500;
const PARALLEL = 8;
// Past this, what is left is handed back unsent and the app retries it, well
// before the function itself would be cut off mid-way.
const BUDGET_MS = 18_000;
const crypto = require("node:crypto");

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The ids handed back carry a signature tied to the subscription that made
// them, so a caller can only cancel reminders it scheduled itself.
const SIGNED = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{24})$/i;

function sign(subscription, id) {
  const secret = process.env.NOTICES_SECRET || process.env.ONESIGNAL_API_KEY || "";
  return crypto.createHmac("sha256", secret).update(`${subscription}:${id}`).digest("hex").slice(0, 24);
}

// Reminders scheduled before ids were signed live at most five days; until
// they are gone, a plain id is still taken so they can be replaced.
const PLAIN_UNTIL = Date.parse("2027-01-06T00:00:00Z");

function ownedId(subscription, value) {
  const text = String(value || "");
  if (ID.test(text)) return Date.now() < PLAIN_UNTIL ? text : null;
  const match = SIGNED.exec(text);
  if (!match) return null;
  const expected = Buffer.from(sign(subscription, match[1]));
  const given = Buffer.from(match[2].toLowerCase());
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? match[1] : null;
}
const ROUTE = /^\/[a-z0-9/_?=&:.-]{0,80}$/i;

const usage = new Map();

function allowed(key, limit) {
  const hour = new Date().toISOString().slice(0, 13);
  const slot = `${hour}:${key}`;
  const count = (usage.get(slot) || 0) + 1;
  usage.set(slot, count);
  if (usage.size > 20000) usage.clear();
  return count <= limit;
}

function clean(text, max) {
  return String(text || "")
    .replace(/[\u0000-\u0009\u000b-\u001f]/g, " ")
    .slice(0, max)
    .trim();
}

// Opening /api/notices in a browser shows whether the keys work and how many
// notifications the app holds, without revealing keys or content.
async function health() {
  if (!process.env.ONESIGNAL_APP_ID || !process.env.ONESIGNAL_API_KEY) return { configured: false };
  try {
    const r = await onesignal(`/notifications?app_id=${process.env.ONESIGNAL_APP_ID}&limit=1`, { method: "GET" });
    return { configured: true, status: r.ok ? 200 : 403 };
  } catch {
    return { configured: true, status: 0 };
  }
}

async function onesignal(path, init) {
  const response = await fetch(`https://api.onesignal.com${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Key ${process.env.ONESIGNAL_API_KEY}` },
  });
  const text = await response.text();
  return { ok: response.ok, data: text ? JSON.parse(text) : {} };
}

// Older copies of the app send no key of their own. Theirs is made from the
// reminder itself, so the same reminder for the same browser at the same
// minute is only ever scheduled once.
function keyOf(subscription, notice) {
  if (notice.key) return notice.key;
  const h = crypto
    .createHash("sha256")
    .update(`${subscription}|${notice.at}|${notice.title}|${notice.body}|${notice.route}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function create(subscription, notice) {
  return onesignal("/notifications?c=push", {
    method: "POST",
    body: JSON.stringify({
      app_id: process.env.ONESIGNAL_APP_ID,
      target_channel: "push",
      include_subscription_ids: [subscription],
      headings: { en: notice.title, ar: notice.title },
      contents: { en: notice.body, ar: notice.body },
      url: `${SITE}/#${notice.route}`,
      send_after: `${new Date(notice.at).toISOString().slice(0, 19).replace("T", " ")} GMT+0000`,
      // The app keeps one key per reminder across retries and tabs, so a
      // repeated request returns the first notification instead of a second.
      idempotency_key: keyOf(subscription, notice),
    }),
  })
    .then((r) => {
      if (r.ok && r.data.id) return r.data.id;
      console.warn(`notices: create refused: ${JSON.stringify(r.data).slice(0, 300)}`);
      return "";
    })
    .catch((error) => {
      console.warn(`notices: create failed: ${error}`);
      return "";
    });
}

function cancel(id) {
  return onesignal(`/notifications/${id}?app_id=${process.env.ONESIGNAL_APP_ID}`, { method: "DELETE" }).catch(() => null);
}

async function inBatches(items, run) {
  const out = [];
  for (let i = 0; i < items.length; i += PARALLEL) {
    out.push(...(await Promise.all(items.slice(i, i + PARALLEL).map(run))));
  }
  return out;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method === "GET") return res.status(200).json(await health());
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  if (!process.env.ONESIGNAL_APP_ID || !process.env.ONESIGNAL_API_KEY) {
    return res.status(503).json({ error: "unconfigured" });
  }

  let body = req.body || {};
  if (typeof body === "string") {
    try {
      body = JSON.parse(body || "{}");
    } catch {
      return res.status(400).json({ error: "json" });
    }
  }
  const subscription = String(body.subscription || "");
  if (!ID.test(subscription)) return res.status(400).json({ error: "subscription" });

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (!allowed(`s:${subscription}`, HOURLY_LIMIT) || !allowed(`a:${ip}`, HOURLY_LIMIT_ADDRESS)) {
    return res.status(429).json({ error: "limited" });
  }

  const now = Date.now();
  const remove = (Array.isArray(body.remove) ? body.remove : [])
    .slice(0, MAX_ITEMS)
    .map((value) => ownedId(subscription, value))
    .filter(Boolean);
  const add = (Array.isArray(body.add) ? body.add : []).slice(0, MAX_ITEMS).map((n) => ({
    at: Number(n && n.at),
    title: clean(n && n.title, 120),
    body: clean(n && n.body, 600),
    route: ROUTE.test(String(n && n.route)) ? String(n.route) : "/home",
    key: ID.test(String(n && n.key)) ? String(n.key).toLowerCase() : "",
  }));

  await inBatches(remove, cancel);
  const ids = await inBatches(add, (n) =>
    n.title && n.body && n.at > now - 60_000 && n.at < now + HORIZON_MS && Date.now() - now < BUDGET_MS
      ? create(subscription, n)
      : Promise.resolve(""),
  );
  return res.status(200).json({ ids: ids.map((id) => (id ? `${id}.${sign(subscription, id)}` : "")) });
};
