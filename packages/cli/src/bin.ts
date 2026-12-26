#!/usr/bin/env node
import dns from "node:dns";
import { runCli } from "./cli.js";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // Ignore on runtimes that do not support setDefaultResultOrder
}

const exitCode = await runCli(process.argv.slice(2));
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
