import { z } from "zod";
import fs from "fs";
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
  // 1. TOOL: GET TABLES (Danh sách bảng)
  server.registerTool(
    "get_tables",
    {
      description: "Lists all tables in the database. Use this FIRST to see what tables exist, then use get_table_schema to see the columns of a specific table.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("get_tables", withAuthContext(PROVIDER, async (_args: unknown, connectionConfig: ConnectionConfigInput | undefined) => {
      const pool = await getDbPool(connectionConfig);
      const result = await pool.request().query(`
        SELECT name AS TableName 
        FROM sys.tables 
        ORDER BY name;
      `);

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result.recordset.map(r => r.TableName), null, 2) }],
      };
    }))
  );

  // 1.1. TOOL: GET TABLE SCHEMA (Cột của 1 bảng)
  server.registerTool(
    "get_table_schema",
    {
      description: "Gets the columns and data types for a specific table. Use this AFTER finding the table name using get_tables or the data dictionary.",
      inputSchema: {
        tableName: z.string().describe("The exact name of the table"),
      },
      annotations: { readOnlyHint: true },
    },
    withErrorHandling("get_table_schema", withAuthContext(PROVIDER, async ({ tableName }: { tableName: string }, connectionConfig: ConnectionConfigInput | undefined) => {
      const pool = await getDbPool(connectionConfig);
      const request = pool.request();
      request.input("tableName", tableName);

      const result = await request.query(`
        SELECT
            c.name AS ColumnName,
            ty.name AS DataType
        FROM sys.tables t
        INNER JOIN sys.columns c ON t.object_id = c.object_id
        INNER JOIN sys.types ty ON c.user_type_id = ty.user_type_id
        WHERE t.name = @tableName
        ORDER BY c.column_id;
      `);

      if (result.recordset.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Table '${tableName}' not found or has no columns.` }],
        };
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result.recordset, null, 2) }],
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
      description: "Execute a READ-ONLY SQL query (SELECT) to fetch data. IMPORTANT: This database is Microsoft SQL Server — use T-SQL syntax. Use TOP N (not LIMIT), GETDATE() (not NOW()), square brackets for reserved words, and ISNULL() (not IFNULL/COALESCE). Always call get_database_schema FIRST to get the real table and column names — do NOT guess.",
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
        description: "Execute a WRITE SQL query (INSERT, UPDATE, DELETE) on an EXISTING table. For INSERT requests of up to 20 rows, MUST send exactly ONE tool call containing one multi-row statement: INSERT ... VALUES (...), (...). Never send one tool call per row. DDL, DCL, and EXEC commands are BLOCKED — if the target table doesn't exist yet or its structure needs changing, use execute_ddl_query FIRST.",
        inputSchema: {
          query: z.string().describe("One SQL INSERT, UPDATE, or DELETE statement. For up to 20 inserted rows, combine every row into this single query using INSERT ... VALUES (...), (...)."),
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

  // 10. RESOURCE: DATA DICTIONARY
  server.registerResource(
    "data-dictionary",
    "resource://sql_server/data-dictionary",
    { description: "Data dictionary mapping business concepts to cryptic database table names (ERP dictionary)", mimeType: "text/markdown" },
    withAuthContext(PROVIDER, async (_uri: URL, _connectionConfig: ConnectionConfigInput | undefined) => {
      const dictionaryPath = process.env.DATA_DICTIONARY_PATH;
      if (!dictionaryPath) {
        return {
          contents: [{
            uri: _uri.href,
            text: "No data dictionary configured. (Set DATA_DICTIONARY_PATH environment variable to a markdown file to enable this)",
            mimeType: "text/markdown",
          }]
        };
      }

      try {
        const content = fs.readFileSync(dictionaryPath, "utf-8");
        return {
          contents: [{
            uri: _uri.href,
            text: content,
            mimeType: "text/markdown",
          }]
        };
      } catch (err: any) {
        return {
          contents: [{
            uri: _uri.href,
            text: `Failed to load data dictionary from ${dictionaryPath}: ${err.message}`,
            mimeType: "text/markdown",
          }]
        };
      }
    })
  );

  // 11. PROMPT: ANALYZE SCHEMA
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
