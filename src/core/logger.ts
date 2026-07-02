import pino from "pino";

const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty", options: { colorize: true, ignore: "pid,hostname" } }
      : undefined,
});

// Tạo child logger gắn context cố định (tool name, module...)
export function createLogger(context: Record<string, string>) {
  return logger.child(context);
}

export default logger;
