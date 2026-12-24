import { CommanderError } from "commander";
import { createProgram } from "./program.js";

const program = createProgram();
program
  .command("mcp")
  .description("Start the MCP server over stdio, supporting protocol 2026-07-28 and legacy versions")
  .action(async () => {
    await (await import("./mcp.js")).startMcpServer();
  });
program
  .command("record")
  .description("Record traffic from a real API and write the extracted seed config")
  .requiredOption("-s, --service <service>", "Service whose seed config to write")
  .requiredOption("-u, --upstream <url>", "Upstream API base URL to forward requests to")
  .option("-p, --port <port>", "Proxy port", process.env.EMULATE_PORT ?? process.env.PORT ?? "4000")
  .option("--host <host>", "Proxy listening address", "127.0.0.1")
  .option("-o, --output <file>", "Seed config file to write", "emulate.config.yaml")
  .option("-f, --force", "Overwrite the output file when it already exists")
  .action(async (opts) => {
    const portText = String(opts.port);
    if (!/^\d+$/.test(portText)) throw new Error(`Invalid port: ${opts.port}`);
    const port = Number(portText);
    if (port < 1 || port > 65535) throw new Error(`Invalid port: ${opts.port}`);
    const { recordCommand } = await import("./commands/record.js");
    await recordCommand({
      service: opts.service,
      upstream: opts.upstream,
      port,
      host: opts.host,
      output: opts.output,
      force: opts.force === true,
    });
  });

try {
  await program.parseAsync();
} catch (error) {
  const exitCode = error instanceof CommanderError ? error.exitCode : 1;
  if (exitCode) console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = exitCode;
}
