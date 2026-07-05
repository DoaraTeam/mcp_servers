import sql from "mssql";
import { createHash } from "crypto";
import { createLogger } from "../../../core/logger.js";

const log = createLogger({ module: "db" });

export interface ConnectionConfigInput {
  host?: string;
  // Credential submit qua form (FE) luôn là string — mssql/tedious lại bắt
  // buộc port phải là number, nên phải nhận cả 2 rồi ép kiểu ở buildConfig.
  port?: number | string;
  user?: string;
  password?: string;
  database?: string;
}

function buildConfig(override?: ConnectionConfigInput) {
  return {
    user: override?.user ?? process.env.DB_USER ?? "sa",
    password: override?.password ?? process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    server: override?.host ?? process.env.DB_SERVER ?? "localhost",
    database: override?.database ?? process.env.DB_NAME ?? "master",
    port: Number(override?.port ?? process.env.DB_PORT ?? 1433),
    options: {
      encrypt: false,
      trustServerCertificate: true,
    },
  };
}

// Cache pool theo từng config khác nhau (mỗi owner/user có thể truyền
// connectionConfig riêng qua tool argument — không dùng chung 1 pool nữa).
const pools = new Map<string, Promise<sql.ConnectionPool>>();

// Giai đoạn 4, Step 4 — mỗi credential riêng tạo 1 pool riêng, KHÔNG BAO GIỜ
// tự dọn trước đây -> rò rỉ connection/memory vô hạn theo số user theo thời
// gian. Idle timeout đơn giản hơn LRU (đủ dùng cho quy mô hiện tại) — đồng hồ
// reset mỗi lần pool được DÙNG (getDbPool), hết hạn thì tự đóng + xoá khỏi cache.
const IDLE_TIMEOUT_MS = Number(
  process.env.DB_POOL_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000, // 30 phút
);
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

function configCacheKey(config: ReturnType<typeof buildConfig>): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function clearIdleTimer(cacheKey: string): void {
  const timer = idleTimers.get(cacheKey);
  if (timer) {
    clearTimeout(timer);
    idleTimers.delete(cacheKey);
  }
}

function scheduleIdleClose(cacheKey: string, config: ReturnType<typeof buildConfig>): void {
  clearIdleTimer(cacheKey);
  idleTimers.set(
    cacheKey,
    setTimeout(() => {
      idleTimers.delete(cacheKey);
      const poolPromise = pools.get(cacheKey);
      pools.delete(cacheKey);
      poolPromise
        ?.then((pool) => pool.close())
        .catch((err) => log.warn({ err, host: config.server, database: config.database }, "Error closing idle SQL Server connection pool"));
      log.info({ host: config.server, database: config.database, idleTimeoutMs: IDLE_TIMEOUT_MS }, "Closed idle SQL Server connection pool");
    }, IDLE_TIMEOUT_MS),
  );
}

/**
 * Lấy connection pool — cache theo hash config, dùng chung pool cho
 * cùng 1 connectionConfig (hoặc cùng .env mặc định khi không truyền gì).
 */
export async function getDbPool(connectionConfig?: ConnectionConfigInput) {
  const config = buildConfig(connectionConfig);
  const cacheKey = configCacheKey(config);

  if (!pools.has(cacheKey)) {
    // KHÔNG log password — chỉ log các field không nhạy cảm để trace connection nào đang mở.
    log.info({ host: config.server, port: config.port, database: config.database, user: config.user }, "Creating new SQL Server connection pool");

    const poolPromise = sql.connect(config).catch((err) => {
      // Không cache promise bị reject — nếu không, mọi lần gọi sau sẽ nhận
      // lại đúng cái lỗi cũ mãi mãi, kể cả khi sự cố (VD DB tạm mất kết nối) đã hết.
      pools.delete(cacheKey);
      clearIdleTimer(cacheKey);
      log.error({ err, host: config.server, database: config.database }, "Failed to connect to SQL Server");
      throw err;
    });
    pools.set(cacheKey, poolPromise);
  }

  // Mỗi lần pool được dùng (kể cả pool đã có sẵn trong cache) reset lại đồng
  // hồ idle — chỉ pool THẬT SỰ không ai dùng tới mới bị đóng.
  scheduleIdleClose(cacheKey, config);
  return pools.get(cacheKey)!;
}

/**
 * Hàm tiện ích chạy Query và format kết quả trả về cho MCP Tool
 * @param query Câu SQL cần chạy
 * @param maxRows Số dòng tối đa trả về để tránh tràn context LLM
 * @param connectionConfig Config SQL Server riêng (nếu không truyền, dùng .env mặc định)
 */
export async function executeMcpQuery(
  query: string,
  maxRows = 50,
  connectionConfig?: ConnectionConfigInput,
) {
  const pool = await getDbPool(connectionConfig);
  const result = await pool.request().query(query);

  // Nếu là câu lệnh DML (INSERT/UPDATE/DELETE) không trả về bảng dữ liệu
  if (!result.recordset) {
    return {
      content: [{ type: "text" as const, text: `Query executed successfully. Rows affected: ${result.rowsAffected.join(', ')}` }],
    };
  }

  const rows = result.recordset.slice(0, maxRows);
  let info = "";
  if (result.recordset.length > maxRows) {
    info = `\n(Note: Query returned ${result.recordset.length} rows, but only first ${maxRows} are shown here to save context space.)`;
  }

  return {
    content: [{ type: "text" as const, text: JSON.stringify(rows, null, 2) + info }],
  };
}
