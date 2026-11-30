import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { companySecrets, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { secretService } from "../secrets.js";

/** Which secret a server or database field holds; used only in secret names and descriptions, never values. */
export type SecretField = "server_private_key" | "database_password" | "platform_api_token" | "platform_api_signing_secret";

const DESCRIPTIONS: Record<SecretField, string> = {
  server_private_key: "SSH private key of a server used to reach external databases",
  database_password: "Password of a read-only external database user",
  platform_api_token: "Service token for the customer platform API (account setting changes)",
  platform_api_signing_secret: "Request signing secret for the customer platform API (account setting changes)",
};

/**
 * Company secrets behind the server and database settings. Values go into the
 * encrypted secret store and come back out only for the database service push.
 */
export function secretFields(db: Db) {
  const secrets = secretService(db);
  return {
    /** Store (or rotate) one value and return the secret id. */
    async store(companyId: string, existingId: string | null, field: SecretField, value: string, actorUserId: string | null): Promise<string> {
      if (existingId) {
        try {
          await secrets.rotate(existingId, { value }, { userId: actorUserId ?? undefined });
          return existingId;
        } catch (error) {
          logger.warn({ field, err: error instanceof Error ? error.name : "error" }, "external database secret rotation failed; storing a new secret");
        }
      }
      const suffix = randomUUID();
      const created = await secrets.create(
        companyId,
        {
          name: `database.${field}.${suffix.slice(0, 8)}`,
          key: `DATABASE_${field.toUpperCase()}_${suffix.replaceAll("-", "_")}`.toUpperCase(),
          provider: "local_encrypted",
          managedMode: "paperclip_managed",
          value,
          description: DESCRIPTIONS[field],
        },
        { userId: actorUserId ?? undefined },
      );
      if (existingId) await secrets.remove(existingId).catch(() => undefined);
      return created.id as string;
    },

    async remove(id: string | null): Promise<void> {
      if (id) await secrets.remove(id).catch(() => undefined);
    },

    /** The decrypted value, for the database service push only. */
    async resolve(companyId: string, id: string): Promise<string> {
      return secrets.resolveSecretValue(companyId, id, "latest");
    },

    /** Which of these secret ids exist and are active. */
    async active(companyId: string, ids: Array<string | null>): Promise<Set<string>> {
      const wanted = ids.filter((id): id is string => Boolean(id));
      if (wanted.length === 0) return new Set();
      const rows = await db
        .select({ id: companySecrets.id })
        .from(companySecrets)
        .where(and(eq(companySecrets.companyId, companyId), inArray(companySecrets.id, wanted), eq(companySecrets.status, "active")));
      return new Set(rows.map((row) => row.id));
    },
  };
}

export type SecretFields = ReturnType<typeof secretFields>;
