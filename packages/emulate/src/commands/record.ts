import { existsSync, writeFileSync } from "fs";
import { isIPv6 } from "node:net";
import { resolve } from "path";
import { stringify as yamlStringify } from "yaml";
import pc from "picocolors";
import { assertPortFree, createRecordingProxy, serve, type ListeningServer } from "@emulators/core";
import { isLoopbackHost } from "../ai-network.js";
import { closeHttpServer, waitForListening } from "../api.js";
import { SERVICE_NAMES, SERVICE_REGISTRY, type ServiceName } from "../registry.js";

export interface RecordOptions {
  service: string;
  upstream: string;
  port: number;
  host: string;
  output: string;
  force: boolean;
}

/** Runs a recording proxy for one service until interrupted, then writes the extracted seed config. */
export async function recordCommand(options: RecordOptions): Promise<void> {
  const service = validateService(options.service);
  const host = options.host ?? "127.0.0.1";
  const proxy = createRecordingProxy({ upstream: options.upstream });
  assertCredentialsStayLoopback(proxy.upstream, host);
  const outputPath = validateOutput(options.output, options.force);
  const loadedSvc = await SERVICE_REGISTRY[service].load();

  await assertPortFree(host, options.port);
  const httpServer = serve({
    fetch: (request) => proxy.fetch(request),
    port: options.port,
    hostname: host,
  });
  try {
    await waitForListening(httpServer);
  } catch (error) {
    await closeHttpServer(httpServer);
    throw error;
  }

  const hasExtractor = loadedSvc.plugin.extractSeed !== undefined;
  printBanner(
    service,
    listeningUrl(httpServer, host, options.port),
    proxy.redactedUpstream,
    options.output,
    hasExtractor,
  );

  let stopping = false;
  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    void finish();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  async function finish(): Promise<void> {
    let exitCode = 0;
    try {
      await closeHttpServer(httpServer);
      await proxy.flush();
      const seed = loadedSvc.plugin.extractSeed?.(proxy.recordings());
      if (seed && Object.keys(seed).length > 0) {
        writeFileSync(outputPath, yamlStringify({ [service]: seed }), {
          encoding: "utf-8",
          flag: options.force ? "w" : "wx",
        });
        console.log(`\n  ${pc.green("Wrote")} ${options.output}`);
      } else {
        console.log(`\n  ${pc.yellow("No seed data extracted")}${pc.dim(", so nothing was written")}`);
      }
    } catch (error) {
      exitCode = 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`\n  ${pc.red("Could not write")} ${options.output}: ${message}`);
    }
    process.exit(exitCode);
  }
}

function validateService(service: string): ServiceName {
  if (!Object.hasOwn(SERVICE_REGISTRY, service)) {
    throw new Error(`Unknown service: ${service}. Available: ${SERVICE_NAMES.join(", ")}`);
  }
  return service as ServiceName;
}

function validateOutput(output: string, force: boolean): string {
  const path = resolve(output);
  if (!force && existsSync(path)) {
    throw new Error(`Output file already exists: ${output}. Pass --force to overwrite it.`);
  }
  return path;
}

/** Refuses a credentialed upstream URL when the proxy would be reachable beyond loopback. */
function assertCredentialsStayLoopback(upstream: string, host: string): void {
  const target = new URL(upstream);
  if (!target.username && !target.password) return;
  if (isLoopbackHost(host)) return;
  throw new Error(
    `Refusing to expose an upstream URL containing credentials on non-loopback host "${host}". Bind to a loopback address or send credentials on each client request instead.`,
  );
}

function listeningUrl(httpServer: ListeningServer, host: string, port: number): string {
  const address = httpServer.address();
  const bound = address && typeof address === "object" ? address.port : port;
  return `http://${displayHost(host)}:${bound}`;
}

function displayHost(host: string): string {
  if (host === "0.0.0.0" || host === "::") return "127.0.0.1";
  return isIPv6(host) ? `[${host}]` : host;
}

function printBanner(service: ServiceName, url: string, upstream: string, output: string, hasExtractor: boolean): void {
  const lines: string[] = [
    "",
    `  ${pc.bold("npx emulate record")} ${pc.dim(service)}`,
    "",
    `  ${pc.dim("proxy")}     ${pc.bold(url)}`,
    `  ${pc.dim("upstream")}  ${upstream}`,
    `  ${pc.dim("output")}    ${output}`,
    "",
  ];
  if (hasExtractor) {
    lines.push(`  ${pc.dim("Send traffic to the proxy, then press Ctrl+C to write the seed config.")}`);
  } else {
    lines.push(`  ${pc.dim("This service has no seed extractor, so the run records traffic only.")}`);
    lines.push(`  ${pc.dim("Press Ctrl+C to stop.")}`);
  }
  lines.push("");
  console.log(lines.join("\n"));
}
