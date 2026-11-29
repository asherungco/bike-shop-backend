import { Router } from "express";
import {
  register,
  login,
  me,
  googleLogin,
  listStaff,
  createStaff,
  updateStaffRole
} from "../controllers/authController.js";
import { requireAuth, allowRoles } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";
import { registerSchema, loginSchema } from "../validators/authSchemas.js";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";

const router = Router();

router.post("/register", validateBody(registerSchema), asyncHandler(register));
router.post("/login", validateBody(loginSchema), asyncHandler(login));
router.post("/google", asyncHandler(googleLogin));
router.get("/me", requireAuth, asyncHandler(me));
router.get("/staff", requireAuth, allowRoles("admin"), asyncHandler(listStaff));
router.post("/staff", requireAuth, allowRoles("admin"), validateBody(z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(72),
  full_name: z.string().trim().min(2).max(120),
  role: z.enum(["employee", "mechanic"])
})), asyncHandler(createStaff));
router.patch("/staff/:id/role", requireAuth, allowRoles("admin"), validateBody(z.object({
  role: z.enum(["employee", "mechanic", "customer"])
})), asyncHandler(updateStaffRole));

export default router;
