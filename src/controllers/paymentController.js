
import { env } from "../config/env.js";
import { supabase } from "../config/supabase.js";
import { AppError } from "../utils/appError.js";
import { verifyMayaWebhookRequest } from "../utils/mayaWebhookSecurity.js";

const mayaUrl = (path) =>
  `${env.MAYA_BASE_URL.replace(/\/+$/, "")}${path}`;

const basicAuth = (key) =>
  `Basic ${Buffer.from(`${key}:`).toString("base64")}`;

const clientOrigin = env.CLIENT_ORIGIN
  .split(",")[0]  
  .trim()
  .replace(/\/+$/, "");

async function mayaRequest(path, key, options = {}) {
  const response = await fetch(mayaUrl(path), {
    ...options,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: basicAuth(key),
      ...(options.headers || {})
    }
  });

  const raw = await response.text();

  let data = {};

  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { message: raw };
  }

  if (!response.ok) {
    const message =
      data?.message ||
      data?.error ||
      `Maya API returned HTTP ${response.status}`;

    throw new AppError(502, `Maya payment request failed: ${message}`);
  }

  return data;
}


export const registerMayaWebhooks = async (_req, res) => {
  const callbackUrl = env.MAYA_WEBHOOK_CALLBACK_URL;
  const events = [
    "PAYMENT_SUCCESS",
    "PAYMENT_FAILED",
    "PAYMENT_EXPIRED",
    "PAYMENT_CANCELLED"
  ];

  // Read existing registrations first so retries do not create duplicates.
  const current = await mayaRequest(
    "/payments/v1/webhooks",
    env.MAYA_SECRET_KEY,
    { method: "GET" }
  );

  const existing = Array.isArray(current)
    ? current
    : current?.data || current?.webhooks || current?.results;

  // Fail closed if Maya's response shape is unexpected; do not create duplicates blindly.
  if (!Array.isArray(existing)) {
    throw new AppError(502, "Maya returned an unexpected webhook list. No registrations were created.");
  }

  const registered = [];
  const alreadyRegistered = [];

  for (const name of events) {
    const match = existing.find((webhook) =>
      webhook?.name === name &&
      webhook?.callbackUrl === callbackUrl
    );

    if (match) {
      alreadyRegistered.push(name);
      continue;
    }

    await mayaRequest(
      "/payments/v1/webhooks",
      env.MAYA_SECRET_KEY,
      {
        method: "POST",
        body: JSON.stringify({ name, callbackUrl })
      }
    );
    registered.push(name);
  }

  return res.status(200).json({
    success: true,
    message: "Maya Checkout webhooks are configured.",
    data: { callbackUrl, registered, alreadyRegistered }
  });
};

export const createMayaCheckout = async (req, res) => {
  const { orderId } = req.params;

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .eq("user_id", req.user.id)
    .maybeSingle();

  if (orderError) {
    throw new AppError(500, "Could not load your order.");
  }

  if (!order) {
    throw new AppError(404, "Order not found.");
  }

  if (order.sales_channel !== "online") {
    throw new AppError(400, "Only online orders can use Maya Checkout.");
  }

  if (order.status !== "pending_payment") {
    throw new AppError(400, "This order is not waiting for payment.");
  }

  if (
    !order.expires_at ||
    new Date(order.expires_at).getTime() <= Date.now()
  ) {
    throw new AppError(
      400,
      "This order has expired. Please create a new order."
    );
  }

  const { data: items, error: itemsError } = await supabase
    .from("order_items")
    .select("product_name, unit_price_centavos, quantity")
    .eq("order_id", order.id);

  if (itemsError) {
    throw new AppError(500, "Could not load order items.");
  }

  if (!items || items.length === 0) {
    throw new AppError(400, "This order has no items.");
  }

  const amount = Number(order.total_centavos);

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new AppError(400, "Order total is invalid for payment.");
  }

  const payload = {
    totalAmount: {
      value: Number((amount / 100).toFixed(2)),
      currency: "PHP"
    },
    items: items.map((item) => {
      const price = Number(item.unit_price_centavos);
      const quantity = Number(item.quantity);

      if (
        !Number.isSafeInteger(price) ||
        price <= 0 ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0
      ) {
        throw new AppError(400, "An order item has invalid pricing.");
      }

      return {
        name: item.product_name,
        quantity,
        code: "BIKE-SHOP-ITEM",
        description: item.product_name,
        amount: {
          value: Number((price / 100).toFixed(2)),
          currency: "PHP"
        },
        totalAmount: {
          value: Number(((price * quantity) / 100).toFixed(2)),
          currency: "PHP"
        }
      };
    }),
    redirectUrl: {
      success: `${clientOrigin}/payment/result?orderId=${encodeURIComponent(order.id)}&status=success`,
      failure: `${clientOrigin}/payment/result?orderId=${encodeURIComponent(order.id)}&status=failure`,
      cancel: `${clientOrigin}/payment/result?orderId=${encodeURIComponent(order.id)}&status=cancelled`
    },
    requestReferenceNumber: order.id
  };

  const maya = await mayaRequest(
    "/checkout/v1/checkouts",
    env.MAYA_PUBLIC_KEY,
    {
      method: "POST",
      body: JSON.stringify(payload)
    }
  );

  const paymentId = maya.checkoutId || maya.id;
  const checkoutUrl = maya.redirectUrl;

  if (!paymentId || !checkoutUrl) {
    throw new AppError(
      502,
      "Maya did not return a checkout ID and checkout URL."
    );
  }

  let parsedCheckoutUrl;

  try {
    parsedCheckoutUrl = new URL(checkoutUrl);
  } catch {
    throw new AppError(502, "Maya returned an invalid checkout URL.");
  }

  const allowedHosts = [
    "payments-web-sandbox.paymaya.com",
    "payments-web-sandbox.maya.ph",
    "payments.maya.ph"
  ];

  if (
    parsedCheckoutUrl.protocol !== "https:" ||
    !allowedHosts.includes(parsedCheckoutUrl.hostname)
  ) {
    throw new AppError(
      502,
      "Maya returned an unexpected checkout URL."
    );
  }

  const { error: insertError } = await supabase
    .from("payments")
    .insert({
      order_id: order.id,
      provider: "maya",
      provider_ref: paymentId,
      checkout_url: checkoutUrl,
      status: "pending",
      amount_centavos: amount,
      currency: "PHP",
      amount_mismatch: false
    });

  if (insertError) {
    throw new AppError(
      500,
      "Maya created the checkout session, but the payment record could not be saved."
    );
  }

  return res.status(201).json({
    success: true,
    message: "Maya checkout session created.",
    data: {
      order_id: order.id,
      payment_id: paymentId,
      checkout_url: checkoutUrl,
      amount_centavos: amount,
      currency: "PHP",
      reused: false
    }
  });
};

const MAYA_PAYMENT_STATUSES = new Set([
  "PAYMENT_SUCCESS",
  "PAYMENT_FAILED",
  "PAYMENT_EXPIRED",
  "PAYMENT_CANCELLED"
]);

async function processMayaWebhookEvent(event) {
  const incoming = event.payload || {};
  const paymentId = incoming.id;
  if (!paymentId) throw new Error("Queued Maya webhook has no payment ID.");

  // Maya's GET Payment response is authoritative; never trust the webhook body alone
  // to mark an order as paid.
  const verified = await mayaRequest(
    `/payments/v1/payments/${encodeURIComponent(paymentId)}`,
    env.MAYA_SECRET_KEY,
    { method: "GET" }
  );

  const status = verified.paymentStatus;
  if (!MAYA_PAYMENT_STATUSES.has(status)) {
    await supabase.from("webhook_events")
      .update({ payload: verified, processed_at: new Date().toISOString() })
      .eq("id", event.id);
    return;
  }

  const { data: payment, error: paymentError } = await supabase
    .from("payments")
    .select("id, order_id, amount_centavos, status")
    .eq("provider", "maya")
    .eq("provider_ref", paymentId)
    .maybeSingle();

  if (paymentError) throw paymentError;
  if (!payment) throw new Error(`Local Maya payment record not found for ${paymentId}; will retry.`);

  const referenceMatches = verified.requestReferenceNumber === payment.order_id;
  const verifiedAmount = Math.round(Number(verified.totalAmount?.value) * 100);
  const amountMatches =
    Number.isFinite(verifiedAmount) &&
    verifiedAmount === Number(payment.amount_centavos);

  if (!referenceMatches || !amountMatches) {
    const { error: mismatchError } = await supabase
      .from("payments")
      .update({ amount_mismatch: true })
      .eq("id", payment.id);
    if (mismatchError) throw mismatchError;

    console.error("Maya payment mismatch", {
      paymentId,
      referenceMatches,
      amountMatches,
      verifiedAmount,
      expected: payment.amount_centavos
    });

    const { error: eventError } = await supabase.from("webhook_events")
      .update({ payload: verified, processed_at: new Date().toISOString() })
      .eq("id", event.id);
    if (eventError) throw eventError;
    return;
  }

  if (status === "PAYMENT_SUCCESS") {
    const { data: finalized, error: finalizeError } = await supabase.rpc(
      "finalize_online_order_payment",
      { p_order_id: payment.order_id }
    );

    if (finalizeError || !finalized?.accepted) {
      throw finalizeError || new Error("Verified payment could not finalize its order.");
    }

    const { error: updatePaymentError } = await supabase
      .from("payments")
      .update({ status: "paid", amount_mismatch: false })
      .eq("id", payment.id);
    if (updatePaymentError) throw updatePaymentError;
  } else {
    const targetStatus = status === "PAYMENT_EXPIRED" ? "expired" : "cancelled";
    const { data: failedOrder, error: failOrderError } = await supabase.rpc(
      "mark_online_order_payment_failed",
      { p_order_id: payment.order_id, p_target_status: targetStatus }
    );
    if (failOrderError) throw failOrderError;

    // A late failure notification must never downgrade an already-paid order.
    if (failedOrder?.status !== "paid") {
      const localStatus = status === "PAYMENT_EXPIRED" ? "expired" : "failed";
      const { error: updatePaymentError } = await supabase
        .from("payments")
        .update({ status: localStatus, amount_mismatch: false })
        .eq("id", payment.id);
      if (updatePaymentError) throw updatePaymentError;
    }
  }

  const { error: eventError } = await supabase.from("webhook_events")
    .update({ payload: verified, processed_at: new Date().toISOString() })
    .eq("id", event.id);
  if (eventError) throw eventError;
}

let mayaWebhookWorkerRunning = false;

export async function processPendingMayaWebhooks() {
  if (mayaWebhookWorkerRunning) return;
  mayaWebhookWorkerRunning = true;

  try {
    const { data: pending, error } = await supabase
      .from("webhook_events")
      .select("id, payload, event_id")
      .eq("provider", "maya")
      .is("processed_at", null)
      .order("received_at", { ascending: true })
      .limit(20);

    if (error) throw error;

    for (const event of pending || []) {
      try {
        await processMayaWebhookEvent(event);
      } catch (eventError) {
        // Leave the durable queue row unprocessed so the next poll retries it.
        console.error("Maya webhook processing will retry:", {
          eventId: event.event_id,
          message: eventError.message
        });
      }
    }
  } catch (error) {
    console.error("Maya webhook queue poll failed:", error.message);
  } finally {
    mayaWebhookWorkerRunning = false;
  }
}

export function startMayaWebhookWorker() {
  // Pending rows survive Render restarts and are picked up on the next boot/poll.
  void processPendingMayaWebhooks();
  const timer = setInterval(() => void processPendingMayaWebhooks(), 5000);
  timer.unref?.();
}

export const handleMayaWebhook = async (req, res) => {
  const incoming = req.body || {};
  const signature = req.get("X-Maya-Webhook-Signature");
  const timestamp = req.get("X-Maya-Webhook-Timestamp");

  if (!verifyMayaWebhookRequest(incoming, signature, timestamp, env.MAYA_BASE_URL)) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired Maya webhook signature."
    });
  }

  const paymentId = incoming.id;
  const eventType = incoming.paymentStatus || "UNKNOWN";
  if (!paymentId) {
    return res.status(400).json({
      success: false,
      message: "Missing Maya payment ID."
    });
  }

  // Persist first, then acknowledge. Payment verification and order updates run
  // from the durable database queue, outside Maya's 5-second acknowledgement window.
  const { error: queueError } = await supabase
    .from("webhook_events")
    .upsert(
      {
        provider: "maya",
        event_id: `${paymentId}:${eventType}`,
        event_type: eventType,
        payload: incoming
      },
      {
        onConflict: "provider,event_id",
        ignoreDuplicates: true
      }
    );

  if (queueError) {
    console.error("Could not persist Maya webhook:", queueError.message);
    return res.status(503).json({
      success: false,
      message: "Webhook could not be safely queued. Maya may retry delivery."
    });
  }

  // Wake the worker immediately; the persistent poller also recovers after restarts.
  void processPendingMayaWebhooks();
  return res.status(200).json({
    success: true,
    message: "Maya webhook securely received and queued."
  });
};
