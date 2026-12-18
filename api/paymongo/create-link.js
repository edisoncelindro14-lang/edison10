import { createClient } from "@supabase/supabase-js";
import { saveSetting } from "../_lib/joytel-server.js";
import { isJoytelProduct, joytelPreflight } from "../_lib/joytel-fulfill.js";
import { getFinalPrice, getCategoryAdjustments, PRICE_ADJUSTMENT_CATEGORIES, priceAdjustmentKey, FALLBACK_PRODUCTS } from "../../src/lib/helpers.js";

// Creates a PayMongo Payment Link for a wallet top-up and records a
// pending conversion_requests row. The wallet is only credited once
// PayMongo confirms payment via the webhook at /api/paymongo/webhook.

const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
// Use the service_role key so the pending conversion_requests row can be
// written regardless of RLS policies (the anon key has no auth session, so
// RLS would reject the insert — breaking the webhook's ability to match it).
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } }) : null;

const SECRET_KEY = process.env.PAYMONGO_SECRET_KEY;

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ status: "ok", service: "paymongo-create-link" });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!SECRET_KEY) {
    return res.status(500).json({ error: "PAYMONGO_SECRET_KEY not configured" });
  }
  if (!supabase) {
    return res.status(500).json({ error: "Supabase not configured" });
  }

  const { amount, member_id, purpose, items, delivery } = req.body || {};
  let parsedAmount = parseFloat(amount);
  if (!parsedAmount || parsedAmount < 1) {
    return res.status(400).json({ error: "Amount must be at least ₱1" });
  }
  if (!member_id) {
    return res.status(400).json({ error: "member_id is required" });
  }
  const isPurchase = purpose === "purchase";
  if (isPurchase && (!Array.isArray(items) || items.length === 0)) {
    return res.status(400).json({ error: "items is required for purchase payments" });
  }

  // Purchases: when the cart lines carry product ids, take the prices from the database (not the browser)
  // and check that JoyTel products can actually be ordered BEFORE the customer pays.
  let cartItems = items;
  let hasJoytelItem = false;
  if (isPurchase && items.every(i => i.product_id)) {
    const ids = [...new Set(items.map(i => String(i.product_id)))];
    const { data: dbProducts } = await supabase.from("products").select("*").in("id", ids);
    const byId = new Map((dbProducts || []).map(p => [String(p.id), p]));
    const { data: member } = await supabase.from("members").select("id,username,full_name,email,phone").eq("id", member_id).maybeSingle();
    // Admin-set percent adjustment per category (Admin panel → Price Adjustment).
    const { data: adjustRows } = await supabase
      .from("system_settings")
      .select("setting_key,setting_value")
      .in("setting_key", PRICE_ADJUSTMENT_CATEGORIES.map(c => priceAdjustmentKey(c.id)));
    const adjustments = getCategoryAdjustments(adjustRows);
    cartItems = [];
    for (const i of items) {
      const product = byId.get(String(i.product_id)) || FALLBACK_PRODUCTS.find(p => String(p.id) === String(i.product_id));
      const qty = Number.isInteger(i.qty) && i.qty > 0 ? i.qty : 1;
      if (!product) return res.status(404).json({ error: "A product in your cart no longer exists" });
      if (product.is_active === false) return res.status(400).json({ error: `${product.name} is not available` });
      if (isJoytelProduct(product)) {
        hasJoytelItem = true;
        const problem = joytelPreflight(product, member, i.delivery ?? delivery, qty);
        if (problem) return res.status(400).json({ error: problem });
      }
      cartItems.push({ product_id: product.id, name: product.name, price: getFinalPrice(product, adjustments), qty, category: product.category, ...(i.delivery ? { delivery: String(i.delivery) } : {}) });
    }
    parsedAmount = cartItems.reduce((s, i) => s + i.price * i.qty, 0);
  }

  // For purchases, do NOT create pending transactions — the webhook will
  // create completed transactions once PayMongo confirms payment. The
  // order items are encoded in the PayMongo remarks so the webhook can
  // reconstruct them without relying on pre-existing rows.
  const amountInCentavos = Math.round(parsedAmount * 100);
  const remarks = isPurchase
    ? `purpose:purchase|member_id:${member_id}|items:${encodeURIComponent(JSON.stringify(cartItems.map(({ product_id, ...rest }) => rest)))}|delivery:${encodeURIComponent(delivery || "")}`
    : `member_id:${member_id}`;

  try {
    const response = await fetch("https://api.paymongo.com/v1/links", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(SECRET_KEY + ":").toString("base64")}`,
      },
      body: JSON.stringify({
        data: {
          attributes: {
            amount: amountInCentavos,
            description: isPurchase ? `Kabaro order payment ₱${parsedAmount}` : `Wallet top-up ₱${parsedAmount}`,
            remarks,
          },
        },
      }),
    });

    const data = await response.json();
    if (!response.ok || data.errors) {
      return res.status(400).json({ error: data.errors?.[0]?.detail || "Failed to create payment link" });
    }

    const link = data.data.attributes;
    const linkId = data.data.id;

    // Purchases already have their pending `transactions` rows created
    // above (server-side) — only wallet top-ups need a conversion_requests
    // row for the webhook to find and approve.
    if (isPurchase) {
      // The webhook reads the cart (with product ids) from here once PayMongo confirms payment.
      try {
        await saveSetting(`purchase_intent_${linkId}`, { member_id, delivery: delivery || "", items: cartItems }, `Purchase intent ${link.reference_number}`);
      } catch (e) {
        console.error("purchase intent save error:", e.message);
        // Without the saved cart the webhook could not place the JoyTel order after payment, so do not take payment.
        if (hasJoytelItem) return res.status(500).json({ error: "Could not start the payment. Please try again." });
      }
    } else {
      const { error: dbError } = await supabase.from("conversion_requests").insert({
        member_id,
        amount: parsedAmount,
        status: "pending",
        admin_note: JSON.stringify({
          payment_method: "paymongo",
          link_id: linkId,
          reference_number: link.reference_number,
          checkout_url: link.checkout_url,
        }),
      });
      if (dbError) console.error("conversion_requests insert error:", dbError.message);
    }

    return res.status(200).json({
      checkout_url: link.checkout_url,
      reference_number: link.reference_number,
      link_id: linkId,
    });
  } catch (err) {
    console.error("Create-link error:", err);
    return res.status(500).json({ error: "Failed to create payment link" });
  }
}
