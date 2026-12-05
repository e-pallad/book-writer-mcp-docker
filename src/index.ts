#!/usr/bin/env node
// stdio entry point: what Claude Desktop, Claude Code and `npx book-writer-mcp`
// launch. The HTTP entry point (http-server.ts) serves the same tools.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server";

createServer()
  .connect(new StdioServerTransport())
  .catch((error: unknown) => {
    console.error("book-writer-mcp could not start:", error);
    process.exit(1);
  });
