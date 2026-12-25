// From /app via tsx. Only the native service can remove a checkout.
import {randomBytes} from 'node:crypto'
import {createInterface} from 'node:readline'
import {expireReconstructableGitWorkspace} from './server/src/services/git-workspace-expiration.ts'
import {executionWorkspaces as w, issues as i, createDb, closeRegisteredClients} from './packages/db/src/index.ts'
import {and,eq,sql} from './server/node_modules/drizzle-orm/index.js'
import {createStorageServiceFromConfig} from './server/src/storage/index.ts'
import {loadConfig} from './server/src/config.ts'
import {startTaskDrain} from './server/src/services/task-admission.ts'
startTaskDrain()
const config=loadConfig()
const db=createDb(config.databaseUrl)
const {PROJECT_ID,COMPANY_ID}=process.env
const query = tx => tx.select({workspace:w,completed:i.completedAt,version:sql`greatest(${w.updatedAt},${i.updatedAt})::text`})
  .from(w).innerJoin(i,and(eq(i.id,w.sourceIssueId),eq(i.companyId,w.companyId)))
  .where(and(eq(w.companyId,COMPANY_ID),eq(w.projectId,PROJECT_ID),eq(w.strategyType,'git_worktree'),
    eq(w.status,'active'),eq(i.status,'done'),sql`${i.completedAt}<now()-interval '24 hours'`)).orderBy(i.completedAt)
const due = row => new Date(row.completed.getTime()+config.gitRestorePointTerminalDelayDays*86400000)
const identity = ({workspace:w,version}) => [w.id,w.cwd,w.sourceIssueId,version]

async function requireMatch() {
  const token = randomBytes(32).toString('hex')
  const lines = createInterface({input:process.stdin})
  const timeout = setTimeout(() => lines.close(), 120_000)
  try {
    console.log('CHECK '+token)
    for await (const line of lines) {
      if (line === token) return
      break
    }
    throw new Error('archive_not_confirmed')
  } finally {
    clearTimeout(timeout)
    lines.close()
  }
}

try {
  const rows = await query(db)
  const request = JSON.parse(process.env.COLD_REQUEST || 'null')
  if (!request) {
    for (const row of rows) if (due(row)<=new Date()) console.log('COLD',JSON.stringify(identity(row)))
  } else {
    const match = rows.find(row => JSON.stringify(identity(row)) === JSON.stringify(request))
    let outcome = {expired:false,skipReason:'workspace_changed'}
    if (match && due(match)<=new Date() && config.gitRestorePointsEnabled) {
      const result = await expireReconstructableGitWorkspace(db,match.workspace,{
        dryRun:false, expireBase:false, now:new Date(), beforeDelete:requireMatch,
        restorePoint:{
          storage:createStorageServiceFromConfig(config),
          notBefore:due(match),
          keyDurable:config.storageProvider!=='s3'||Boolean(process.env.PAPERCLIP_SECRETS_MASTER_KEY?.trim()),
        },
      })
      outcome = {expired:result.expired,skipReason:result.skipReason,reclaimedBytes:result.reclaimedBytes}
    }
    console.log('RESULT '+JSON.stringify(outcome))
  }
} finally { await closeRegisteredClients() }
process.exit(0)
