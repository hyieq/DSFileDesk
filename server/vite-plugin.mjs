import { handle } from "./api.mjs";

/** 开发模式下把 /api 直接挂到 Vite 中间件，无需另开进程。 */
export function fileDeskApiPlugin() {
  return {
    name: "fnfiledesk-api",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/api/")) return next();
        void handle(req, res);
      });
    },
  };
}
