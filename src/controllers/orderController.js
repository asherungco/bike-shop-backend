import { supabase } from "../config/supabase.js";
import { AppError } from "../utils/appError.js";

function handleCheckoutError(error) {
  console.error("CHECKOUT RPC ERROR:", error);
  const message = String(error?.message || "");

  if (message.includes("CART_EMPTY")) throw new AppError(400, "Your cart is empty.");
  if (message.includes("PENDING_CHECKOUT_EXISTS")) throw new AppError(409, "You already have a payment waiting. Finish it or wait for it to expire before starting another checkout.");
  if (message.includes("INSUFFICIENT_STOCK")) throw new AppError(409, "One or more products no longer have enough stock.");
  if (message.includes("PRODUCT_UNAVAILABLE")) throw new AppError(409, "One or more products are no longer available.");
  if (message.includes("SHIPPING_DETAILS_REQUIRED")) throw new AppError(400, "Name, phone, address, and city are required for delivery.");
  if (message.includes("INVALID_FULFILLMENT") || message.includes("INVALID_SHIPPING_FEE") || message.includes("PICKUP_SHIPPING_FEE_MUST_BE_ZERO")) {
    throw new AppError(400, "Invalid fulfillment or shipping details.");
  }
  if (message.includes("CUSTOMER_ONLY")) throw new AppError(403, "Only customer accounts can check out.");
  throw new AppError(400, "Could not create your order. Please review your checkout details.");
}

export async function checkout(req, res) {
  const body = req.validatedBody;
  const { data, error } = await supabase.rpc("create_online_order", {
    p_user_id: req.user.id,
    p_fulfillment_type: body.fulfillment_type,
    p_shipping_name: body.shipping_name ?? null,
    p_shipping_phone: body.shipping_phone ?? null,
    p_shipping_address: body.shipping_address ?? null,
    p_shipping_city: body.shipping_city ?? null,
    p_shipping_fee_centavos: body.shipping_fee_centavos,
    p_idempotency_key: body.idempotency_key ?? null
  });

  if (error) handleCheckoutError(error);

  res.status(data?.reused ? 200 : 201).json({
    success: true,
    message: data?.reused ? "Existing checkout order returned." : "Order created. Continue to payment.",
    data
  });
}

export async function listCustomerOrders(req, res) {
  if (req.user.role === "customer") {
    const { error: expiryError } = await supabase.rpc("expire_pending_online_orders", {
      p_user_id: req.user.id
    });
    if (expiryError) console.error("EXPIRE CUSTOMER ORDERS ERROR:", expiryError);
  }

  const page = Math.max(1, Number.parseInt(req.query.page || "1", 10));
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit || "20", 10)));
  let query = supabase
    .from("orders")
    .select("*,order_items(id,product_id,product_name,unit_price_centavos,quantity),payments(id,provider,status,amount_centavos,currency,checkout_url,refund_status),order_status_history(id,from_status,to_status,actor_role,created_at),order_cancellation_requests(id,status,reason,requested_at)", { count: "exact" })
    .order("created_at", { ascending: false })
    .order("created_at", { referencedTable: "payments", ascending: false })
    .order("requested_at", { referencedTable: "order_cancellation_requests", ascending: false })
    .range((page - 1) * limit, page * limit - 1);

  if (req.user.role === "customer") query = query.eq("user_id", req.user.id).eq("is_archived", false);
  if (req.query.status) query = query.eq("status", req.query.status);

  const { data, error, count } = await query;
  if (error) {
    console.error("LIST CUSTOMER ORDERS ERROR:", error);
    throw new AppError(500, "Could not retrieve orders.");
  }

  res.json({
    success: true,
    data,
    pagination: { page, limit, total: count ?? 0, pages: Math.ceil((count ?? 0) / limit) }
  });
}

export async function getOrder(req, res) {
  if (req.user.role === "customer") {
    const { error: expiryError } = await supabase.rpc("expire_pending_online_orders", {
      p_user_id: req.user.id
    });
    if (expiryError) console.error("EXPIRE CUSTOMER ORDER ERROR:", expiryError);
  }

  let query = supabase
    .from("orders")
    .select("*,order_items(id,product_id,product_name,unit_price_centavos,quantity),payments(id,provider,status,amount_centavos,currency,checkout_url,refund_status),order_status_history(id,from_status,to_status,actor_role,created_at),order_cancellation_requests(id,status,reason,requested_at)")
    .eq("id", req.params.id)
    .order("created_at", { referencedTable: "payments", ascending: false });

  if (req.user.role === "customer") query = query.eq("user_id", req.user.id);

  const { data, error } = await query.maybeSingle();
  if (error) {
    console.error("GET ORDER ERROR:", error);
    throw new AppError(500, "Could not retrieve order.");
  }
  if (!data) throw new AppError(404, "Order not found.");

  res.json({ success: true, data });
}

export async function requestCustomerOrderCancellation(req, res) {
  const { data, error } = await supabase.rpc("request_order_cancellation", {
    p_order_id: req.params.id,
    p_customer_id: req.user.id,
    p_reason: req.validatedBody.reason
  });

  if (error) {
    console.error("REQUEST ORDER CANCELLATION ERROR:", error);
    const message = String(error.message || "");
    if (message.includes("ORDER_NOT_FOUND")) throw new AppError(404, "Order not found.");
    if (message.includes("INVALID_CANCELLATION_STATE")) {
      throw new AppError(409, "This order is no longer eligible for a cancellation request.");
    }
    if (message.includes("CANCELLATION_ALREADY_PENDING")) {
      throw new AppError(409, "A cancellation request is already pending for this order.");
    }
    throw new AppError(400, "Could not submit your cancellation request.");
  }

  res.status(201).json({
    success: true,
    message: "Cancellation request submitted. The shop admin will review it.",
    data
  });
}


export async function archiveCustomerOrder(req, res) {
  const { data: order, error: lookupError } = await supabase
    .from("orders").select("id,status,is_archived").eq("id", req.params.id).eq("user_id", req.user.id).maybeSingle();
  if (lookupError) throw new AppError(500, "Could not retrieve your order.");
  if (!order) throw new AppError(404, "Order not found.");
  if (order.is_archived) return res.json({ success: true, message: "Order already removed from your list." });
  if (!["completed", "cancelled", "expired"].includes(order.status)) {
    throw new AppError(409, "Only completed, cancelled, or expired orders can be removed from your list.");
  }
  const { error } = await supabase.from("orders").update({ is_archived: true, archived_at: new Date().toISOString(), archived_by: req.user.id }).eq("id", order.id).eq("user_id", req.user.id);
  if (error) {
    console.error("CUSTOMER ARCHIVE ORDER ERROR:", error);
    throw new AppError(500, "Could not remove this order from your list.");
  }
  res.json({ success: true, message: "Order removed from your list. Payment and order history are retained." });
}
