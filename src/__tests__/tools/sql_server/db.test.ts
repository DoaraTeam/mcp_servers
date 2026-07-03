import { describe, it, expect, vi, beforeEach } from "vitest";

const mockConnect = vi.hoisted(() => vi.fn());

vi.mock("mssql", () => ({
  default: { connect: mockConnect },
}));

import { getDbPool, executeMcpQuery } from "../../../tools/sql_server/utils/db.js";

function fakePool(queryResult: unknown) {
  return { request: () => ({ query: vi.fn().mockResolvedValue(queryResult) }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockConnect.mockResolvedValue(fakePool({ recordset: [] }));
});

describe("getDbPool", () => {
  it("connects using override values, falling back to env defaults for anything not overridden", async () => {
    process.env.DB_PORT = "1433";
    await getDbPool({ host: "db.internal", user: "app", password: "secret", database: "prod" });

    expect(mockConnect).toHaveBeenCalledWith(
      expect.objectContaining({ server: "db.internal", user: "app", password: "secret", database: "prod" }),
    );
  });

  it("coerces a string port (as submitted via form credentials) into a number", async () => {
    await getDbPool({ host: "db-port-test", port: "1434" as unknown as number });

    expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ port: 1434 }));
    expect(typeof mockConnect.mock.calls[0][0].port).toBe("number");
  });

  it("caches the pool for an identical config — a second call does not reconnect", async () => {
    const config = { host: "db-cache-test", user: "a", password: "b", database: "c" };
    await getDbPool(config);
    await getDbPool({ ...config });

    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it("uses a different pool for a different config", async () => {
    await getDbPool({ host: "db-a" });
    await getDbPool({ host: "db-b" });

    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it("evicts a failed connection from the cache so the next call retries instead of replaying the same rejection forever", async () => {
    const config = { host: "db-retry-test" };
    mockConnect.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    await expect(getDbPool(config)).rejects.toThrow("ECONNREFUSED");

    mockConnect.mockResolvedValueOnce(fakePool({ recordset: [] }));
    await expect(getDbPool(config)).resolves.toBeDefined();

    expect(mockConnect).toHaveBeenCalledTimes(2);
  });
});

describe("executeMcpQuery", () => {
  it("returns rows as JSON, truncated to maxRows with a note when the result is larger", async () => {
    mockConnect.mockResolvedValue(fakePool({ recordset: [{ id: 1 }, { id: 2 }, { id: 3 }] }));

    const result = await executeMcpQuery("SELECT * FROM Orders", 2, { host: "db-truncate-test" });

    const text = result.content[0].text;
    expect(JSON.parse(text.split("\n(Note:")[0])).toEqual([{ id: 1 }, { id: 2 }]);
    expect(text).toContain("only first 2 are shown");
  });

  it("does not append a truncation note when the result fits within maxRows", async () => {
    mockConnect.mockResolvedValue(fakePool({ recordset: [{ id: 1 }] }));

    const result = await executeMcpQuery("SELECT * FROM Orders", 50, { host: "db-notruncate-test" });

    expect(result.content[0].text).not.toContain("Note:");
  });

  it("reports rows affected instead of JSON when the query has no recordset (DML)", async () => {
    mockConnect.mockResolvedValue(fakePool({ recordset: undefined, rowsAffected: [3] }));

    const result = await executeMcpQuery("UPDATE Orders SET Status='shipped'", 50, { host: "db-dml-test" });

    expect(result.content[0].text).toBe("Query executed successfully. Rows affected: 3");
  });
});
