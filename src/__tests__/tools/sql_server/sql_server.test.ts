import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockGetAuthContextByProvider = vi.hoisted(() => vi.fn());
const mockGetDbPool = vi.hoisted(() => vi.fn());
const mockExecuteMcpQuery = vi.hoisted(() => vi.fn());

vi.mock("@/core/mcp-auth-client.js", () => ({
  getAuthContextByProvider: mockGetAuthContextByProvider,
}));

vi.mock("@/tools/sql_server/utils/db.js", () => ({
  getDbPool: mockGetDbPool,
  executeMcpQuery: mockExecuteMcpQuery,
}));

import { registerSqlServerTools, type RegisterSqlServerToolsOptions } from "@/tools/sql_server/sql_server.js";

type ToolHandler = (args: unknown, extra: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type ToolConfig = { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };

function registerAndCapture(options?: RegisterSqlServerToolsOptions) {
  const tools = new Map<string, ToolHandler>();
  const configs = new Map<string, ToolConfig>();
  const server = {
    registerTool: (name: string, config: ToolConfig, handler: ToolHandler) => {
      tools.set(name, handler);
      configs.set(name, config);
    },
    // registerSqlServerTools() cũng đăng ký 1 resource + 1 prompt (không liên
    // quan tới các test ở đây, chỉ cần no-op để registerSqlServerTools() chạy
    // hết được mà không throw).
    registerResource: () => {},
    registerPrompt: () => {},
  } as unknown as McpServer;
  registerSqlServerTools(server, options);
  return { tools, configs };
}

const EXTRA = { authInfo: { extra: { ownerId: "user-1" } } };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContextByProvider.mockResolvedValue({ host: "db.internal" });
});

describe("get_tables / get_table_schema", () => {
  it("get_tables returns list of tables", async () => {
    const query = vi.fn().mockResolvedValue({
      recordset: [
        { TableName: "Users" },
        { TableName: "Orders" },
      ],
    });
    mockGetDbPool.mockResolvedValue({ request: () => ({ query }) });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_tables")!({}, EXTRA);

    const tables = JSON.parse(result.content[0].text);
    expect(tables).toEqual(["Users", "Orders"]);
    expect(mockGetDbPool).toHaveBeenCalledWith({ host: "db.internal" });
  });

  it("get_table_schema returns columns of a table", async () => {
    const input = vi.fn();
    const query = vi.fn().mockResolvedValue({
      recordset: [
        { ColumnName: "Id", DataType: "int" },
        { ColumnName: "Email", DataType: "nvarchar" },
      ],
    });
    mockGetDbPool.mockResolvedValue({ request: () => ({ input, query }) });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_table_schema")!({ tableName: "Users" }, EXTRA);

    const schema = JSON.parse(result.content[0].text);
    expect(schema).toEqual([
      { ColumnName: "Id", DataType: "int" },
      { ColumnName: "Email", DataType: "nvarchar" },
    ]);
    expect(input).toHaveBeenCalledWith("tableName", "Users");
  });
});

describe("get_stored_procedures", () => {
  it("groups parameters by procedure name", async () => {
    const query = vi.fn().mockResolvedValue({
      recordset: [
        { ProcedureName: "GetCustomerOrders", ParameterName: "CustomerId", DataType: "int" },
      ],
    });
    mockGetDbPool.mockResolvedValue({ request: () => ({ query }) });

    const { tools } = registerAndCapture();
    const result = await tools.get("get_stored_procedures")!({}, EXTRA);

    expect(JSON.parse(result.content[0].text)).toEqual({
      GetCustomerOrders: [{ param: "CustomerId", type: "int" }],
    });
  });
});

describe("get_triggers", () => {
  it("delegates to executeMcpQuery with maxRows=100", async () => {
    mockExecuteMcpQuery.mockResolvedValue({ content: [{ type: "text", text: "[]" }] });

    const { tools } = registerAndCapture();
    await tools.get("get_triggers")!({}, EXTRA);

    expect(mockExecuteMcpQuery).toHaveBeenCalledWith(expect.stringContaining("sys.triggers"), 100, { host: "db.internal" });
  });
});

describe("execute_read_only_query — injection guards", () => {
  beforeEach(() => {
    mockExecuteMcpQuery.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  });

  it("allows a plain SELECT and forwards it with maxRows=50", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_read_only_query")!({ query: "SELECT * FROM Orders" }, EXTRA);

    expect(result.isError).toBeFalsy();
    expect(mockExecuteMcpQuery).toHaveBeenCalledWith("SELECT * FROM Orders", 50, { host: "db.internal" });
  });

  it("blocks stacked statements (semicolon injection)", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_read_only_query")!({ query: "SELECT 1; DROP TABLE Users" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Multiple SQL statements are not permitted");
    expect(mockExecuteMcpQuery).not.toHaveBeenCalled();
  });

  it.each(["INSERT", "UPDATE", "DELETE", "DROP", "TRUNCATE", "ALTER", "EXEC", "EXECUTE"])(
    "blocks %s inside a supposedly read-only query",
    async (keyword) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_read_only_query")!({ query: `${keyword} something` }, EXTRA);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Only SELECT queries are permitted");
    },
  );

  it.each(["GRANT", "REVOKE", "DENY"])("blocks DCL statement %s", async (keyword) => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_read_only_query")!({ query: `${keyword} SELECT ON Users TO public` }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("DCL statements");
  });

  it("does not false-positive on a keyword appearing inside a column/string value (word-boundary check)", async () => {
    // "Description" chứa chuỗi con không phải keyword thật — chỉ test 1 case
    // dễ gây false positive kiểu match chuỗi con thay vì word-boundary.
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_read_only_query")!(
      { query: "SELECT * FROM Orders WHERE Description = 'INSERTED manually'" },
      EXTRA,
    );

    // "INSERTED" chứa "INSERT" nhưng KHÔNG phải từ đứng riêng — hasKeyword dùng
    // \b nên không được match nhầm ở đây.
    expect(result.isError).toBeFalsy();
  });
});

describe("execute_write_query — injection guards", () => {
  beforeEach(() => {
    mockExecuteMcpQuery.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  });

  it.each(["INSERT INTO Orders VALUES (1)", "UPDATE Orders SET Status='x'", "DELETE FROM Orders WHERE Id=1"])(
    "allows a plain DML statement: %s",
    async (queryText) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_write_query")!({ query: queryText }, EXTRA);

      expect(result.isError).toBeFalsy();
      expect(mockExecuteMcpQuery).toHaveBeenCalledWith(queryText, 50, { host: "db.internal" });
    },
  );

  it.each(["DROP", "TRUNCATE", "ALTER", "CREATE", "EXEC", "EXECUTE", "GRANT", "REVOKE", "DENY"])(
    "blocks DDL/DCL/EXEC keyword %s",
    async (keyword) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_write_query")!({ query: `${keyword} something` }, EXTRA);

      expect(result.isError).toBe(true);
    },
  );

  it("blocks stacked statements", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_write_query")!(
      { query: "UPDATE Orders SET Status='x'; DROP TABLE Orders" },
      EXTRA,
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Multiple SQL statements are not permitted");
  });
});

describe("execute_ddl_query — injection guards", () => {
  beforeEach(() => {
    mockExecuteMcpQuery.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  });

  it.each([
    "CREATE TABLE movies (id INT PRIMARY KEY, name NVARCHAR(200))",
    "ALTER TABLE movies ADD popularity FLOAT",
  ])("allows a plain CREATE TABLE / ALTER TABLE statement: %s", async (queryText) => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_ddl_query")!({ query: queryText }, EXTRA);

    expect(result.isError).toBeFalsy();
    expect(mockExecuteMcpQuery).toHaveBeenCalledWith(queryText, 50, { host: "db.internal" });
  });

  it("allows ALTER TABLE ... DROP COLUMN (structural change, not a whole-object drop)", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_ddl_query")!(
      { query: "ALTER TABLE movies DROP COLUMN popularity" },
      EXTRA,
    );

    expect(result.isError).toBeFalsy();
    expect(mockExecuteMcpQuery).toHaveBeenCalled();
  });

  it.each(["INSERT INTO movies VALUES (1)", "SELECT * FROM movies", "DELETE FROM movies"])(
    "rejects anything that isn't CREATE TABLE or ALTER TABLE: %s",
    async (queryText) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_ddl_query")!({ query: queryText }, EXTRA);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Only CREATE TABLE and ALTER TABLE");
      expect(mockExecuteMcpQuery).not.toHaveBeenCalled();
    },
  );

  it.each(["ALTER TABLE Users DROP TABLE Orders", "ALTER TABLE Users DROP DATABASE mydb"])(
    "blocks a whole-object DROP appearing inside an otherwise-valid ALTER TABLE statement (defense in depth): %s",
    async (queryText) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_ddl_query")!({ query: queryText }, EXTRA);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("DROP TABLE and DROP DATABASE are not permitted");
      expect(mockExecuteMcpQuery).not.toHaveBeenCalled();
    },
  );

  it.each(["TRUNCATE", "EXEC", "EXECUTE", "GRANT", "REVOKE", "DENY"])(
    "blocks %s appearing inside an ALTER TABLE statement",
    async (keyword) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_ddl_query")!(
        { query: `ALTER TABLE movies ADD CONSTRAINT x CHECK (1=1) ${keyword} something` },
        EXTRA,
      );

      expect(result.isError).toBe(true);
      expect(mockExecuteMcpQuery).not.toHaveBeenCalled();
    },
  );

  it("blocks stacked statements", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_ddl_query")!(
      { query: "CREATE TABLE movies (id INT); DROP TABLE Orders" },
      EXTRA,
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Multiple SQL statements are not permitted");
  });
});

describe("execute_stored_procedure — guards", () => {
  beforeEach(() => {
    mockExecuteMcpQuery.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  });

  it("allows a well-formed EXEC call", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_stored_procedure")!(
      { query: "EXEC GetCustomerOrders @CustomerId=1" },
      EXTRA,
    );

    expect(result.isError).toBeFalsy();
    expect(mockExecuteMcpQuery).toHaveBeenCalledWith("EXEC GetCustomerOrders @CustomerId=1", 50, { host: "db.internal" });
  });

  it("rejects a query that does not start with EXEC/EXECUTE", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_stored_procedure")!({ query: "SELECT * FROM Orders" }, EXTRA);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("must start with EXEC or EXECUTE");
  });

  it.each(["xp_cmdshell", "sp_configure", "sp_OACreate", "xp_regwrite"])(
    "blocks dangerous system stored procedure %s",
    async (sp) => {
      const { tools } = registerAndCapture();
      const result = await tools.get("execute_stored_procedure")!({ query: `EXEC ${sp} 'whoami'` }, EXTRA);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not permitted");
      expect(mockExecuteMcpQuery).not.toHaveBeenCalled();
    },
  );
});

describe("credential wiring", () => {
  it("resolves connectionConfig via mcp-auth using the ownerId from AuthInfo, not from tool args", async () => {
    mockExecuteMcpQuery.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    const { tools } = registerAndCapture();
    await tools.get("execute_read_only_query")!({ query: "SELECT 1" }, { authInfo: { extra: { ownerId: "user-42" } } });

    expect(mockGetAuthContextByProvider).toHaveBeenCalledWith("user-42", "sql_server");
  });

  it("fails cleanly (isError, no crash) when ownerId is missing from AuthInfo", async () => {
    const { tools } = registerAndCapture();
    const result = await tools.get("execute_read_only_query")!({ query: "SELECT 1" }, {});

    expect(result.isError).toBe(true);
    expect(mockExecuteMcpQuery).not.toHaveBeenCalled();
  });
});

describe("risk annotations (Giai đoạn 3 — Risk Gate đọc field này để chặn tool nguy hiểm)", () => {
  it("marks read-only tools with readOnlyHint: true", () => {
    const { configs } = registerAndCapture();

    for (const name of ["get_tables", "get_table_schema", "get_stored_procedures", "get_triggers", "execute_read_only_query"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: true });
    }
  });

  it("marks write/DDL/exec tools with destructiveHint: true — these run UNGATED today, Risk Gate not built yet", () => {
    const { configs } = registerAndCapture();

    for (const name of ["execute_write_query", "execute_ddl_query", "execute_stored_procedure"]) {
      expect(configs.get(name)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
  });
});

describe("registerSqlServerTools({ readOnly: true }) — Edge MCP Server", () => {
  it("registers only the 4 read-only tools", () => {
    const { tools } = registerAndCapture({ readOnly: true });

    expect(Array.from(tools.keys()).sort()).toEqual([
      "execute_read_only_query",
      "get_stored_procedures",
      "get_table_schema",
      "get_tables",
      "get_triggers",
    ]);
  });

  it("does not register execute_write_query, execute_ddl_query, or execute_stored_procedure", () => {
    const { tools } = registerAndCapture({ readOnly: true });

    for (const name of ["execute_write_query", "execute_ddl_query", "execute_stored_procedure"]) {
      expect(tools.has(name)).toBe(false);
    }
  });

  it("registers all 7 tools when readOnly is omitted, preserving default behavior", () => {
    const { tools } = registerAndCapture();

    expect(tools.size).toBe(8);
  });
});
