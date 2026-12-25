// The epix3d.com Worker. It serves the EPIX3D site (dist/, built by scripts/build.mjs: the pages, the
// makers and assets/), the site API (accounts, projects, print orders, Platinum) and, unchanged, the
// image library and E: drive APIs that the Elevated Designs shirt app and the Creative Lab engine use.
// The image library lives in the same Workers KV namespace as the Creative Lab engine's (IMAGES); accounts,
// projects and orders live in their own namespace (ACCOUNTS).
import { handleImages } from "../lib/images.mjs";
import { kvBlobStore } from "../lib/kv-store.mjs";
import { handleDrive } from "../lib/drive.mjs";
import { loadPlateOrder, NAMEPLATE_TAG } from "../lib/plate-order.mjs";
import { ApiError, json as apiJson, errorResponse, sameOrigin } from "../lib/http.mjs";
import { handleAuth } from "../lib/accounts.mjs";
import { handleProjects } from "../lib/projects.mjs";
import { createOrder, listOrders, serveFile, checkExport } from "../lib/orders.mjs";
import { handleWebhook, handleAdminPlatinum } from "../lib/webhook.mjs";
import { handleDesigns } from "../lib/designs.mjs";
import { platinumReady, PLATINUM_VARIANT_ID, PLATINUM_SELLING_PLAN_ID, PLATINUM_PRICE_LABEL, ACCOUNT_PROPERTY, STORE, PLANS, planReady, PRINT_PRICING } from "../lib/shop-config.mjs";

export const HQ_URL = "https://claude.ai/artifact/U8rNeWMPq7NfF7f88AEuPK";

// The Charleston3D store: ordered prints and Platinum check out there, so pages may post to its cart.
// shop.app is Shopify's own hop: the store's /checkout redirects through it, and a browser drops the whole post if it isn't listed.
const CART = "https://charleston3d.com https://www.charleston3d.com https://shop.app";
// Ad measurement (assets/ads.js): Meta and TikTok pixels, loaded only when a pixel id is set and the visitor
// presses Allow. Their script and beacon hosts are allowed here so that choice works.
const ADS_SCRIPT = "https://connect.facebook.net https://analytics.tiktok.com";
const ADS_BEACON = "https://www.facebook.com https://connect.facebook.net https://analytics.tiktok.com https://analytics-ipv6.tiktokw.us";
// Cloudflare Web Analytics (auto-injected beacon) is allowed on every page so visits are counted.
export const SITE_HEADERS = {
  "content-security-policy": `default-src 'self'; script-src 'self' https://static.cloudflareinsights.com ${ADS_SCRIPT}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob: ${ADS_BEACON}; connect-src 'self' https://cloudflareinsights.com ${ADS_BEACON}; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${CART}`,
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};
// The 3D makers (makers/<maker>/) are self-contained pages that load three.js and JSZip from public CDNs
// and run their own inline scripts, so they get their own policy. Every maker can order a print, so every
// maker may post to the Charleston3D cart. Only this site may frame them.
export const MAKER_HEADERS = {
  ...SITE_HEADERS,
  "x-frame-options": "SAMEORIGIN",
  "content-security-policy": `default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://static.cloudflareinsights.com ${ADS_SCRIPT}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' data: blob: https:; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'self' ${CART}`,
};
export const PLATE_HEADERS = MAKER_HEADERS;
// The Photo to 3D Maker runs its 3D engine (ONNX Runtime, WebAssembly and WebGPU) in the visitor's browser,
// which needs WebAssembly compiling: 'wasm-unsafe-eval' allows that and nothing else (no eval of scripts).
export const PHOTO3D_HEADERS = {
  ...MAKER_HEADERS,
  "content-security-policy": MAKER_HEADERS["content-security-policy"].replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"),
};
// The geometry worker for the CSG makers (organizer, dice, flexi). manifold-3d's WebAssembly bindings build
// their glue functions at run time, so this one script (a worker: no page, no DOM, no cookies to steal) may
// evaluate code. Every page keeps its stricter policy.
export const CSG_WORKER_HEADERS = {
  ...MAKER_HEADERS,
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'",
};
const MAKER_PAGE = /^\/makers\/[a-z0-9-]+\//;
// The Light box engine also runs the Keychain, Name tag, Sign and Lithophane makers (?mode=...). Each
// mode has its own copy of the page with its own title, description and canonical (scripts/build.mjs puts
// them in makers/lightbox/m/<mode>/), so search engines see five separate makers. The address stays the same.
export const LIGHTBOX_MODES = ["keychain", "nametag", "sign", "litho", "relief", "bookmark", "ornament", "coaster", "magnet", "lantern", "stamp", "qr"];
export function lightboxModeRequest(req) {
  const u = new URL(req.url);
  if (u.pathname !== "/makers/lightbox/" || (req.method !== "GET" && req.method !== "HEAD")) return null;
  const mode = u.searchParams.get("mode");
  if (!LIGHTBOX_MODES.includes(mode)) return null;
  return new Request(new URL(`/makers/lightbox/m/${mode}/`, u.origin), { method: req.method, headers: req.headers });
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
});
const envReader = (env) => (k) => typeof env?.[k] === "string" ? env[k] : undefined;

// Account emails (password reset). Sent through Resend (https://resend.com, free plan) when the RESEND_API_KEY
// secret is set and epix3d.com is verified there; otherwise through the Cloudflare EMAIL send_email binding
// (needs Workers Paid). With neither, reset requests still get the same answer and no email goes out.
export const MAIL_FROM = { email: "noreply@epix3d.com", name: "EPIX3D" };
export const MAIL_REPLY_TO = "hello@charleston3d.com";
export const RESEND_URL = "https://api.resend.com/emails";
export const resendMailer = (key, fetchImpl = fetch) => async (msg) => {
  const from = msg.from || MAIL_FROM;
  const r = await fetchImpl(RESEND_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: [msg.to], reply_to: msg.replyTo || MAIL_REPLY_TO, subject: msg.subject, text: msg.text, html: msg.html }),
  });
  if (!r.ok) { const e = new Error("resend failed"); e.code = `resend_${r.status}`; throw e; }
  return r.json().catch(() => ({}));
};
export const mailer = (env, fetchImpl = fetch) => {
  const key = typeof env?.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  if (key) return (msg) => resendMailer(key, fetchImpl)({ from: MAIL_FROM, replyTo: MAIL_REPLY_TO, ...msg });
  if (typeof env?.EMAIL?.send === "function") return (msg) => env.EMAIL.send({ from: MAIL_FROM, replyTo: MAIL_REPLY_TO, ...msg });
  return null;
};

const pixel = (v, re) => (typeof v === "string" && re.test(v.trim()) ? v.trim() : null);
// The site API: accounts, projects, orders, Platinum. Everything but /api/config needs ACCOUNTS.
const SITE_API = /^\/api\/(config$|me$|auth\/|projects($|\/)|orders$|exports\/|designs\/|shopify\/webhook$|admin\/platinum$)/;
async function handleSite(req, env, pathname, fetchImpl) {
  const kv = env?.ACCOUNTS;
  if (pathname === "/api/config") {
    if (req.method !== "GET") throw new ApiError(405, "method", "Not allowed.");
    const d = PLANS.designs;
    return apiJson({
      accounts: !!kv, printPricing: PRINT_PRICING,
      platinum: { available: platinumReady(), price: PLATINUM_PRICE_LABEL, store: STORE, variant: PLATINUM_VARIANT_ID, sellingPlan: PLATINUM_SELLING_PLAN_ID, accountProperty: ACCOUNT_PROPERTY },
      designs: { available: planReady(d), price: d.price, store: d.store, variant: d.variant, sellingPlan: d.sellingPlan, accountProperty: ACCOUNT_PROPERTY },
      ads: { meta: pixel(env?.META_PIXEL_ID, /^\d{6,20}$/), tiktok: pixel(env?.TIKTOK_PIXEL_ID, /^[A-Z0-9]{8,30}$/) },
    });
  }
  if (!kv || typeof kv.get !== "function") throw new ApiError(503, "storage_not_set_up", "Accounts aren't switched on yet. Try again soon.");
  if (pathname === "/api/shopify/webhook") return handleWebhook(req, kv, envReader(env));
  if (pathname === "/api/admin/platinum") return handleAdminPlatinum(req, kv, envReader(env));
  // Writes must come from this site's own pages.
  if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) throw new ApiError(403, "cross_site", "Not allowed from another site.");
  if (pathname === "/api/me" || pathname.startsWith("/api/auth/")) return handleAuth(req, kv, { mail: mailer(env, fetchImpl) });
  if (pathname === "/api/projects" || pathname.startsWith("/api/projects/")) return handleProjects(req, kv);
  if (pathname === "/api/orders") {
    if (req.method === "POST") return createOrder(req, kv, { fetchImpl });
    if (req.method === "GET") return listOrders(req, kv);
    throw new ApiError(405, "method", "Not allowed.");
  }
  if (pathname === "/api/exports/check" && req.method === "POST") return checkExport(req, kv);
  if (pathname.startsWith("/api/designs/")) return handleDesigns(req, kv, { env: envReader(env), fetchImpl });
  throw new ApiError(404, "not_found", "Not found");
}

export async function handleRequest(req, env, fetchImpl = fetch) {
  const { pathname } = new URL(req.url);
  // Short link to Aaron's main console (Creative Lab Studios on claude.ai).
  if (pathname === "/hq" || pathname === "/hq/") return new Response(null, { status: 302, headers: { ...SITE_HEADERS, location: HQ_URL, "cache-control": "no-store" } });
  // The design files page left the site on 24 Dec 2026; its old address goes home.
  if (pathname === "/designs" || pathname === "/designs/") return new Response(null, { status: 302, headers: { ...SITE_HEADERS, location: "/" } });
  try {
    if (pathname === "/api/images" || pathname.startsWith("/api/images/")) {
      if (!env?.IMAGES || typeof env.IMAGES.list !== "function")
        return json({ error: "The image library isn't set up yet: add the IMAGES KV namespace binding (see the README).", code: "storage_not_set_up" }, 503);
      return await handleImages(req, { blobs: kvBlobStore(env.IMAGES), env: envReader(env) });
    }
    if (pathname === "/api/drive" || pathname.startsWith("/api/drive/")) return await handleDrive(req, { env: envReader(env) });
    if (pathname === "/api/plate-order" && req.method === "GET") {
      try { return json(await loadPlateOrder(fetchImpl)); }
      catch (e) { console.error("plate order lookup failed", e?.message); return json({ mode: "none", error: "The store couldn't be reached." }); }
    }
    if (pathname === "/api/nameplate-order" && req.method === "GET") {
      try { return json(await loadPlateOrder(fetchImpl, undefined, NAMEPLATE_TAG)); }
      catch (e) { console.error("nameplate order lookup failed", e?.message); return json({ mode: "none", error: "The store couldn't be reached." }); }
    }
    if (SITE_API.test(pathname)) {
      try { return await handleSite(req, env, pathname, fetchImpl); }
      catch (e) { if (e instanceof ApiError) return errorResponse(e); throw e; }
    }
    if (pathname.startsWith("/files/")) {
      if (req.method !== "GET" || !env?.ACCOUNTS) return new Response("Not found", { status: 404 });
      return await serveFile(pathname, env.ACCOUNTS);
    }
    if (pathname === "/api" || pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("site api error", pathname, e?.name);
    return json({ error: "Something went wrong on the server." }, 500);
  }
  // IndexNow ownership file (https://www.indexnow.org): the key is the INDEXNOW_KEY secret, set by Aaron.
  const indexNowKey = typeof env?.INDEXNOW_KEY === "string" && /^[A-Za-z0-9-]{8,128}$/.test(env.INDEXNOW_KEY) ? env.INDEXNOW_KEY : "";
  if (indexNowKey && pathname === `/${indexNowKey}.txt`)
    return new Response(indexNowKey, { headers: { ...SITE_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
  if (!env?.ASSETS) return new Response("Not found", { status: 404, headers: SITE_HEADERS });
  const res = await env.ASSETS.fetch(lightboxModeRequest(req) || req);
  const out = new Response(res.body, res);
  const headers = pathname === "/makers/param/csg-worker.js" ? CSG_WORKER_HEADERS : pathname.startsWith("/makers/ai3d/") ? PHOTO3D_HEADERS : MAKER_PAGE.test(pathname) ? MAKER_HEADERS : SITE_HEADERS;
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

export default { fetch: (req, env) => handleRequest(req, env) };
