// Stripe card payments on our own checkout page (Stripe's Payment Element). The server prices the
// order and creates a PaymentIntent for that exact amount; the browser shows Stripe's card fields and
// confirms it. Card numbers go straight from the browser to Stripe and never reach this server.
// The order is only emailed once Stripe reports the payment as succeeded.
// Settings: STRIPE_SECRET_KEY (sk_live_...), STRIPE_PUBLISHABLE_KEY (pk_live_...) and
// STRIPE_WEBHOOK_SECRET (whsec_...). No dependencies: Stripe's REST API over fetch.
const crypto = require("crypto");

const enabled = () => Boolean(process.env.STRIPE_SECRET_KEY);
const publishableKey = () => process.env.STRIPE_PUBLISHABLE_KEY || "";

// Stripe takes form-encoded bodies with nested keys: shipping[address][city]=Raytown
function encode(value, prefix, out) {
  if (value === undefined || value === null) return out;
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) encode(v, prefix ? prefix + "[" + k + "]" : k, out);
  } else {
    out.append(prefix, String(value));
  }
  return out;
}

async function stripe(method, endpoint, params, idempotencyKey) {
  const body = method === "GET" ? null : encode(params || {}, "", new URLSearchParams());
  const query = method === "GET" && params ? "?" + encode(params, "", new URLSearchParams()) : "";
  const headers = { Authorization: "Bearer " + process.env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": "2024-06-20" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch("https://api.stripe.com/v1/" + endpoint + query, { method, headers, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("Stripe: " + ((data.error && data.error.message) || res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

// Everything needed to rebuild the order after payment, kept on the PaymentIntent itself, so no
// database is needed. Stripe allows 50 keys of up to 500 characters each.
function packOrder(body, number) {
  const ship = body.shippingAddress || {};
  const items = body.items.map((l) => [l.id, l.size, l.quantity].join("|")).join(";");
  const meta = {
    atn_order: number, n: body.name, e: body.email, p: body.phone,
    a1: ship.line1, a2: ship.line2 || "", c: ship.city, s: ship.state, z: ship.postalCode,
    m: body.shipping === "express" ? "express" : "standard", w: body.welcome === true ? "1" : "0"
  };
  for (let i = 0; i * 450 < items.length; i++) meta["i" + i] = items.slice(i * 450, i * 450 + 450);
  for (const k of Object.keys(meta)) meta[k] = String(meta[k] == null ? "" : meta[k]).slice(0, 500);
  return meta;
}

function unpackOrder(meta) {
  let items = "";
  for (let i = 0; meta["i" + i] !== undefined; i++) items += meta["i" + i];
  return {
    number: meta.atn_order,
    body: {
      name: meta.n, email: meta.e, phone: meta.p,
      shippingAddress: { line1: meta.a1, line2: meta.a2, city: meta.c, state: meta.s, postalCode: meta.z },
      items: items.split(";").filter(Boolean).map((s) => { const [id, size, q] = s.split("|"); return { id, size, quantity: +q }; }),
      shipping: meta.m, welcome: meta.w === "1", acceptedTerms: true
    }
  };
}

const cents = (v) => Math.round(v * 100);

// attempt: the checkout's attempt id, so a double click or retry reuses the same PaymentIntent.
function createIntent({ order, body, number, attempt }) {
  return stripe("POST", "payment_intents", {
    amount: cents(order.total), currency: "usd",
    // Cards only: no wallets, Link, crypto or other methods, whatever is switched on in the Stripe dashboard.
    payment_method_types: ["card"],
    description: "Above The Norm order " + number,
    metadata: packOrder(body, number),
    shipping: {
      name: order.name, phone: order.phone || undefined,
      address: { line1: order.address1, line2: order.address2 || undefined, city: order.city, state: order.state, postal_code: order.zip, country: "US" }
    }
  }, attempt ? "atn-" + attempt + "-" + cents(order.total) : undefined);
}

const getIntent = (id) => stripe("GET", "payment_intents/" + encodeURIComponent(id), { expand: ["latest_charge"] });
const markEmailed = (id, number) => stripe("POST", "payment_intents/" + encodeURIComponent(id), { metadata: { atn_emailed: number } });

// Only the browser that started the payment holds the client secret, so it's what proves the
// thank-you page may see this order.
function ownsIntent(pi, secret) {
  const a = Buffer.from(String(pi.client_secret || "")), b = Buffer.from(String(secret || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

// What the confirmation email shows under "Payment details".
const BRANDS = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", jcb: "JCB", diners: "Diners Club", unionpay: "UnionPay" };
function paymentDetails(pi) {
  const charge = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : {};
  const d = charge.payment_method_details || {};
  let method = { label: "Card" };
  if (d.card) {
    const wallet = d.card.wallet && d.card.wallet.type;
    const label = wallet === "apple_pay" ? "Apple Pay" : wallet === "google_pay" ? "Google Pay" : BRANDS[d.card.brand] || "Card";
    method = { label, last4: /^\d{4}$/.test(d.card.last4 || "") ? d.card.last4 : undefined };
  } else if (d.type) {
    const t = d.type.replace(/_/g, " ");
    method = { label: /^[a-z][a-z ]{0,40}$/.test(t) ? t[0].toUpperCase() + t.slice(1) : "Card" };
  }
  const bd = charge.billing_details || {}, b = bd.address || {};
  const billingAddress = b.city ? { name: bd.name || undefined, line1: b.line1 || undefined, line2: b.line2 || undefined, city: b.city, region: b.state || undefined, postalCode: b.postal_code || undefined, country: b.country || undefined } : undefined;
  return {
    method, reference: charge.receipt_number || pi.id, billingAddress,
    paidAt: new Date((charge.created || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    amount: pi.amount_received || pi.amount, intent: pi.id, emailed: pi.metadata && pi.metadata.atn_emailed
  };
}

// Stripe signs each webhook: "t=timestamp,v1=hmac". Rejects bad signatures and replays over 5 minutes old.
function verifyWebhook(raw, header) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || "";
  if (!secret || !header) return false;
  const parts = {};
  for (const kv of String(header).split(",")) {
    const [k, v] = kv.split("=");
    (parts[k] = parts[k] || []).push(v);
  }
  const t = parts.t && +parts.t[0];
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const want = crypto.createHmac("sha256", secret).update(t + "." + raw).digest();
  return (parts.v1 || []).some((sig) => {
    const got = Buffer.from(sig || "", "hex");
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

module.exports = { enabled, publishableKey, createIntent, getIntent, markEmailed, ownsIntent, paymentDetails, unpackOrder, verifyWebhook };
