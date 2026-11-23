#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ConnectServer } from "./server.js";
import { sendAuthCommand } from "./auth-ipc.js";
import { CONNECT_API_TOKEN_NAME, SecretVault } from "./secrets.js";

async function readSecret(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("pipe the secret on standard input; interactive input is not supported");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 65536) throw new Error("secret input exceeds 65536 bytes");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

interface CliDependencies {
  vault?: SecretVault;
  readSecret?: () => Promise<string>;
  output?: (message: string) => void;
  authCommand?: typeof sendAuthCommand;
}

export async function runCli(argv: string[], dependencies: CliDependencies = {}): Promise<void> {
  if (argv[0] === "auth") {
    const [, action, name] = argv;
    if ((action !== "create" && action !== "rotate" && action !== "revoke" && action !== "list") ||
        (action === "list" ? argv.length !== 2 : argv.length !== 3 || !name || name.startsWith("-"))) {
      throw new Error("usage: tlconnect auth create|rotate|revoke token-name | tlconnect auth list");
    }
    const result = await (dependencies.authCommand ?? sendAuthCommand)(action, name);
    (dependencies.output ?? console.log)(result);
    return;
  }
  if (argv[0] === "secret") {
    const [, action, ...args] = argv;
    if ((action !== "set" && action !== "delete" && action !== "import") ||
        (action === "import" ? args.length > 1 : args.length !== 1) ||
        args.some((arg) => arg.startsWith("-"))) {
      throw new Error("usage: tlconnect secret set NAME | delete NAME | import [LEGACY_FILE]");
    }
    if (action !== "import" && args[0] === CONNECT_API_TOKEN_NAME) {
      throw new Error("the Connect API token name is reserved");
    }
    const vault = dependencies.vault ?? new SecretVault();
    const output = dependencies.output ?? console.log;
    if (action === "set") {
      await vault.put({ name: args[0], key: await (dependencies.readSecret ?? readSecret)() });
      output("Secret stored in OS credential store.");
    } else if (action === "delete") {
      await vault.delete(args[0]);
      output("Secret deleted from OS credential store.");
    } else {
      const count = await vault.importLegacy(args[0]);
      output(`Imported ${count} secrets; the legacy file was not deleted.`);
    }
    return;
  }

  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: "string", short: "c" },
      port: { type: "string", short: "p" },
      host: { type: "string" },
    },
  });
  const port = values.port ? parseInt(values.port, 10) : undefined;
  const server = new ConnectServer({ configPath: values.config, port, host: values.host });
  await server.start();
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "command failed");
    process.exitCode = 1;
  });
}
