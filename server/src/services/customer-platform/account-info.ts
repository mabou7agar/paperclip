import type { CustomerDbCell } from "./sidecar-client.js";
import { customerDbToolErrorMessage, type CustomerDbQueryActor, type CustomerDbQueryService } from "./queries.js";
import { accountParams } from "./configured-sql.js";
import type { InfoTopic, PlatformProfile } from "./platform-api.js";

/**
 * Fixed questions about one account, answered with the company's own
 * configured queries (profile infoTopics; the model writes no SQL). Each
 * query is read-only, checked by the SQL guard when saved and again when run,
 * takes at most the account id as its parameter, and its rows go through the
 * masker and row cap like any query. A query that fails answers with an error
 * for that query only; nothing is ever guessed.
 */

export interface InfoTopicQueryResult {
  rows: Array<Record<string, CustomerDbCell>>;
  rowCount: number;
  truncated: boolean;
}

export interface InfoTopicAnswer {
  question: string;
  accountId: string;
  results: Record<string, InfoTopicQueryResult | { error: string }>;
}

export function infoTopicById(profile: Pick<PlatformProfile, "infoTopics">, id: unknown): InfoTopic | null {
  return typeof id === "string" ? profile.infoTopics.find((topic) => topic.id === id) ?? null : null;
}

export function infoTopicIds(profile: Pick<PlatformProfile, "infoTopics">): string[] {
  return profile.infoTopics.map((topic) => topic.id);
}

/** The answer when no customer data source is set: unknown, never a guess. */
export function unknownTopicAnswer(question: string, accountId: string): Record<string, unknown> {
  return {
    question,
    accountId,
    unknown: true,
    message: "No customer data source is set up, so this is unknown. Say you will check with the team instead of guessing.",
  };
}

function records(columns: string[], rows: CustomerDbCell[][]): Array<Record<string, CustomerDbCell>> {
  return rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index] ?? null])));
}

export async function answerInfoTopic(
  queries: Pick<CustomerDbQueryService, "run">,
  input: { companyId: string; databaseId: string; actor: CustomerDbQueryActor; accountId: string; topic: InfoTopic; tool: string },
): Promise<InfoTopicAnswer> {
  const results: InfoTopicAnswer["results"] = {};
  for (const query of input.topic.queries) {
    try {
      const answer = await queries.run({
        companyId: input.companyId,
        databaseId: input.databaseId,
        actor: input.actor,
        accountId: input.accountId,
        tool: input.tool,
        question: input.topic.id,
        maxQueriesPerRun: 20,
        scope: query.scope,
        sql: query.sql,
        params: accountParams(query.sql, input.accountId),
      });
      results[query.name] = { rows: records(answer.columns, answer.rows), rowCount: answer.rowCount, truncated: answer.truncated };
    } catch (error) {
      results[query.name] = { error: customerDbToolErrorMessage(error) };
    }
  }
  return { question: input.topic.id, accountId: input.accountId, results };
}
