// Stripe Checkout: the customer pays on Stripe's hosted page, and the order is only confirmed (and
// emailed) once Stripe reports the payment as paid. No dependencies: Stripe's REST API over fetch.
// Settings: STRIPE_SECRET_KEY (sk_live_... or sk_test_...) and STRIPE_WEBHOOK_SECRET (whsec_...).
const crypto = require("crypto");

const enabled = () => Boolean(process.env.STRIPE_SECRET_KEY);

// Stripe takes form-encoded bodies with nested keys: line_items[0][price_data][currency]=usd
function encode(value, prefix, out) {
  if (value === undefined || value === null) return out;
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) encode(v, prefix ? prefix + "[" + k + "]" : k, out);
  } else {
    out.append(prefix, String(value));
  }
  return out;
}

async function stripe(method, endpoint, params) {
  const body = method === "GET" ? null : encode(params || {}, "", new URLSearchParams());
  const query = method === "GET" && params ? "?" + encode(params, "", new URLSearchParams()) : "";
  const res = await fetch("https://api.stripe.com/v1/" + endpoint + query, {
    method,
    headers: { Authorization: "Bearer " + process.env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": "2024-06-20" },
    body
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("Stripe: " + ((data.error && data.error.message) || res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

// The welcome offer as a Stripe coupon, created once and reused.
const coupons = new Map();
async function couponFor(code, pct) {
  const id = "ATN-" + code + "-" + pct;
  if (coupons.has(id)) return id;
  try {
    await stripe("GET", "coupons/" + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 404) throw e;
    await stripe("POST", "coupons", { id, percent_off: pct, duration: "once", name: code + " · " + pct + "% off" });
  }
  coupons.set(id, true);
  return id;
}

// Everything needed to rebuild the order after payment, kept on the Checkout Session itself, so no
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

async function createSession({ order, body, number, site, image }) {
  const params = {
    mode: "payment",
    success_url: site + "/checkout/complete/?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: site + "/checkout/?payment=canceled",
    customer_email: order.email,
    client_reference_id: number,
    billing_address_collection: "auto",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    line_items: order.items.map((i) => ({
      quantity: i.qty,
      price_data: { currency: "usd", unit_amount: cents(i.unit), product_data: { name: i.name + " · " + i.variant, images: [image(i)] } }
    })),
    shipping_options: [{
      shipping_rate_data: {
        type: "fixed_amount", fixed_amount: { amount: cents(order.shipping), currency: "usd" },
        display_name: order.ship === "express" ? "U.S. Express (1–3 working days after dispatch)" : "U.S. Standard (3–7 working days after dispatch)"
      }
    }],
    metadata: packOrder(body, number),
    payment_intent_data: { description: "Above The Norm order " + number, metadata: { atn_order: number } }
  };
  if (order.couponCode) params.discounts = [{ coupon: await couponFor(order.couponCode, Math.round(order.discount / order.subtotal * 100)) }];
  return stripe("POST", "checkout/sessions", params);
}

const getSession = (id) => stripe("GET", "checkout/sessions/" + encodeURIComponent(id), { expand: ["payment_intent.latest_charge"] });
const markEmailed = (pi, number) => stripe("POST", "payment_intents/" + encodeURIComponent(pi), { metadata: { atn_emailed: number } });

// What the confirmation email shows under "Payment details".
const BRANDS = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", jcb: "JCB", diners: "Diners Club", unionpay: "UnionPay" };
function paymentDetails(session) {
  const pi = session.payment_intent || {};
  const charge = pi.latest_charge || {};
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
  const b = (charge.billing_details && charge.billing_details.address) || {};
  const billingAddress = b.city ? { name: charge.billing_details.name || undefined, line1: b.line1 || undefined, line2: b.line2 || undefined, city: b.city, region: b.state || undefined, postalCode: b.postal_code || undefined, country: b.country || undefined } : undefined;
  return {
    method, reference: charge.receipt_number || pi.id, billingAddress,
    paidAt: new Date((charge.created || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    amount: session.amount_total, intent: pi.id, emailed: pi.metadata && pi.metadata.atn_emailed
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

module.exports = { enabled, createSession, getSession, markEmailed, paymentDetails, unpackOrder, verifyWebhook };
