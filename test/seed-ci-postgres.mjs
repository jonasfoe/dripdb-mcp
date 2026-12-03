import pg from "pg";

const host = process.env.DRIPDB_MCP_TEST_PG_HOST || "127.0.0.1";
const port = Number(process.env.DRIPDB_MCP_TEST_PG_PORT || "5432");
const database = process.env.DRIPDB_MCP_TEST_PG_DB || "chinook";
const user = process.env.DRIPDB_MCP_TEST_PG_USER || "test";
const password = process.env.DRIPDB_MCP_TEST_PG_PASSWORD || "test";

async function connectWithRetry(retries = 20, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const client = new pg.Client({ host, port, user, password, database });
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastErr = err;
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

const client = await connectWithRetry();
try {
  await client.query("DROP TABLE IF EXISTS typed_events");
  await client.query(`
    CREATE TABLE typed_events (
      id INT NOT NULL PRIMARY KEY,
      big_id BIGINT NOT NULL,
      amount NUMERIC(12, 2) NOT NULL,
      code VARCHAR(16) NOT NULL,
      event_date DATE NOT NULL,
      created_at TIMESTAMP NOT NULL,
      payload BYTEA,
      note TEXT
    )
  `);

  await client.query(
    `INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, note)
     VALUES
       (1, 9007199254740993, 1234.56, '00123', '2026-12-03', '2026-12-03 14:15:16', E'\\\\xdeadbeef', 'first row'),
       (2, -9007199254740993, -9876543210.99, '0000', '2025-01-15', '2025-01-15 08:30:00', NULL, NULL)`
  );
  console.log(`Seeded PostgreSQL typed_events in ${database}@${host}:${port}`);
} finally {
  await client.end();
}
