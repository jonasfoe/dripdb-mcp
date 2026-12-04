import mysql from "mysql2/promise";

const host = process.env.DRIPDB_MCP_TEST_MYSQL_HOST || "127.0.0.1";
const port = Number(process.env.DRIPDB_MCP_TEST_MYSQL_PORT || "3306");
const database = process.env.DRIPDB_MCP_TEST_MYSQL_DB || "chinook";
const user = process.env.DRIPDB_MCP_TEST_MYSQL_USER || "test";
const password = process.env.DRIPDB_MCP_TEST_MYSQL_PASSWORD || "test";

async function connectWithRetry(retries = 20, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await mysql.createConnection({
        host,
        port,
        user,
        password,
        database,
        allowPublicKeyRetrieval: true,
      });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

const conn = await connectWithRetry();
try {
  await conn.query("DROP TABLE IF EXISTS typed_events");
  await conn.query(`
    CREATE TABLE typed_events (
      id INT NOT NULL PRIMARY KEY,
      big_id BIGINT NOT NULL,
      amount DECIMAL(12, 2) NOT NULL,
      code VARCHAR(16) NOT NULL,
      event_date DATE NOT NULL,
      created_at DATETIME NOT NULL,
      payload VARBINARY(16),
      note VARCHAR(120)
    )
  `);

  await conn.query(
    `INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, note)
     VALUES
       (1, 9007199254740993, 1234.56, '00123', '2026-12-03', '2026-12-03 14:15:16', X'DEADBEEF', 'first row'),
       (2, -9007199254740993, -9876543210.99, '0000', '2025-01-15', '2025-01-15 08:30:00', NULL, NULL)`
  );
  console.log(`Seeded typed_events in ${database}@${host}:${port}`);
} finally {
  await conn.end();
}
