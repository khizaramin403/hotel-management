import { generateAndWriteVapidKeys } from "../src/services/vapid";

const { envPath } = generateAndWriteVapidKeys();
process.stdout.write(`VAPID keys written to ${envPath}\n`);
