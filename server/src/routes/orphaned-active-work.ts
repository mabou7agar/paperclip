import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { assertCompanyAccess } from "./authz.js";
import { accessService } from "../services/index.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { badRequest } from "../errors.js";
import {
  ORPHANED_ACTIVE_WORK_PAGE_DEFAULT,
  ORPHANED_ACTIVE_WORK_PAGE_MAX,
  readOrphanedActiveWorkProjection,
} from "../services/recovery/orphaned-active-work.js";

const querySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(ORPHANED_ACTIVE_WORK_PAGE_MAX).default(ORPHANED_ACTIVE_WORK_PAGE_DEFAULT),
});

/**
 * OSA-817 R-2 read-only projection: the class and cause of each readable
 * active issue, with its open orphaned-work episode or `unrecorded`. It writes
 * nothing (a read-only transaction) and no server code calls it; it is read by
 * agents (the OSA-81 digest) and board users.
 */
export function orphanedActiveWorkRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);

  router.get("/companies/:companyId/orphaned-active-work", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) {
      res.status(403).json({ error: "Orphaned active work is outside this actor's authorization boundary" });
      return;
    }
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("Invalid orphaned-active-work query");
    const result = await readOrphanedActiveWorkProjection(db, {
      companyId,
      readCondition: await issueReadSqlCondition(db, req.actor),
      cursor: parsed.data.cursor ?? null,
      limit: parsed.data.limit,
    });
    res.json(result);
  });

  return router;
}
