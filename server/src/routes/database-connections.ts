import { Router, type Request, type Response, type NextFunction } from "express";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import {
  academyDataSourceSchema,
  platformApiConnectionSchema,
  createDatabaseConnectionSchema,
  createServerSchema,
  pinHostKeySchema,
  updateDatabaseConnectionSchema,
  updateServerSchema,
} from "../services/customer-platform/schemas.js";
export { academyDataSourceSchema, platformApiConnectionSchema, createDatabaseConnectionSchema, createServerSchema, pinHostKeySchema, updateDatabaseConnectionSchema, updateServerSchema };
import { assertBoard } from "./authz.js";
import { connectionManagementGuard, connectionRequestUserId } from "./connection-management-authz.js";
import type { DatabaseConnectionService } from "../services/customer-platform/connections.js";
import type { PlatformApiConnectionService } from "../services/customer-platform/platform-api.js";
import { verifyCustomerDbSignature, CUSTOMER_DB_SIGNATURE_HEADER, CUSTOMER_DB_TIMESTAMP_HEADER } from "../services/customer-platform/signature.js";
import { optionalCustomerDbSidecarConfig } from "../services/customer-platform/sidecar-config.js";
import { logger } from "../middleware/logger.js";

type RouteConnections = Pick<DatabaseConnectionService,
  "list" | "create" | "update" | "remove" | "test" | "setAcademyDataSource"> & {
  servers: Pick<DatabaseConnectionService["servers"], "list" | "create" | "update" | "remove" | "test" | "pinHostKey" | "unpinHostKey" | "generateKey">;
};

/**
 * Company settings > Connections > Servers and Databases. People only (board
 * sessions), and only those who may manage the company's connections.
 * Responses never carry a secret value: a saved secret shows as "saved", a
 * generated key shows only its public half.
 */
export function databaseConnectionRoutes(db: Db, options: {
  connections: RouteConnections;
  platformApi?: Pick<PlatformApiConnectionService, "view" | "save" | "remove" | "test"> | null;
}) {
  const router = Router();
  const managementGuard = connectionManagementGuard(db, "tool");
  const peopleOnly = (req: Request, _res: Response, next: NextFunction) => { assertBoard(req); next(); };
  const noStore = (_req: Request, res: Response, next: NextFunction) => { res.set("Cache-Control", "no-store"); next(); };
  const { connections } = options;
  const { servers } = connections;
  const companyId = (req: Request) => String(req.params.companyId);
  const serverId = (req: Request) => String(req.params.serverId);
  const databaseId = (req: Request) => String(req.params.databaseId);
  const userId = (req: Request) => connectionRequestUserId(req) ?? null;
  const read = (operation: string) => [noStore, peopleOnly, managementGuard("connections:read", operation)];
  const configure = (operation: string) => [noStore, peopleOnly, managementGuard("connections:configure", operation)];

  // Servers
  router.get("/companies/:companyId/database-servers", ...read("GET /companies/:companyId/database-servers"), async (req, res) => {
    res.json({ servers: await servers.list(companyId(req)), sidecarConfigured: optionalCustomerDbSidecarConfig() !== null });
  });
  router.post("/companies/:companyId/database-servers", ...configure("POST /companies/:companyId/database-servers"), validate(createServerSchema), async (req, res) => {
    res.status(201).json(await servers.create(companyId(req), req.body, userId(req)));
  });
  router.patch("/companies/:companyId/database-servers/:serverId", ...configure("PATCH /companies/:companyId/database-servers/:serverId"), validate(updateServerSchema), async (req, res) => {
    res.json(await servers.update(companyId(req), serverId(req), req.body, userId(req)));
  });
  router.delete("/companies/:companyId/database-servers/:serverId", ...configure("DELETE /companies/:companyId/database-servers/:serverId"), async (req, res) => {
    res.json(await servers.remove(companyId(req), serverId(req), userId(req)));
  });
  router.post("/companies/:companyId/database-servers/:serverId/test", ...configure("POST /companies/:companyId/database-servers/:serverId/test"), async (req, res) => {
    res.json(await servers.test(companyId(req), serverId(req), userId(req)));
  });
  router.post("/companies/:companyId/database-servers/:serverId/generate-key", ...configure("POST /companies/:companyId/database-servers/:serverId/generate-key"), async (req, res) => {
    res.json(await servers.generateKey(companyId(req), serverId(req), userId(req)));
  });
  router.post("/companies/:companyId/database-servers/:serverId/pin-host-key", ...configure("POST /companies/:companyId/database-servers/:serverId/pin-host-key"), validate(pinHostKeySchema), async (req, res) => {
    res.json(await servers.pinHostKey(companyId(req), serverId(req), req.body.fingerprint, userId(req)));
  });
  router.delete("/companies/:companyId/database-servers/:serverId/pin-host-key", ...configure("DELETE /companies/:companyId/database-servers/:serverId/pin-host-key"), async (req, res) => {
    res.json(await servers.unpinHostKey(companyId(req), serverId(req), userId(req)));
  });

  // Databases
  router.get("/companies/:companyId/database-connections", ...read("GET /companies/:companyId/database-connections"), async (req, res) => {
    res.json({ ...(await connections.list(companyId(req))), sidecarConfigured: optionalCustomerDbSidecarConfig() !== null });
  });
  router.post("/companies/:companyId/database-connections", ...configure("POST /companies/:companyId/database-connections"), validate(createDatabaseConnectionSchema), async (req, res) => {
    res.status(201).json(await connections.create(companyId(req), req.body, userId(req)));
  });
  router.patch("/companies/:companyId/database-connections/:databaseId", ...configure("PATCH /companies/:companyId/database-connections/:databaseId"), validate(updateDatabaseConnectionSchema), async (req, res) => {
    res.json(await connections.update(companyId(req), databaseId(req), req.body, userId(req)));
  });
  router.delete("/companies/:companyId/database-connections/:databaseId", ...configure("DELETE /companies/:companyId/database-connections/:databaseId"), async (req, res) => {
    res.json(await connections.remove(companyId(req), databaseId(req), userId(req)));
  });
  router.post("/companies/:companyId/database-connections/:databaseId/test", ...configure("POST /companies/:companyId/database-connections/:databaseId/test"), async (req, res) => {
    res.json(await connections.test(companyId(req), databaseId(req), userId(req)));
  });

  // Customer data source: the one database the customer tools read (route name kept for compatibility).
  router.put("/companies/:companyId/academy-data-source", ...configure("PUT /companies/:companyId/academy-data-source"), validate(academyDataSourceSchema), async (req, res) => {
    res.json(await connections.setAcademyDataSource(companyId(req), req.body.databaseId, userId(req)));
  });

  // Platform API: base URL, secrets and the company's platform profile for owner-confirmed account setting changes. Secrets are never returned.
  const { platformApi } = options;
  if (platformApi) {
    router.get("/companies/:companyId/platform-api-connection", ...read("GET /companies/:companyId/platform-api-connection"), async (req, res) => {
      res.json(await platformApi.view(companyId(req)));
    });
    router.put("/companies/:companyId/platform-api-connection", ...configure("PUT /companies/:companyId/platform-api-connection"), validate(platformApiConnectionSchema), async (req, res) => {
      res.json(await platformApi.save(companyId(req), req.body, userId(req)));
    });
    router.delete("/companies/:companyId/platform-api-connection", ...configure("DELETE /companies/:companyId/platform-api-connection"), async (req, res) => {
      res.json(await platformApi.remove(companyId(req), userId(req)));
    });
    router.post("/companies/:companyId/platform-api-connection/test", ...configure("POST /companies/:companyId/platform-api-connection/test"), async (req, res) => {
      res.json(await platformApi.test(companyId(req), userId(req)));
    });
  }

  return router;
}

export const CUSTOMER_DB_CONFIG_REQUEST_PATH = "/api/osarh-db-sidecar/config-request";

/**
 * The database sidecar asks for its servers and databases after a restart.
 * Signed with the sidecar secret; the answer is a push to the sidecar, never a body.
 */
export function customerDbSidecarCallbackRoutes(options: {
  connections: Pick<DatabaseConnectionService, "pushAll">;
  configSource?: () => { secret: string } | null;
  now?: () => number;
}) {
  const router = Router();
  const configSource = options.configSource ?? optionalCustomerDbSidecarConfig;
  let lastPushAt = 0;
  router.post("/api/osarh-db-sidecar/config-request", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const config = configSource();
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
    const verdict = verifyCustomerDbSignature({
      secret: config?.secret,
      method: "POST",
      path: CUSTOMER_DB_CONFIG_REQUEST_PATH,
      timestamp: req.header(CUSTOMER_DB_TIMESTAMP_HEADER),
      signature: req.header(CUSTOMER_DB_SIGNATURE_HEADER),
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
      logger.warn({ err: error instanceof Error ? error.name : "error" }, "servers and databases push after the sidecar's request failed");
    });
  });
  return router;
}
