import type { QueryResult, QueryResultRow } from "pg";

export interface DbExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<R>>;
}
