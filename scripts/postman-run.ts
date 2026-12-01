import fs from "node:fs";
import path from "node:path";
import newman from "newman";

interface PostmanItem {
  name: string;
  item?: PostmanItem[];
}

interface PostmanCollection {
  item: PostmanItem[];
  [key: string]: unknown;
}

interface PostmanEnvVar {
  key: string;
  value: string;
  type?: string;
  enabled?: boolean;
}

interface PostmanEnvironment {
  values: PostmanEnvVar[];
  [key: string]: unknown;
}

const SKIPPED_REQUEST_NAMES = new Set([
  "Get image upload URL (admin)",
  "Save uploaded image (admin)",
]);

function loadDotEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) {
    return;
  }
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function filterImageRequests(items: PostmanItem[]): PostmanItem[] {
  return items
    .filter((item) => !SKIPPED_REQUEST_NAMES.has(item.name))
    .map((item) => (item.item ? { ...item, item: filterImageRequests(item.item) } : item));
}

async function main(): Promise<void> {
  loadDotEnv(path.resolve(process.cwd(), ".env"));

  const collectionPath = path.resolve(
    process.cwd(),
    "postman/hotel-platform.postman_collection.json",
  );
  const environmentPath = path.resolve(
    process.cwd(),
    "postman/hotel-platform.postman_environment.json",
  );

  const collection = JSON.parse(fs.readFileSync(collectionPath, "utf8")) as PostmanCollection;
  collection.item = filterImageRequests(collection.item);

  const environment = JSON.parse(fs.readFileSync(environmentPath, "utf8")) as PostmanEnvironment;
  const hostUrl = (process.env.POSTMAN_HOST_URL?.trim() || "http://localhost:8080").replace(
    /\/+$/,
    "",
  );
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET?.trim();

  const envVarOverrides: Array<{ key: string; value: string }> = [
    { key: "host_url", value: hostUrl },
  ];
  if (webhookSecret) {
    envVarOverrides.push({ key: "webhook_secret", value: webhookSecret });
  }

  const folders = collection.item
    .filter((folder) => /^0[0-7]\b/.test(folder.name))
    .map((folder) => folder.name);

  const reportArgIdx = process.argv.indexOf("--report");
  const reportPath =
    (reportArgIdx !== -1 ? process.argv[reportArgIdx + 1]?.trim() : undefined) ||
    process.env.NEWMAN_REPORT_PATH?.trim() ||
    "";

  if (reportPath) {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
  }

  await new Promise<void>((resolve, reject) => {
    newman.run(
      {
        collection: collection as unknown as newman.NewmanRunOptions["collection"],
        environment: environment as unknown as newman.NewmanRunOptions["environment"],
        envVar: envVarOverrides,
        folder: folders,
        reporters: reportPath ? ["cli", "json"] : ["cli"],
        ...(reportPath ? { reporter: { json: { export: reportPath } } } : {}),
      },
      (err, summary) => {
        if (err) {
          reject(err);
          return;
        }
        const failures = summary?.run?.failures ?? [];
        if (failures.length > 0) {
          reject(new Error(`Newman run finished with ${failures.length} failure(s)`));
          return;
        }
        resolve();
      },
    );
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
