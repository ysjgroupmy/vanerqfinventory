/* Reads a photo of what was cooked into stock (入库) —a handwritten sheet, or
   a WhatsApp screenshot— with Claude, and returns each line matched to one of
   the kitchen's products. Nothing is recorded here: the app shows the lines
   for a person to check, and records only what they confirm.

   Vercel serverless function. It needs two settings in the Vercel project
   (Settings → Environment Variables):
     ANTHROPIC_API_KEY       the Claude API key (secret)
     CLERK_PUBLISHABLE_KEY   the same pk_live_… / pk_test_… key the app's setup
                             screen asks for —used to check that whoever sends
                             a photo is signed in to this app
   (CLERK_ISSUER can be set instead of the publishable key, as the full
   https://… address of the Clerk instance.) */
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";

export const MODEL = "claude-opus-5-5";
const MAX_IMAGE_CHARS = 7_000_000;            // base64; the app sends ~0.5 MB

/* ---------- who is asking: a Clerk session token from this app ---------- */
export function clerkIssuer(env = process.env){
  if(env.CLERK_ISSUER) return env.CLERK_ISSUER.replace(/\/+$/, "");
  const m = String(env.CLERK_PUBLISHABLE_KEY || "").trim().match(/^pk_(?:test|live)_(.+)$/);
  if(!m) return null;
  const host = Buffer.from(m[1], "base64").toString("utf8").replace(/\$$/, "");
  return /^[a-z0-9.-]+$/i.test(host) ? "https://" + host : null;
}
let jwks = null, jwksAt = 0;
async function publicKey(iss, kid){
  if(!jwks || Date.now() - jwksAt > 3600e3 || !jwks.keys.some(k => k.kid === kid)){
    const r = await fetch(iss + "/.well-known/jwks.json");
    if(!r.ok) throw new Error("couldn't fetch the sign-in keys (" + r.status + ")");
    jwks = await r.json(); jwksAt = Date.now();
  }
  const jwk = (jwks.keys || []).find(k => k.kid === kid);
  return jwk ? crypto.createPublicKey({ key: jwk, format: "jwk" }) : null;
}
/* -> the token's claims if it's a valid, unexpired session of this Clerk instance, else null */
export async function verifySession(token, iss){
  const [h, p, s] = String(token || "").split(".");
  if(!h || !p || !s) return null;
  let head, body;
  try{ head = JSON.parse(Buffer.from(h, "base64url")); body = JSON.parse(Buffer.from(p, "base64url")); }catch(e){ return null; }
  if(head.alg !== "RS256" || body.iss !== iss) return null;
  const now = Date.now() / 1000;
  if(!(body.exp > now - 5) || (body.nbf && body.nbf > now + 5)) return null;
  const key = await publicKey(iss, head.kid);
  if(!key) return null;
  return crypto.verify("RSA-SHA256", Buffer.from(h + "." + p), key, Buffer.from(s, "base64url")) ? body : null;
}

/* ---------- reading the photo ---------- */
const SCHEMA = {
  type: "object",
  properties: {
    date: { type: "string", description: "The date written on the sheet as YYYY-MM-DD, or an empty string if there is none" },
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          text: { type: "string", description: "The line as written, e.g. \"coleslaw new 37 pkt\"" },
          qty: { type: "number", description: "The quantity on the line" },
          unit: { type: "string", description: "The unit written with it (pkt, box, pcs, kg…), or an empty string" },
          product_id: { type: "integer", description: "The id of the matching product, or 0 if no product clearly matches" },
          sure: { type: "boolean", description: "true only if the reading and the match are both clear" },
          note: { type: "string", description: "Why it's unsure, in a few words, or an empty string" }
        },
        required: ["text", "qty", "unit", "product_id", "sure", "note"],
        additionalProperties: false
      }
    }
  },
  required: ["date", "lines"],
  additionalProperties: false
};
function systemPrompt(dept, products, known){
  return `You read records of food cooked into stock (入库) for kitchen ${dept} of a Singapore food manufacturer. A record is either a photo of a handwritten sheet (it may be rotated or at an angle) or a screenshot of a WhatsApp message. Lines mix English, Chinese and Malay, with abbreviations and typos.

Return every product line with its quantity. Ignore headings, company names, column titles, signatures, times of day and empty rows. A line holding only a pack size and a quantity (e.g. "2kg. 1" under "菜头糕辣椒 3kg. 13") belongs to the product on the line above, in that pack size. Never invent a line or a quantity.

Match each line to exactly one product from the list below by its id: compare the Chinese and English names, allow for abbreviations and spelling mistakes, and when a pack size is written pick the product whose UOM has that size. If no product clearly matches, use product_id 0. Set "sure" to false whenever a handwritten word or number is hard to read or the match is a guess, and say why in "note".

Dates on these sheets are written day first (5.12.2026 is 5 December 2026). Return the date only if one is written on the record.

Products (id | name | UOM | code):
${products.map(p => `${p.id} | ${p.name} | ${p.uom || ""} | ${p.code || ""}`).join("\n")}
${known.length ? `
Names this kitchen has used before, confirmed by a person (written → product id) —treat these as reliable:
${known.map(k => `"${k.text}" → ${k.id}`).join("\n")}` : ""}`;
}
/* -> {date, lines:[{text, qty, unit, product_id, sure, note}]}; throws an Error with .status on failure */
export async function readCookPhoto(input, client){
  const products = (input.products || []).slice(0, 3000).map(p => ({ id: Number(p.id), name: String(p.name || ""), uom: String(p.uom || ""), code: String(p.code || "") })).filter(p => p.id > 0 && p.name);
  const known = (input.known || []).slice(0, 300).map(k => ({ text: String(k.text || "").slice(0, 80), id: Number(k.id) })).filter(k => k.text && k.id > 0);
  const media = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(input.media_type) ? input.media_type : null;
  const image = typeof input.image === "string" ? input.image : "";
  if(!media || !image || image.length > MAX_IMAGE_CHARS) throw Object.assign(new Error("Send one JPEG, PNG, WebP or GIF image under 5 MB"), { status: 400 });
  if(!products.length) throw Object.assign(new Error("No products were sent to match against"), { status: 400 });
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA } },
    system: [{ type: "text", text: systemPrompt(String(input.dept || ""), products, known), cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: media, data: image } },
      { type: "text", text: "Read this record of what was cooked into stock." }
    ] }]
  });
  if(response.stop_reason === "refusal") throw Object.assign(new Error("The photo couldn't be read —try another photo"), { status: 422 });
  if(response.stop_reason === "max_tokens") throw Object.assign(new Error("The record is too long to read in one go —photograph it in parts"), { status: 422 });
  const text = response.content.filter(b => b.type === "text").map(b => b.text).join("");
  let out;
  try{ out = JSON.parse(text); }catch(e){ throw Object.assign(new Error("The reading came back in an unexpected form —try again"), { status: 502 }); }
  const ids = new Set(products.map(p => p.id));
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(out.date || "") ? out.date : "",
    lines: (out.lines || []).map(l => ({ text: String(l.text || ""), qty: Number(l.qty) || 0, unit: String(l.unit || ""),
      product_id: ids.has(Number(l.product_id)) ? Number(l.product_id) : 0, sure: !!l.sure && ids.has(Number(l.product_id)), note: String(l.note || "") })),
    model: response.model
  };
}

export default async function handler(req, res){
  if(req.method !== "POST"){ res.setHeader("Allow", "POST"); return res.status(405).json({ error: "POST a photo" }); }
  const iss = clerkIssuer();
  if(!iss) return res.status(500).json({ error: "Photo reading isn't set up: add CLERK_PUBLISHABLE_KEY in the Vercel project's environment variables" });
  if(!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "Photo reading isn't set up: add ANTHROPIC_API_KEY in the Vercel project's environment variables" });
  let who;
  try{ who = await verifySession(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), iss); }
  catch(e){ return res.status(503).json({ error: "Couldn't check the sign-in: " + e.message }); }
  if(!who) return res.status(401).json({ error: "Sign in again, then retry" });
  try{
    const out = await readCookPhoto(req.body || {}, new Anthropic());
    return res.status(200).json(out);
  }catch(e){
    if(e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "Too many photos at once —wait a minute and retry" });
    if(e instanceof Anthropic.AuthenticationError) return res.status(500).json({ error: "The Claude API key in Vercel was refused —check ANTHROPIC_API_KEY" });
    if(e instanceof Anthropic.APIError) return res.status(502).json({ error: "Claude couldn't read the photo right now (" + (e.status || "error") + ") —retry in a moment" });
    return res.status(e.status || 500).json({ error: e.message || "Couldn't read the photo" });
  }
}
