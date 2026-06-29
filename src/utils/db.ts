import sql from "mssql";

const dbConfig = {
  user: process.env.DB_USER || "sa",
  password: process.env.DB_PASSWORD || "YourStrong@Passw0rd",
  server: process.env.DB_SERVER || "localhost",
  database: process.env.DB_NAME || "master",
  port: parseInt(process.env.DB_PORT || "1433"),
  options: {
    encrypt: false,
    trustServerCertificate: true,
  },
};

let poolPromise: Promise<sql.ConnectionPool> | null = null;

/**
 * Lấy connection pool dạng Singleton
 */
export async function getDbPool() {
  if (!poolPromise) {
    poolPromise = sql.connect(dbConfig);
  }
  return await poolPromise;
}

/**
 * Hàm tiện ích chạy Query và format kết quả trả về cho MCP Tool
 * @param query Câu SQL cần chạy
 * @param maxRows Số dòng tối đa trả về để tránh tràn context LLM
 */
export async function executeMcpQuery(query: string, maxRows = 50) {
  const pool = await getDbPool();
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
