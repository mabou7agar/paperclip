import { createDb, closeRegisteredClients } from "@paperclipai/db";
import { loadConfig } from "../../src/config.js";
import { startTaskDrain } from "../../src/services/task-admission.js";
import { resumeCheck } from "../../src/services/check-results/resume.js";

// No worker can run in this short-lived operator process.
startTaskDrain();
const companyId = process.env.CHECK_COMPANY_ID;
const projectId = process.env.CHECK_PROJECT_ID;
if (!companyId || !projectId) throw Error("check_scope_required");
try {
  const receipt = JSON.parse(Buffer.from(process.env.STAGING_RECEIPT ?? "", "base64").toString());
  const db = createDb(loadConfig().databaseUrl);
  const outcome = await resumeCheck(db, {companyId,projectId}, receipt);
  console.log("CHECK_RESULT", JSON.stringify(outcome));
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  console.error(/^check_[a-z_]+$/.test(message) ? message : "check_submission_failed");
  process.exitCode = 1;
} finally {
  await closeRegisteredClients();
}
process.exit(process.exitCode ?? 0);
