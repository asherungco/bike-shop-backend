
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


const getMayaWebhookList = async () => {
  const response = await mayaRequest(
    "/payments/v1/webhooks",
    env.MAYA_SECRET_KEY,
    { method: "GET" }
  );

  const candidates = [
    response,
    response?.data,
    response?.webhooks,
    response?.results,
    response?.data?.webhooks,
    response?.data?.results
  ];
  const webhooks = candidates.find(Array.isArray);

  if (!webhooks) {
    throw new AppError(
      502,
      "Maya returned an unexpected webhook list. Registration could not be verified."
    );
  }

  return webhooks;
};

const getWebhookName = (webhook) =>
  webhook?.name || webhook?.event || webhook?.eventName;

const getWebhookCallbackUrl = (webhook) =>
  webhook?.callbackUrl || webhook?.callback_url || webhook?.url;

const getWebhookId = (webhook) =>
  webhook?.id || webhook?.webhookId;

export const registerMayaWebhooks = async (_req, res) => {
  const callbackUrl = env.MAYA_WEBHOOK_CALLBACK_URL;
  const events = [
    "PAYMENT_SUCCESS",
    "PAYMENT_FAILED",
    "PAYMENT_EXPIRED",
    "PAYMENT_CANCELLED"
  ];

  let existing = await getMayaWebhookList();
  const registered = [];
  const alreadyRegistered = [];
  const updated = [];

  for (const name of events) {
    let match = existing.find((webhook) => getWebhookName(webhook) === name);

    if (!match) {
      try {
        await mayaRequest(
          "/payments/v1/webhooks",
          env.MAYA_SECRET_KEY,
          {
            method: "POST",
            body: JSON.stringify({ name, callbackUrl })
          }
        );
        registered.push(name);
        continue;
      } catch (error) {
        // Maya returns PY0039 / "Webhook already exists" when this event
        // was registered outside this endpoint or after a prior partial run.
        if (!/webhook already exists/i.test(error.message || "")) {
          throw error;
        }

        existing = await getMayaWebhookList();
        match = existing.find((webhook) => getWebhookName(webhook) === name);

        if (!match) {
          throw new AppError(
            502,
            `Maya reports ${name} already exists, but Get Webhooks did not return it. Verify the registration in Maya Manager.`
          );
        }
      }
    }

    if (getWebhookCallbackUrl(match) === callbackUrl) {
      alreadyRegistered.push(name);
      continue;
    }

    const webhookId = getWebhookId(match);
    if (!webhookId) {
      throw new AppError(
        502,
        `Maya already has ${name}, but its webhook ID could not be read to verify or update the callback URL.`
      );
    }

    await mayaRequest(
      `/payments/v1/webhooks/${encodeURIComponent(webhookId)}`,
      env.MAYA_SECRET_KEY,
      {
        method: "PUT",
        body: JSON.stringify({ callbackUrl })
      }
    );
    updated.push(name);
  }

  return res.status(200).json({
    success: true,
    message: "Maya Checkout webhooks configured and verified.",
    data: { callbackUrl, registered, alreadyRegistered, updated }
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

  // Reuse an existing active Maya checkout for this order. Creating a second
  // session while the first can still succeed risks duplicate charges.
  const { data: existingPayment, error: existingPaymentError } = await supabase
    .from("payments")
    .select("provider_ref,checkout_url,status,amount_centavos,currency")
    .eq("order_id", order.id)
    .eq("provider", "maya")
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existingPaymentError) {
    throw new AppError(500, "Could not check your existing Maya checkout.");
  }

  if (existingPayment?.provider_ref && existingPayment?.checkout_url) {
    return res.json({
      success: true,
      message: "Your existing Maya checkout is still active.",
      data: {
        order_id: order.id,
        payment_id: existingPayment.provider_ref,
        checkout_url: existingPayment.checkout_url,
        amount_centavos: existingPayment.amount_centavos,
        currency: existingPayment.currency || "PHP",
        reused: true
      }
    });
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

  const status = verified.paymentStatus || verified.status;
  if (!MAYA_PAYMENT_STATUSES.has(status)) {
    await supabase.from("webhook_events")
      .update({ payload: verified, processed_at: new Date().toISOString() })
      .eq("id", event.id);
    return;
  }

  const { data: payment, error: paymentError } = await supabase
    .from("payments")
    .select("id, order_id, amount_centavos, currency, status")
    .eq("provider", "maya")
    .eq("provider_ref", paymentId)
    .maybeSingle();

  if (paymentError) throw paymentError;
  if (!payment) throw new Error(`Local Maya payment record not found for ${paymentId}; will retry.`);

  const referenceMatches = verified.requestReferenceNumber === payment.order_id;
  const verifiedAmount = Math.round(Number(verified.amount ?? verified.totalAmount?.value) * 100);
  const amountMatches =
    Number.isFinite(verifiedAmount) &&
    verifiedAmount === Number(payment.amount_centavos);
  const verifiedCurrency = verified.totalAmount?.currency || verified.currency;
  const currencyMatches =
    verifiedCurrency === payment.currency &&
    payment.currency === "PHP";

  const successfulPaymentDetailsMatch =
    status !== "PAYMENT_SUCCESS" || (amountMatches && currencyMatches);

  if (!referenceMatches || !successfulPaymentDetailsMatch) {
    const { error: mismatchError } = await supabase
      .from("payments")
      .update({ amount_mismatch: true })
      .eq("id", payment.id);
    if (mismatchError) throw mismatchError;

    console.error("Maya payment mismatch", {
      paymentId,
      referenceMatches,
      amountMatches,
      currencyMatches,
      verifiedCurrency,
      verifiedAmount,
      expected: payment.amount_centavos,
      expectedCurrency: payment.currency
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
    const localStatus = status === "PAYMENT_EXPIRED" ? "expired" : "failed";
    const { error: updatePaymentError } = await supabase
      .from("payments")
      .update({ status: localStatus, amount_mismatch: false })
      .eq("id", payment.id);
    if (updatePaymentError) throw updatePaymentError;

    // Do not cancel the order while another Maya attempt for the same order
    // is still pending. A late failure from an older attempt must not invalidate
    // a newer checkout that may still complete successfully.
    const { data: otherAttempts, error: attemptsError } = await supabase
      .from("payments")
      .select("id,status")
      .eq("order_id", payment.order_id)
      .eq("provider", "maya")
      .neq("id", payment.id);
    if (attemptsError) throw attemptsError;

    const hasUnresolvedAttempt = (otherAttempts || []).some(
      (attempt) => ["pending", "processing"].includes(String(attempt.status || "").toLowerCase())
    );

    if (!hasUnresolvedAttempt) {
      const targetStatus = status === "PAYMENT_EXPIRED" ? "expired" : "cancelled";
      const { error: failOrderError } = await supabase.rpc(
        "mark_online_order_payment_failed",
        { p_order_id: payment.order_id, p_target_status: targetStatus }
      );
      if (failOrderError) throw failOrderError;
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
      .select("id, payload, event_id, retry_count")
      .eq("provider", "maya")
      .is("processed_at", null)
      .lte("next_retry_at", new Date().toISOString())
      .order("received_at", { ascending: true })
      .limit(20);

    if (error) throw error;

    for (const event of pending || []) {
      try {
        await processMayaWebhookEvent(event);
      } catch (eventError) {
        // Back off this event so an unmatched/temporarily unavailable payment
        // cannot occupy every batch and starve newer valid webhook deliveries.
        const retryCount = Number(event.retry_count || 0);
        const delaySeconds = Math.min(3600, 60 * (2 ** Math.min(retryCount, 6)));
        const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
        const { error: retryUpdateError } = await supabase
          .from("webhook_events")
          .update({
            retry_count: retryCount + 1,
            next_retry_at: nextRetryAt,
            last_error: String(eventError?.message || "Unknown Maya webhook processing error").slice(0, 2000)
          })
          .eq("id", event.id);

        if (retryUpdateError) {
          console.error("Could not schedule Maya webhook retry:", {
            eventId: event.event_id,
            message: retryUpdateError.message
          });
        }

        console.error("Maya webhook processing will retry:", {
          eventId: event.event_id,
          retryCount: retryCount + 1,
          nextRetryAt,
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
  const timer = setInterval(() => void processPendingMayaWebhooks(), 15000);
  timer.unref?.();
}

export const refreshMayaPaymentStatus = async (req, res) => {
  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("id,status,sales_channel,expires_at")
    .eq("id", req.params.orderId)
    .eq("user_id", req.user.id)
    .maybeSingle();

  if (orderError) throw new AppError(500, "Could not retrieve your order.");
  if (!order) throw new AppError(404, "Order not found.");
  if (order.sales_channel !== "online") {
    throw new AppError(400, "Only online orders can use Maya payment verification.");
  }

  if (order.status !== "pending_payment") {
    return res.json({
      success: true,
      data: { order_status: order.status, verification_queued: false }
    });
  }

  const { data: payments, error: paymentError } = await supabase
    .from("payments")
    .select("id,provider_ref,status,amount_centavos,currency,created_at")
    .eq("order_id", order.id)
    .eq("provider", "maya")
    .order("created_at", { ascending: false });

  if (paymentError) throw new AppError(500, "Could not retrieve your Maya payments.");
  if (!payments?.length) {
    return res.json({
      success: true,
      data: { order_status: order.status, maya_status: "PENDING_PAYMENT", verification_queued: false }
    });
  }

  // Inspect every recorded Maya attempt, not only the newest one. An older
  // attempt can still be the one Maya successfully captured.
  const verifiedAttempts = [];
  for (const payment of payments) {
    if (!payment.provider_ref || !["pending", "processing"].includes(String(payment.status || "").toLowerCase())) {
      continue;
    }

    try {
      const verified = await mayaRequest(
        `/payments/v1/payments/${encodeURIComponent(payment.provider_ref)}`,
        env.MAYA_SECRET_KEY,
        { method: "GET" }
      );
      const mayaStatus = verified.paymentStatus || verified.status;
      if (MAYA_PAYMENT_STATUSES.has(mayaStatus)) {
        verifiedAttempts.push({ payment, verified, mayaStatus });
      }
    } catch (verificationError) {
      console.error("Maya payment lookup failed:", {
        orderId: order.id,
        paymentId: payment.provider_ref,
        message: verificationError?.message
      });
    }
  }

  // Success takes precedence over stale failure/expiry events from sibling
  // attempts. Queue only the successful attempt so it cannot be downgraded.
  const successfulAttempt = verifiedAttempts.find((attempt) => attempt.mayaStatus === "PAYMENT_SUCCESS");
  let selectedAttempts = successfulAttempt
    ? [successfulAttempt]
    : verifiedAttempts;

  if (!successfulAttempt) {
    const hasUnresolvedAttempt = payments.some((payment) => {
      if (!payment.provider_ref) return false;
      const wasVerified = verifiedAttempts.some((attempt) => attempt.payment.id === payment.id);
      return !wasVerified && ["pending", "processing"].includes(String(payment.status || "").toLowerCase());
    });
    if (hasUnresolvedAttempt) selectedAttempts = [];
  }

  for (const attempt of selectedAttempts) {
    const { payment, verified, mayaStatus } = attempt;
    const verifiedEvent = { ...verified, id: payment.provider_ref };
    const { error: queueError } = await supabase
      .from("webhook_events")
      .upsert(
        {
          provider: "maya",
          event_id: `${payment.provider_ref}:${mayaStatus}`,
          event_type: mayaStatus,
          payload: verifiedEvent
        },
        { onConflict: "provider,event_id", ignoreDuplicates: true }
      );

    if (queueError) {
      console.error("Could not queue verified Maya status:", queueError.message);
      throw new AppError(503, "Maya confirmed a result, but it could not be queued safely. Please refresh again.");
    }
  }

  if (selectedAttempts.length) void processPendingMayaWebhooks();

  return res.json({
    success: true,
    data: {
      order_status: order.status,
      maya_status: successfulAttempt?.mayaStatus || selectedAttempts[0]?.mayaStatus || "PENDING",
      attempts_checked: payments.length,
      verification_queued: selectedAttempts.length > 0
    }
  });
};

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
  const eventType = incoming.paymentStatus || incoming.status || "UNKNOWN";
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
