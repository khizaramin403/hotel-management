import { Router, type NextFunction, type Request, type Response } from "express";
import swaggerUi from "swagger-ui-express";
import { buildAuthOpenApiSpec } from "./openapi";

/** Builds the `/docs` router serving Swagger UI and the OpenAPI 3.0 JSON specification. */
export function createDocsRouter(): Router {
  const router = Router();
  const spec = buildAuthOpenApiSpec();
  const rawHtml = swaggerUi.generateHTML(spec, {
    customSiteTitle: "Auth Service API Docs",
  });
  const html = rawHtml.replace("<head>", '<head>\n  <base href="/docs/">');

  router.use((_req: Request, res: Response, next: NextFunction) => {
    // Allow Swagger UI's inline styles and script bundle on /docs in local HTTP environments.
    res.removeHeader("Content-Security-Policy");
    next();
  });

  router.get("/openapi.json", (_req: Request, res: Response) => {
    res.status(200).json(spec);
  });

  router.use(swaggerUi.serveWithOptions({ redirect: false }));
  router.get("/", (_req: Request, res: Response) => {
    res.status(200).type("html").send(html);
  });

  return router;
}
