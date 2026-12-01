import * as Sentry from "@sentry/nextjs";
import { buildWebSentryOptions } from "./src/lib/sentry";

const options = buildWebSentryOptions({
  dsn: process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN,
  release:
    process.env.SENTRY_RELEASE || process.env.NEXT_PUBLIC_SENTRY_RELEASE || process.env.GIT_SHA,
  environment: process.env.NODE_ENV,
});

if (options) {
  Sentry.init(options);
}
