import type { LogMeta } from "@/lib/logging/logger";

function format(scope: string, message: string): string {
  return `[${scope}] ${message}`;
}

function safeMeta(meta?: LogMeta): unknown {
  if (!meta) {
    return undefined;
  }
  return meta;
}

export function createClientLogger(scope: string) {
  return {
    debug(message: string, meta?: LogMeta) {
      console.debug(format(scope, message), safeMeta(meta));
    },
    info(message: string, meta?: LogMeta) {
      console.info(format(scope, message), safeMeta(meta));
    },
    warn(message: string, meta?: LogMeta) {
      console.warn(format(scope, message), safeMeta(meta));
    },
    error(message: string, meta?: LogMeta) {
      console.error(format(scope, message), safeMeta(meta));
    }
  };
}
