import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getDbPool, executeMcpQuery, type ConnectionConfigInput } from "@/tools/sql_server/utils/db.js";
import { withErrorHandling, ToolExecutionError } from "@/core/errors.js";
import { withAuthContext } from "@/core/with-auth-context.js";

const PROVIDER = "sql_server";

// Word-boundary match — prevents bypass via tab/newline (e.g. "INSERT\tINTO")
function hasKeyword(sql: string, ...keywords: string[]): boolean {
  return keywords.some(kw => new RegExp(`\\b${kw}\\b`).test(sql));
}

// Semicolon-based stacked statement detection (SELECT 1; DROP TABLE ...)
// No SQL parser — semicolons inside string literals are a known false-positive; acceptable tradeoff
function hasMultipleStatements(sql: string): boolean {
  const withoutTrailing = sql.replace(/;\s*$/, "");
  return withoutTrailing.includes(";");
}

// System stored procedures that can escape the DB sandbox or escalate privileges
const BLOCKED_SYSTEM_SPS = [
  "XP_CMDSHELL",        // shell command execution
  "XP_REGREAD",         // Windows registry read
  "XP_REGWRITE",        // Windows registry write
  "XP_REGDELETEKEY",
  "XP_REGDELETEVALUE",
  "XP_SERVICECONTROL",  // start/stop Windows services
  "XP_NTSEC_ENUMDOMAINS",
  "SP_CONFIGURE",       // change server config (e.g. enable xp_cmdshell)
  "SP_ADDLOGIN",        // add SQL Server login
  "SP_ADDSRVROLEMEMBER",
  "SP_ADDROLE",
  "SP_ADDROLEMEMBER",
  "SP_OACREATE",        // OLE Automation — arbitrary COM object execution
  "SP_OAMETHOD",
  "SP_OASETPROPERTY",
  "SP_OAGETPROPERTY",
];

export interface RegisterSqlServerToolsOptions {
  readOnly?: boolean;
}

export function registerSqlServerTools(
  server: McpServer,
  options: RegisterSqlServerToolsOptions = {},
) {
  // 1. TOOL: GET SCHEMA (Bảng & Cột)
  server.registerTool(
    "get_database_schema",
    {
      description: "Use this whenever the user asks what tables exist, what columns a table has, or anything about the database structure/schema. Returns every table name with its columns and data types. Call this FIRST before writing any query, and before using get_stored_procedures or get_triggers unless the user specifically asked about those.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("get_database_schema", withAuthContext(PROVIDER, async (_args: unknown, connectionConfig: ConnectionConfigInput | undefined) => {
      const pool = await getDbPool(connectionConfig);
      const result = await pool.request().query(`
        SELECT
            t.name AS TableName,
            c.name AS ColumnName,
            ty.name AS DataType
        FROM sys.tables t
        INNER JOIN sys.columns c ON t.object_id = c.object_id
        INNER JOIN sys.types ty ON c.user_type_id = ty.user_type_id
        ORDER BY t.name, c.column_id;
      `);

      const schema: Record<string, any[]> = {};
      result.recordset.forEach((row) => {
        if (!schema[row.TableName]) schema[row.TableName] = [];
        schema[row.TableName].push({ column: row.ColumnName, type: row.DataType });
      });

      return {
        content: [{ type: "text" as const, text: JSON.stringify(schema, null, 2) }],
      };
    }))
  );

  // 2. TOOL: GET STORED PROCEDURES
  server.registerTool(
    "get_stored_procedures",
    {
      description: "Use ONLY when the user specifically asks about stored procedures (not for general table/column/schema questions — use get_database_schema for those). Lists every stored procedure and its parameters.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("get_stored_procedures", withAuthContext(PROVIDER, async (_args: unknown, connectionConfig: ConnectionConfigInput | undefined) => {
      const query = `
        SELECT
            p.name AS ProcedureName,
            param.name AS ParameterName,
            t.name AS DataType
        FROM sys.procedures p
        LEFT JOIN sys.parameters param ON p.object_id = param.object_id
        LEFT JOIN sys.types t ON param.user_type_id = t.user_type_id
        ORDER BY p.name, param.parameter_id;
      `;

      const pool = await getDbPool(connectionConfig);
      const result = await pool.request().query(query);
      const procedures: Record<string, any[]> = {};

      result.recordset.forEach((row) => {
        if (!procedures[row.ProcedureName]) procedures[row.ProcedureName] = [];
        if (row.ParameterName) {
          procedures[row.ProcedureName].push({ param: row.ParameterName, type: row.DataType });
        }
      });

      return { content: [{ type: "text" as const, text: JSON.stringify(procedures, null, 2) }] };
    }))
  );

  // 3. TOOL: GET TRIGGERS
  server.registerTool(
    "get_triggers",
    {
      description: "Use ONLY when the user specifically asks about triggers (not for general table/column/schema questions — use get_database_schema for those). Lists every trigger and which table it belongs to.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("get_triggers", withAuthContext(PROVIDER, async (_args: unknown, connectionConfig: ConnectionConfigInput | undefined) => {
      const query = `
        SELECT
            tr.name AS TriggerName,
            t.name AS TableName,
            te.type_desc AS EventType
        FROM sys.triggers tr
        INNER JOIN sys.tables t ON tr.parent_id = t.object_id
        INNER JOIN sys.trigger_events te ON tr.object_id = te.object_id
        ORDER BY t.name, tr.name;
      `;
      return await executeMcpQuery(query, 100, connectionConfig);
    }))
  );

  // 4. TOOL: READ-ONLY QUERY (SELECT)
  server.registerTool(
    "execute_read_only_query",
    {
      description: "Execute a READ-ONLY SQL query (SELECT) to fetch data.",
      inputSchema: {
        query: z.string().describe("The SQL SELECT query to execute"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("execute_read_only_query", withAuthContext(PROVIDER, async ({ query }: { query: string }, connectionConfig: ConnectionConfigInput | undefined) => {
      const upper = query.trim().toUpperCase();

      if (hasMultipleStatements(upper)) {
        throw new ToolExecutionError("execute_read_only_query", "Multiple SQL statements are not permitted.");
      }

      if (hasKeyword(upper, "INSERT", "UPDATE", "DELETE", "DROP", "TRUNCATE", "ALTER", "EXEC", "EXECUTE")) {
        throw new ToolExecutionError("execute_read_only_query", "Only SELECT queries are permitted here.");
      }

      if (hasKeyword(upper, "GRANT", "REVOKE", "DENY")) {
        throw new ToolExecutionError("execute_read_only_query", "DCL statements (GRANT, REVOKE, DENY) are not permitted.");
      }

      return await executeMcpQuery(query, 50, connectionConfig);
    }))
  );

  if (!options.readOnly) {
  // 5. TOOL: WRITE QUERY (CRUD - INSERT, UPDATE, DELETE)
  server.registerTool(
    "execute_write_query",
    {
      description: "Execute a WRITE SQL query (INSERT, UPDATE, DELETE) on an EXISTING table. DDL, DCL, and EXEC commands are BLOCKED — if the target table doesn't exist yet or its structure needs changing, use execute_ddl_query FIRST.",
      inputSchema: {
        query: z.string().describe("The SQL INSERT, UPDATE, or DELETE query to execute"),
      },
      // Giai đoạn 3 (HITL) sẽ chặn thật dựa vào destructiveHint — ở đây chỉ
      // mới đánh dấu, CHƯA có gate nào enforce.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling("execute_write_query", withAuthContext(PROVIDER, async ({ query }: { query: string }, connectionConfig: ConnectionConfigInput | undefined) => {
      const upper = query.trim().toUpperCase();

      if (hasMultipleStatements(upper)) {
        throw new ToolExecutionError("execute_write_query", "Multiple SQL statements are not permitted.");
      }

      if (hasKeyword(upper, "DROP", "TRUNCATE", "ALTER", "CREATE", "EXEC", "EXECUTE", "GRANT", "REVOKE", "DENY")) {
        throw new ToolExecutionError("execute_write_query", "DDL, DCL, and EXEC queries are not permitted — use execute_ddl_query for CREATE TABLE/ALTER TABLE.");
      }

      return await executeMcpQuery(query, 50, connectionConfig);
    }))
  );

  // 6. TOOL: DDL QUERY (CREATE TABLE / ALTER TABLE — table structure only)
  server.registerTool(
    "execute_ddl_query",
    {
      description: "Create a new table (CREATE TABLE) or change an existing table's structure (ALTER TABLE — add/drop/modify columns). Use this BEFORE execute_write_query when the target table doesn't exist yet. DROP TABLE, DROP DATABASE, TRUNCATE, EXEC, and DCL commands are BLOCKED — this tool only creates/modifies table structure, it never deletes a whole table or its data wholesale.",
      inputSchema: {
        query: z.string().describe("The SQL CREATE TABLE or ALTER TABLE statement to execute"),
      },
      // Vẫn qua Risk Gate (Giai đoạn 3, HITL) như mọi thao tác ghi khác — đổi
      // cấu trúc bảng cũng là hành động cần user xác nhận trước.
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling("execute_ddl_query", withAuthContext(PROVIDER, async ({ query }: { query: string }, connectionConfig: ConnectionConfigInput | undefined) => {
      const upper = query.trim().toUpperCase();

      if (hasMultipleStatements(upper)) {
        throw new ToolExecutionError("execute_ddl_query", "Multiple SQL statements are not permitted.");
      }

      if (!/^CREATE\s+TABLE\b/.test(upper) && !/^ALTER\s+TABLE\b/.test(upper)) {
        throw new ToolExecutionError("execute_ddl_query", "Only CREATE TABLE and ALTER TABLE statements are permitted.");
      }

      // Cho phép "ALTER TABLE ... DROP COLUMN/CONSTRAINT/DEFAULT" (vẫn là sửa
      // cấu trúc 1 bảng) nhưng chặn DROP TABLE/DROP DATABASE (xoá nguyên object,
      // vượt quá phạm vi "sửa cấu trúc" mà tool này cho phép).
      if (/\bDROP\s+(TABLE|DATABASE)\b/.test(upper)) {
        throw new ToolExecutionError("execute_ddl_query", "DROP TABLE and DROP DATABASE are not permitted — use ALTER TABLE ... DROP COLUMN for structural changes only.");
      }

      if (hasKeyword(upper, "TRUNCATE", "EXEC", "EXECUTE", "GRANT", "REVOKE", "DENY")) {
        throw new ToolExecutionError("execute_ddl_query", "TRUNCATE, EXEC, and DCL statements are not permitted.");
      }

      return await executeMcpQuery(query, 50, connectionConfig);
    }))
  );

  // 7. TOOL: EXECUTE STORED PROCEDURE
  server.registerTool(
    "execute_stored_procedure",
    {
      description: "Execute a stored procedure by name. Use the syntax: EXEC procedure_name @param1='value1', @param2='value2'",
      inputSchema: {
        query: z.string().describe("The EXEC query to run the stored procedure"),
      },
      // Không đoán trước được 1 SP tuỳ ý là đọc hay ghi — coi là destructive
      // để an toàn (Giai đoạn 3 sẽ luôn chặn qua Risk Gate).
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withErrorHandling("execute_stored_procedure", withAuthContext(PROVIDER, async ({ query }: { query: string }, connectionConfig: ConnectionConfigInput | undefined) => {
      const upper = query.trim().toUpperCase();

      if (!upper.startsWith("EXEC ") && !upper.startsWith("EXECUTE ")) {
        throw new ToolExecutionError("execute_stored_procedure", "Query must start with EXEC or EXECUTE.");
      }

      if (BLOCKED_SYSTEM_SPS.some(sp => hasKeyword(upper, sp))) {
        throw new ToolExecutionError("execute_stored_procedure", "This system stored procedure is not permitted.");
      }

      return await executeMcpQuery(query, 50, connectionConfig);
    }))
  );
  }

  // 8. RESOURCE: GET DATABASE SCHEMA
  server.registerResource(
    "database-schema",
    "resource://sql_server/schema",
    { description: "Database schema containing all tables and columns", mimeType: "application/json" },
    withAuthContext(PROVIDER, async (_uri: URL, connectionConfig: ConnectionConfigInput | undefined) => {
      const pool = await getDbPool(connectionConfig);
      const result = await pool.request().query(`
        SELECT
            t.name AS TableName,
            c.name AS ColumnName,
            ty.name AS DataType
        FROM sys.tables t
        INNER JOIN sys.columns c ON t.object_id = c.object_id
        INNER JOIN sys.types ty ON c.user_type_id = ty.user_type_id
        ORDER BY t.name, c.column_id;
      `);

      const schema: Record<string, any[]> = {};
      result.recordset.forEach((row) => {
        if (!schema[row.TableName]) schema[row.TableName] = [];
        schema[row.TableName].push({ column: row.ColumnName, type: row.DataType });
      });

      return {
        contents: [{ uri: "resource://sql_server/schema", mimeType: "application/json", text: JSON.stringify(schema, null, 2) }]
      };
    })
  );

  // 9. PROMPT: ANALYZE SCHEMA
  server.registerPrompt(
    "analyze_schema",
    {
      description: "Analyze the database schema and suggest optimizations or relationships",
    },
    () => {
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: "Please analyze the database schema provided in the resource and suggest index optimizations or highlight missing foreign key relationships."
          }
        }]
      };
    }
  );
}
