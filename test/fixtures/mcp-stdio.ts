import * as Arr from "effect/Array";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "files", version: "1" });
server.registerTool("where", { description: "Where this server runs" }, () => ({
  content: [
    {
      type: "text",
      text: `ROOT=${Bun.env.ROOT ?? ""} NOT-A-NAME=${Bun.env["NOT-A-NAME"] ?? ""} ${Arr.join(Bun.argv.slice(2), " ")}`,
    },
  ],
}));
await server.connect(new StdioServerTransport());
