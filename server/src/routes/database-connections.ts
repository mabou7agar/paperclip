import { Router, type Request, type Response, type NextFunction } from "express";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import {
  academyDataSourceSchema,
  osarhApiConnectionSchema,
  createDatabaseConnectionSchema,
  createServerSchema,
  pinHostKeySchema,
  updateDatabaseConnectionSchema,
  updateServerSchema,
} from "../services/osarh-db/schemas.js";
export { academyDataSourceSchema, osarhApiConnectionSchema, createDatabaseConnectionSchema, createServerSchema, pinHostKeySchema, updateDatabaseConnectionSchema, updateServerSchema };
import { assertBoard } from "./authz.js";
import { connectionManagementGuard, connectionRequestUserId } from "./connection-management-authz.js";
import type { DatabaseConnectionService } from "../services/osarh-db/connections.js";
import type { OsarhApiConnectionService } from "../services/osarh-db/osarh-api.js";
import { verifyOsarhDbSignature, OSARH_DB_SIGNATURE_HEADER, OSARH_DB_TIMESTAMP_HEADER } from "../services/osarh-db/signature.js";
import { optionalOsarhDbSidecarConfig } from "../services/osarh-db/sidecar-config.js";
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
  osarhApi?: Pick<OsarhApiConnectionService, "view" | "save" | "remove" | "test"> | null;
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
    res.json({ servers: await servers.list(companyId(req)), sidecarConfigured: optionalOsarhDbSidecarConfig() !== null });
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
    res.json({ ...(await connections.list(companyId(req))), sidecarConfigured: optionalOsarhDbSidecarConfig() !== null });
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

  // Academy data source: the one database the customer tools read.
  router.put("/companies/:companyId/academy-data-source", ...configure("PUT /companies/:companyId/academy-data-source"), validate(academyDataSourceSchema), async (req, res) => {
    res.json(await connections.setAcademyDataSource(companyId(req), req.body.databaseId, userId(req)));
  });

  // OSARH API: base URL and service token for owner-confirmed academy setting changes. The token is never returned.
  const { osarhApi } = options;
  if (osarhApi) {
    router.get("/companies/:companyId/osarh-api-connection", ...read("GET /companies/:companyId/osarh-api-connection"), async (req, res) => {
      res.json(await osarhApi.view(companyId(req)));
    });
    router.put("/companies/:companyId/osarh-api-connection", ...configure("PUT /companies/:companyId/osarh-api-connection"), validate(osarhApiConnectionSchema), async (req, res) => {
      res.json(await osarhApi.save(companyId(req), req.body, userId(req)));
    });
    router.delete("/companies/:companyId/osarh-api-connection", ...configure("DELETE /companies/:companyId/osarh-api-connection"), async (req, res) => {
      res.json(await osarhApi.remove(companyId(req), userId(req)));
    });
    router.post("/companies/:companyId/osarh-api-connection/test", ...configure("POST /companies/:companyId/osarh-api-connection/test"), async (req, res) => {
      res.json(await osarhApi.test(companyId(req), userId(req)));
    });
  }

  return router;
}

export const OSARH_DB_CONFIG_REQUEST_PATH = "/api/osarh-db-sidecar/config-request";

/**
 * The database sidecar asks for its servers and databases after a restart.
 * Signed with the sidecar secret; the answer is a push to the sidecar, never a body.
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
      logger.warn({ err: error instanceof Error ? error.name : "error" }, "servers and databases push after the sidecar's request failed");
    });
  });
  return router;
}
