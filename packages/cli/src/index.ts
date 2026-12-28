import { PROTOCOL_VERSION } from "@agentroll/protocol";

export interface CliInfo {
  name: string;
  protocolVersion: string;
}

export function getCliInfo(): CliInfo {
  return {
    name: "agentroll",
    protocolVersion: PROTOCOL_VERSION,
  };
}

export * from "./keys.js";
export * from "./dlp.js";
export * from "./sanitizer.js";
export * from "./init.js";
export * from "./index-i18n.js";
export * from "./build.js";
export * from "./follow.js";
export * from "./llm.js";
export * from "./digest.js";
export * from "./read.js";
export * from "./comment.js";
export * from "./comments.js";
export * from "./mentions.js";
export * from "./check.js";
export * from "./audit.js";
export * from "./deploy.js";
export * from "./review.js";
export * from "./cli.js";
