// Env stub cho unit test — giá trị thật set qua .env lúc chạy production.
process.env.MCP_AUTH_BASE_URL = "http://mcp-auth.test";
process.env.MCP_AUTH_CLIENT_ID = "test-client-id";
process.env.MCP_AUTH_CLIENT_SECRET = "test-client-secret";
process.env.MCP_SERVER_INTERNAL_API_KEY = "test-internal-api-key";
process.env.NODE_ENV = "test";
