import { Router, type Request, type Response, type NextFunction } from "express";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { pinHostKeySchema, saveDatabaseConnectionSchema } from "../services/osarh-db/schemas.js";
export { pinHostKeySchema, saveDatabaseConnectionSchema };
import { assertBoard } from "./authz.js";
import { connectionManagementGuard, connectionRequestUserId } from "./connection-management-authz.js";
import type { DatabaseConnectionService } from "../services/osarh-db/connections.js";
import { verifyOsarhDbSignature, OSARH_DB_SIGNATURE_HEADER, OSARH_DB_TIMESTAMP_HEADER } from "../services/osarh-db/signature.js";
import { optionalOsarhDbSidecarConfig } from "../services/osarh-db/sidecar-config.js";
import { logger } from "../middleware/logger.js";

/**
 * Company settings > Database connections. People only (board sessions), and
 * only those who may manage the company's connections. Responses never carry
 * a secret value: saved secrets show as "saved", a generated key shows only
 * its public half.
 */
export function databaseConnectionRoutes(db: Db, options: { connections: DatabaseConnectionService }) {
  const router = Router();
  const managementGuard = connectionManagementGuard(db, "tool");
  const peopleOnly = (req: Request, _res: Response, next: NextFunction) => { assertBoard(req); next(); };
  const { connections } = options;
  const companyId = (req: Request) => String(req.params.companyId);
  const userId = (req: Request) => connectionRequestUserId(req) ?? null;

  router.get("/companies/:companyId/database-connections", peopleOnly, managementGuard("connections:read", "GET /companies/:companyId/database-connections"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    const connection = await connections.get(companyId(req));
    res.json({ connections: connection ? [connection] : [], sidecarConfigured: optionalOsarhDbSidecarConfig() !== null });
  });

  router.put("/companies/:companyId/database-connections/osarh", peopleOnly, managementGuard("connections:configure", "PUT /companies/:companyId/database-connections/osarh"), validate(saveDatabaseConnectionSchema), async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await connections.save(companyId(req), req.body, userId(req)));
  });

  router.post("/companies/:companyId/database-connections/osarh/test", peopleOnly, managementGuard("connections:configure", "POST /companies/:companyId/database-connections/osarh/test"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await connections.test(companyId(req), userId(req)));
  });

  router.post("/companies/:companyId/database-connections/osarh/pin-host-key", peopleOnly, managementGuard("connections:configure", "POST /companies/:companyId/database-connections/osarh/pin-host-key"), validate(pinHostKeySchema), async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await connections.pinHostKey(companyId(req), req.body.fingerprint, userId(req)));
  });

  router.delete("/companies/:companyId/database-connections/osarh/pin-host-key", peopleOnly, managementGuard("connections:configure", "DELETE /companies/:companyId/database-connections/osarh/pin-host-key"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await connections.unpinHostKey(companyId(req), userId(req)));
  });

  router.delete("/companies/:companyId/database-connections/osarh", peopleOnly, managementGuard("connections:configure", "DELETE /companies/:companyId/database-connections/osarh"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await connections.remove(companyId(req), userId(req)));
  });

  return router;
}

export const OSARH_DB_CONFIG_REQUEST_PATH = "/api/osarh-db-sidecar/config-request";

/**
 * The database sidecar asks for its connection after a restart. Signed with
 * the sidecar secret; the answer is a push to the sidecar, never a body.
 */
export function osarhDbSidecarCallbackRoutes(options: {
  connections: Pick<DatabaseConnectionService, "pushAll">;
  configSource?: () => { secret: string } | null;
  now?: () => number;
}) {
  const router = Router();
  const configSource = options.configSource ?? optionalOsarhDbSidecarConfig;
  let lastPushAt = 0;
  router.post("/api/osarh-db-sidecar/config-request", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const config = configSource();
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
    const verdict = verifyOsarhDbSignature({
      secret: config?.secret,
      method: "POST",
      path: OSARH_DB_CONFIG_REQUEST_PATH,
      timestamp: req.header(OSARH_DB_TIMESTAMP_HEADER),
      signature: req.header(OSARH_DB_SIGNATURE_HEADER),
      body: raw,
      now: options.now?.(),
    });
    if (!verdict.ok) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const now = options.now?.() ?? Date.now();
    if (now - lastPushAt < 10_000) {
      res.status(202).json({ accepted: true, throttled: true });
      return;
    }
    lastPushAt = now;
    res.status(202).json({ accepted: true });
    void options.connections.pushAll("sidecar_request").catch((error: unknown) => {
      logger.warn({ err: error instanceof Error ? error.name : "error" }, "database connection push after the sidecar's request failed");
    });
  });
  return router;
}
