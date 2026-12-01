import { Router } from "express";
import { requireAuth, requireCustomer, allowRoles } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
  createMayaCheckout,
  handleMayaWebhook,
  refreshMayaPaymentStatus,
  registerMayaWebhooks
} from "../controllers/paymentController.js";

const router = Router();

router.post("/webhook", asyncHandler(handleMayaWebhook));

router.post("/webhooks/register", requireAuth, allowRoles("admin"), asyncHandler(registerMayaWebhooks));

router.post(
  "/orders/:orderId/checkout",
  requireAuth,
  requireCustomer,
  asyncHandler(createMayaCheckout)
);

router.get(
  "/orders/:orderId/status",
  requireAuth,
  requireCustomer,
  asyncHandler(refreshMayaPaymentStatus)
);

export default router;
