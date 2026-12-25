import { Router, type Request } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { companies, type Db } from "@paperclipai/db";
import { createWebPushDeviceSchema, renewWebPushDeviceSchema } from "@paperclipai/shared";
import { forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { webPushSubscriptionService } from "../services/web-push/subscriptions.js";
import { assertBoard, hasCompanyAccess } from "./authz.js";

/** Notifications on a person's own devices. Board users only; nobody reaches another person's devices. */
export function webPushRoutes(db: Db, options: Parameters<typeof webPushSubscriptionService>[1] = {}) {
  const router = Router();
  const service = webPushSubscriptionService(db, options);

  router.use(["/web-push", "/companies/:companyId/web-push"], (req, res, next) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User access required");
    // A key can be narrower than its person; a device it added would not be.
    if (req.actor.source === "board_key" || req.actor.source === "mcp_oauth") throw forbidden("Sign in to manage your devices");
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  /** The company is audit context for a personal setting, so viewers may use it too. */
  async function auditCompany(req: Request) {
    const companyId = req.params.companyId as string;
    if (!hasCompanyAccess(req, companyId)) throw forbidden("User does not have access to this company");
    if (req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin
      && !req.actor.memberships?.some((member) => member.companyId === companyId && member.status === "active")) {
      throw forbidden("User does not have active company access");
    }
    const company = await db.query.companies.findFirst({ where: eq(companies.id, companyId), columns: { id: true, issuePrefix: true } });
    if (!company) throw notFound("Company not found");
    return company;
  }

  function deviceId(req: Request) {
    const id = z.string().uuid().safeParse(req.params.deviceId);
    if (!id.success) throw notFound("Device not found");
    return id.data;
  }

  router.get("/web-push", async (req, res) => {
    res.json(await service.status(req.actor.userId!));
  });

  router.post("/web-push/renew", validate(renewWebPushDeviceSchema), async (req, res) => {
    res.json(await service.renew(req.actor.userId!, req.body));
  });

  router.post("/companies/:companyId/web-push/devices", validate(createWebPushDeviceSchema), async (req, res) => {
    const company = await auditCompany(req);
    res.status(201).json(await service.add(company.id, req.actor.userId!, req.body));
  });

  router.delete("/companies/:companyId/web-push/devices/:deviceId", async (req, res) => {
    const company = await auditCompany(req);
    await service.remove(company.id, req.actor.userId!, deviceId(req));
    res.status(204).end();
  });

  router.post("/companies/:companyId/web-push/devices/:deviceId/test", async (req, res) => {
    const company = await auditCompany(req);
    res.json(await service.test(company.id, req.actor.userId!, deviceId(req), `/${encodeURIComponent(company.issuePrefix)}/for-you`));
  });

  return router;
}
