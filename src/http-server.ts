#!/usr/bin/env node
import express, { NextFunction, Request, Response } from "express";
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createServer } from "./server";
import { getProjectPaths } from "./storage/filestore";
import { OAuthStore } from "./auth/store";
import { BookOAuthProvider, CONSENT_PATH } from "./auth/provider";
import { createCorsMiddleware, parseAllowedOrigins } from "./http/cors";
import { createAuthDebugMiddleware } from "./http/debug";

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const DEFAULT_PORT = 3456;
const MAX_BODY_BYTES = "4mb";

const port = Number(process.env.PORT) || DEFAULT_PORT;
const host = process.env.HOST || "0.0.0.0";
const authToken = process.env.MCP_AUTH_TOKEN;
const publicUrl = process.env.MCP_PUBLIC_URL;
const oauthPassphrase = process.env.MCP_OAUTH_PASSPHRASE || authToken;
const allowedOrigins = parseAllowedOrigins(process.env.MCP_ALLOWED_ORIGINS);
const authDebug = process.env.MCP_DEBUG_AUTH === "1";

// One transport per MCP session, keyed by the session id issued on initialize.
const transports: Record<string, StreamableHTTPServerTransport> = {};
// When each session last sent a request. Connectors rarely send DELETE, so
// without a sweep every conversation would leave a server instance behind
// until the next restart. A swept session costs the client nothing: its id is
// then unknown, and an unknown id is answered statelessly (see below).
const lastSeen: Record<string, number> = {};
const SESSION_IDLE_MS = 30 * 60 * 1000;
const SESSION_SWEEP_MS = 5 * 60 * 1000;

function sendError(
  res: Response,
  status: number,
  code: number,
  message: string
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

// Compares hashes so the check runs in constant time regardless of token length.
function hasValidStaticToken(req: Request): boolean {
  if (!authToken) return false;
  const header = req.headers.authorization;
  // The scheme is case-insensitive (RFC 7235): "bearer" is as good as "Bearer".
  const match = header ? /^bearer\s+(.+)$/i.exec(header) : null;
  if (!match) return false;

  const provided = createHash("sha256").update(match[1].trim()).digest();
  const expected = createHash("sha256").update(authToken).digest();
  return timingSafeEqual(provided, expected);
}

async function createSession(): Promise<StreamableHTTPServerTransport> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sessionId) => {
      transports[sessionId] = transport;
      lastSeen[sessionId] = Date.now();
    },
  });

  transport.onclose = () => {
    if (transport.sessionId) {
      delete transports[transport.sessionId];
      delete lastSeen[transport.sessionId];
    }
  };

  // Every session gets its own server instance built from the shared factory.
  await createServer().connect(transport);
  return transport;
}

async function handleStateless(req: Request, res: Response): Promise<void> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  const server = createServer();
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

// The transport sends "text/event-stream" without a charset. That stream is
// always UTF-8, but clients and proxies that fall back to the historical
// ISO-8859-1 default for text/* turn every "äüö" into mojibake, so the charset
// is spelled out on the way out. writeHead is what the transport calls, and it
// replaces any header set earlier on the response.
function declareUtf8ContentType(res: Response): void {
  const originalWriteHead = res.writeHead.bind(res);

  res.writeHead = function patchedWriteHead(
    this: Response,
    ...args: unknown[]
  ) {
    const headers = args.find(
      (arg) => typeof arg === "object" && arg !== null && !Array.isArray(arg)
    ) as Record<string, unknown> | undefined;

    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        if (
          key.toLowerCase() === "content-type" &&
          typeof value === "string" &&
          value.startsWith("text/") &&
          !/;\s*charset=/i.test(value)
        ) {
          headers[key] = `${value}; charset=utf-8`;
        }
      }
    }

    return (originalWriteHead as (...a: unknown[]) => Response)(...args);
  } as Response["writeHead"];
}

async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  declareUtf8ContentType(res);
  if (sessionId && transports[sessionId]) lastSeen[sessionId] = Date.now();

  if (req.method === "POST") {
    let transport = sessionId ? transports[sessionId] : undefined;
    if (!transport) {
      if (sessionId) {
        // Sessions live in memory, so every restart (e.g. an auto-update)
        // orphans the ids clients still hold, and some clients, claude.ai
        // among them, then report the server as unreachable instead of
        // re-initializing on 404. The tools keep no per-session state, so
        // answer from a throwaway stateless transport.
        await handleStateless(req, res);
        return;
      }
      if (!isInitializeRequest(req.body)) {
        sendError(res, 400, -32000, "Bad Request: no valid session ID provided");
        return;
      }
      transport = await createSession();
    }

    await transport.handleRequest(req, res, req.body);
    return;
  }

  // GET opens the notification stream, DELETE terminates the session.
  const transport = sessionId ? transports[sessionId] : undefined;
  if (!transport) {
    sendError(res, 404, -32001, "Session not found");
    return;
  }
  await transport.handleRequest(req, res);
}

function main() {
  if (!authToken) {
    console.error(
      "MCP_AUTH_TOKEN is not set. Refusing to start an unauthenticated HTTP server."
    );
    process.exit(1);
  }

  const app = express();
  app.disable("x-powered-by");
  // Trust the first hop (cloudflared/docker-compose network) so
  // express-rate-limit can read X-Forwarded-For without throwing.
  app.set("trust proxy", 1);

  // Before every route, including the OAuth endpoints and the auth middleware:
  // a CORS preflight has to be answered without a token, or a browser client
  // never gets as far as sending the authenticated request. See src/http/cors.ts.
  // Debug logging goes first so it also sees the preflights, which the CORS
  // middleware answers and does not pass on.
  if (authDebug) {
    app.use(createAuthDebugMiddleware());
  }
  app.use(createCorsMiddleware(allowedOrigins));

  const oauthEnabled = Boolean(publicUrl);
  let mcpAuth: (req: Request, res: Response, next: NextFunction) => void = (
    _req,
    _res,
    next
  ) => next();

  if (oauthEnabled) {
    const issuerUrl = new URL(publicUrl as string);
    if (issuerUrl.protocol !== "https:" && issuerUrl.hostname !== "localhost") {
      console.error(
        "MCP_PUBLIC_URL must use https (localhost excepted) for OAuth discovery to work."
      );
      process.exit(1);
    }

    const resourceUrl = new URL(MCP_PATH, issuerUrl);
    const store = new OAuthStore();
    store.pruneExpired();

    const provider = new BookOAuthProvider({
      store,
      passphrase: oauthPassphrase as string,
      resourceUrl: resourceUrl.href,
    });

    // The consent form is ours, so it is registered before the SDK router.
    app.post(
      CONSENT_PATH,
      express.urlencoded({ extended: false }),
      (req, res) => provider.handleConsent(req, res)
    );

    // Serves /authorize, /token, /register, /revoke and both metadata documents.
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl,
        resourceServerUrl: resourceUrl,
        resourceName: "Book Writer MCP",
        scopesSupported: ["mcp"],
      })
    );

    const bearerAuth = requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    });

    // Either auth path is accepted: the static token for clients that send a
    // header of their own, OAuth for connectors that run the full flow.
    mcpAuth = (req, res, next) => {
      if (hasValidStaticToken(req)) {
        next();
        return;
      }
      bearerAuth(req, res, next);
    };
  } else {
    mcpAuth = (req, res, next) => {
      if (hasValidStaticToken(req)) {
        next();
        return;
      }
      res.setHeader("WWW-Authenticate", 'Bearer realm="book-writer-mcp"');
      sendError(res, 401, -32001, "Unauthorized: a valid bearer token is required");
    };
  }

  app.get(HEALTH_PATH, (_req, res) => {
    res.json({
      status: "ok",
      sessions: Object.keys(transports).length,
      oauth: oauthEnabled,
    });
  });

  app.all(
    MCP_PATH,
    mcpAuth,
    express.json({ limit: MAX_BODY_BYTES }),
    (req, res, next) => {
      if (!["GET", "POST", "DELETE"].includes(req.method)) {
        res.set("Allow", "GET, POST, DELETE").status(405).end();
        return;
      }
      handleMcpRequest(req, res).catch(next);
    }
  );

  app.use((_req, res) => {
    sendError(res, 404, -32002, "Not found");
  });

  app.use((error: Error & { status?: number; expose?: boolean; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    // The message only: a body-parser error carries the raw request body,
    // which is manuscript text and does not belong in the container log.
    console.error("Error handling MCP request:", error.type ?? error.name, error.message);
    if (res.headersSent) {
      res.end();
      return;
    }
    // Client errors body-parser marks as safe to show: malformed JSON (400),
    // a body over the limit (413), a wrong charset (415).
    if (error.expose && error.status && error.status >= 400 && error.status < 500) {
      const parseError = error.type === "entity.parse.failed";
      sendError(res, error.status, parseError ? -32700 : -32600, parseError ? "Parse error" : error.message);
      return;
    }
    sendError(res, 500, -32603, "Internal server error");
  });

  const httpServer = app.listen(port, host, () => {
    console.error(
      `book-writer-mcp HTTP transport listening on http://${host}:${port}${MCP_PATH}`
    );
    console.error(`Book project directory: ${getProjectPaths().projectDir}`);
    if (oauthEnabled) {
      console.error(`OAuth enabled, issuer: ${publicUrl}`);
    } else {
      console.error(
        "OAuth disabled (MCP_PUBLIC_URL not set); static bearer token only."
      );
    }
    console.error(
      allowedOrigins
        ? `CORS restricted to: ${allowedOrigins.join(", ")}`
        : "CORS open to any origin (every /mcp request still needs a bearer token)."
    );
    if (authDebug) {
      console.error(
        "MCP_DEBUG_AUTH=1: logging redacted auth headers for every request."
      );
    }
  });

  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, at] of Object.entries(lastSeen)) {
      if (at < cutoff) void transports[id]?.close();
    }
  }, SESSION_SWEEP_MS);
  sweep.unref();

  const shutdown = async () => {
    clearInterval(sweep);
    for (const transport of Object.values(transports)) {
      await transport.close();
    }
    httpServer.close(() => process.exit(0));
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main();
