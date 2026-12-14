// Admin-managed per-user tool allowlist. A user reaches a gated tool if they are
// an admin OR their id is granted the tool_key. Gating is organizational — the
// gated tools run client-side on the user's own files, so this is not a data
// boundary, just who sees the tool.
import { Router } from "express";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { listToolAccess, grantToolAccess, revokeToolAccess } from "../db/database.js";

const router = Router();

router.get("/:tool", requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  res.json({ granted: listToolAccess(req.params.tool) });
}));

router.post("/:tool", requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: "userId required" });
  grantToolAccess(userId, req.params.tool);
  res.json({ ok: true, granted: listToolAccess(req.params.tool) });
}));

router.delete("/:tool/:userId", requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  revokeToolAccess(req.params.userId, req.params.tool);
  res.json({ ok: true, granted: listToolAccess(req.params.tool) });
}));

export default router;
