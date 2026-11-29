import { Router } from "express";

/** Builds a `/health` router reporting service status and uptime. */
export function healthRouter(serviceName: string): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: serviceName,
      uptime: Number(process.uptime().toFixed(2)),
    });
  });

  return router;
}
