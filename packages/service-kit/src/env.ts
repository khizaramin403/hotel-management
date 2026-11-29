import type { z } from "zod";

/** Parses and validates environment variables against a Zod schema without leaking secret values. */
export function parseEnv<TSchema extends z.ZodType>(
  schema: TSchema,
  source: Record<string, string | undefined> = process.env,
): z.infer<TSchema> {
  const result = schema.safeParse(source);
  if (result.success) {
    return result.data;
  }

  const lines = result.error.issues.map((issue) => {
    const key = issue.path.length > 0 ? issue.path.map(String).join(".") : "env";
    return `  - ${key}: ${issue.message}`;
  });

  throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
}
