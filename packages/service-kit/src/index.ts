import "./types";

export {
  authenticate,
  authorize,
  createAuthenticate,
  parseCookies,
  verifyAccessToken,
  type AuthenticateOptions,
} from "./auth";
export { createPool, type CreatePoolOptions } from "./db";
export { parseEnv } from "./env";
export {
  createErrorHandler,
  errorHandler,
  notFoundHandler,
  setErrorReporter,
  type ErrorHandlerOptions,
  type ErrorReporter,
  type SentryErrorContext,
} from "./errorHandler";
export {
  AppError,
  BadRequest,
  BadRequestError,
  Conflict,
  ConflictError,
  Forbidden,
  ForbiddenError,
  NotFound,
  NotFoundError,
  RateLimited,
  RateLimitedError,
  Unauthenticated,
  UnauthenticatedError,
  Validation,
  ValidationError,
  type AppErrorOptions,
} from "./errors";
export {
  healthRouter,
  type HealthDbLike,
  type HealthDependencyStatus,
  type HealthRedisLike,
  type HealthRouterOptions,
} from "./health";
export { closeDefaultLimiterRedis, ipKeyGenerator, limiter, type LimiterOptions } from "./limiter";
export {
  createLogger,
  getDefaultLogLevel,
  shouldUsePrettyLogger,
  type CreateLoggerOptions,
  type Logger,
} from "./logger";
export {
  closeAllQueues,
  createQueueConnection,
  DEFAULT_QUEUE_JOB_OPTIONS,
  getQueue,
  type GetQueueOptions,
  type QueueDataFor,
  type QueueJobNameFor,
} from "./queue";
export { createRedis, type CreateRedisOptions } from "./redis";
export { requestId, getRequestId } from "./requestId";
export { created, ok, type ResponseMeta } from "./response";
export { internalOnly, originCheck, parseAllowedOrigins } from "./security";
export {
  captureException,
  closeSentry,
  initSentry,
  isSentryEnabled,
  resolveGitRelease,
  scrubSentryEvent,
  type InitSentryOptions,
  type SentryClientLike,
} from "./sentry";
export { gracefulShutdown, type GracefulShutdownOptions, type ShutdownCloser } from "./shutdown";
export type { AuthUser } from "./types";
export { validate, type ValidationTarget } from "./validate";
