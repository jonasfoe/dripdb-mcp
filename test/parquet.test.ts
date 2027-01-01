import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { applyBooleanColumnOverrides } from "../src/server/db/adapter";
import { mapMysqlFieldToExportColumn } from "../src/server/db/mysqlAdapter";
import { createRowExporter } from "../src/server/exporters";
import {
  parseDateToDays,
  parseDecimalToInt128Words,
  parseTimestampToMicros,
} from "../src/server/exporters/decimal";
import { StagedFileSink } from "../src/server/exporters/stagedFileSink";
import { WorkerParquetExporter } from "../src/server/exporters/workerParquetExporter";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const { readParquetFile } = require(
  path.join(rootDir, "dist", "parquet-exporter.cjs")
);

function decodeInt128WordsToString(words, scale) {
  let value = 0n;
  for (let i = 3; i >= 0; i--) {
    value = (value << 32n) | BigInt(words[i] >>> 0);
  }
  const signBit = 1n << 127n;
  if ((value & signBit) !== 0n) {
    value -= 1n << 128n;
  }
  const neg = value < 0n;
  const absStr = (neg ? -value : value).toString().padStart(scale + 1, "0");
  if (scale === 0) return `${neg ? "-" : ""}${absStr}`;
  const intPart = absStr.slice(0, absStr.length - scale);
  const fracPart = absStr.slice(absStr.length - scale);
  return `${neg ? "-" : ""}${intPart}.${fracPart}`;
}

test("decimal, date, and timestamp parsers handle negative numbers, padding, and precision", () => {
  const posWords = parseDecimalToInt128Words("1234.56", 2);
  assert.equal(decodeInt128WordsToString(posWords, 2), "1234.56");

  const negWords = parseDecimalToInt128Words("-9876543210.99", 2);
  assert.equal(decodeInt128WordsToString(negWords, 2), "-9876543210.99");

  const zeroWords = parseDecimalToInt128Words("0", 4);
  assert.equal(decodeInt128WordsToString(zeroWords, 4), "0.0000");

  const sciWords = parseDecimalToInt128Words("-1.5e2", 2);
  assert.equal(decodeInt128WordsToString(sciWords, 2), "-150.00");

  assert.equal(parseDecimalToInt128Words(null, 2), null);

  assert.equal(parseDateToDays("1970-01-01"), 0);
  assert.equal(parseDateToDays("2026-12-03"), 20790);
  assert.equal(parseDateToDays(null), null);

  assert.equal(
    parseTimestampToMicros("2026-12-03 14:15:16.123456"),
    BigInt(Date.UTC(2026, 11, 3, 14, 15, 16)) * 1000n + 123456n
  );
  assert.equal(parseTimestampToMicros(null), null);
});

test("ParquetExporter streams multi-batch typed rows to disk and round-trips cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-pq-"));
  const outPath = path.join(tmpDir, "multi-batch.parquet");

  const columns = [
    { name: "flag", sourceType: "BOOL", logicalType: "bool" },
    { name: "i32", sourceType: "INT4", logicalType: "int32" },
    { name: "i64", sourceType: "INT8", logicalType: "int64" },
    { name: "u64", sourceType: "BIGINT UNSIGNED", logicalType: "uint64" },
    { name: "f64", sourceType: "DOUBLE", logicalType: "float64" },
    {
      name: "amount",
      sourceType: "DECIMAL",
      logicalType: "decimal",
      precision: 18,
      scale: 2,
    },
    { name: "dt", sourceType: "DATE", logicalType: "date" },
    { name: "ts", sourceType: "TIMESTAMP", logicalType: "timestamp" },
    { name: "blob", sourceType: "BYTEA", logicalType: "binary" },
    { name: "code", sourceType: "VARCHAR", logicalType: "utf8" },
  ];

  const rows = [
    [
      true,
      42,
      "9007199254740993",
      "18446744073709551610",
      3.5,
      "1234.56",
      "2026-12-03",
      "2026-12-03 10:20:30.123456",
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      "00123",
    ],
    [
      false,
      -7,
      "-9007199254740993",
      "0",
      -0.25,
      "-9876543210.99",
      "1970-01-01",
      "1970-01-01 00:00:00.000001",
      Buffer.from("hi"),
      "line1\nline2,quoted",
    ],
    [null, null, null, null, null, null, null, null, null, null],
    [
      true,
      0,
      "1",
      "99",
      0,
      "0.00",
      "2025-01-15",
      "2025-01-15 23:59:59",
      Buffer.from([0x00, 0x01]),
      "0000",
    ],
    [
      false,
      100,
      "-1",
      "42",
      12.75,
      "-0.05",
      "2024-02-29",
      "2024-02-29 12:00:00",
      Buffer.from([0xff]),
      "final",
    ],
  ];

  const exporter = createRowExporter("parquet", outPath, columns, { batchSize: 2 });
  for (const r of rows) {
    await exporter.writeRow(r);
  }
  await exporter.finish();

  const table = readParquetFile(outPath);
  assert.equal(table.numRows, 5);
  assert.equal(table.schema.fields.length, columns.length);

  const flagCol = table.getChild("flag");
  const i32Col = table.getChild("i32");
  const i64Col = table.getChild("i64");
  const u64Col = table.getChild("u64");
  const f64Col = table.getChild("f64");
  const amountCol = table.getChild("amount");
  const dtCol = table.getChild("dt");
  const blobCol = table.getChild("blob");
  const codeCol = table.getChild("code");

  assert.equal(flagCol.get(0), true);
  assert.equal(flagCol.get(1), false);
  assert.equal(flagCol.get(2), null);

  assert.equal(i32Col.get(0), 42);
  assert.equal(i32Col.get(1), -7);

  assert.equal(i64Col.get(0), 9007199254740993n);
  assert.equal(i64Col.get(1), -9007199254740993n);
  assert.equal(u64Col.get(0), 18446744073709551610n);

  assert.equal(f64Col.get(0), 3.5);
  assert.equal(f64Col.get(1), -0.25);

  assert.equal(decodeInt128WordsToString(amountCol.get(0), 2), "1234.56");
  assert.equal(decodeInt128WordsToString(amountCol.get(1), 2), "-9876543210.99");
  assert.equal(amountCol.get(2), null);
  assert.equal(decodeInt128WordsToString(amountCol.get(4), 2), "-0.05");

  assert.equal(dtCol.get(0), Date.UTC(2026, 11, 3));
  assert.equal(dtCol.get(1) instanceof Date ? dtCol.get(1).getTime() : dtCol.get(1), 0);

  const tsCol = table.getChild("ts");
  assert.equal(
    tsCol.get(0),
    Date.UTC(2026, 11, 3, 10, 20, 30) + 123.456
  );
  assert.equal(tsCol.get(2), null);

  assert.deepEqual(Array.from(blobCol.get(0)), [0xde, 0xad, 0xbe, 0xef]);

  // Leading-zero string & embedded newline/comma are preserved identically
  assert.equal(codeCol.get(0), "00123");
  assert.equal(codeCol.get(1), "line1\nline2,quoted");
  assert.equal(codeCol.get(3), "0000");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ParquetExporter writes valid empty Parquet file preserving schema for 0-row queries", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-pq0-"));
  const outPath = path.join(tmpDir, "empty.parquet");

  const exporter = createRowExporter("parquet", outPath, [
    { name: "id", sourceType: "INT", logicalType: "int32" },
    { name: "label", sourceType: "VARCHAR", logicalType: "utf8" },
  ]);
  await exporter.finish();

  const table = readParquetFile(outPath);
  assert.equal(table.numRows, 0);
  assert.deepEqual(
    table.schema.fields.map((f) => f.name),
    ["id", "label"]
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("WorkerParquetExporter abort terminates cleanly and removes partial output", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-pq-abort-"));
  const outPath = path.join(tmpDir, "aborted.parquet");

  const exporter = createRowExporter(
    "parquet",
    outPath,
    [{ name: "id", sourceType: "INT", logicalType: "int32" }],
    { batchSize: 100 }
  );
  await exporter.writeRow([1]);
  await exporter.abort();

  assert.equal(fs.existsSync(outPath), false);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("WorkerParquetExporter staged mode stages until commit and removes staging artifacts on abort", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-pq-staged-"));
  const approvedPath = path.join(tmpDir, "approved.parquet");
  const declinedPath = path.join(tmpDir, "declined.parquet");

  const stagedApproved = createRowExporter(
    "parquet",
    approvedPath,
    [
      { name: "id", sourceType: "INT", logicalType: "int32" },
      { name: "code", sourceType: "VARCHAR", logicalType: "utf8" },
    ],
    { staged: true, overwrite: false }
  );
  await stagedApproved.writeRow([1, "007"]);
  await stagedApproved.writeRow([2, "008"]);
  await stagedApproved.finish();

  assert.equal(fs.existsSync(approvedPath), false);
  assert.equal(stagedApproved.getFileSizeBytes() > 0, true);

  await stagedApproved.commit();
  assert.equal(fs.existsSync(approvedPath), true);
  const table = readParquetFile(approvedPath);
  assert.equal(table.numRows, 2);
  assert.equal(table.getChild("code").get(1), "008");

  const stagedDeclined = createRowExporter(
    "parquet",
    declinedPath,
    [{ name: "id", sourceType: "INT", logicalType: "int32" }],
    { staged: true, overwrite: false }
  );
  await stagedDeclined.writeRow([42]);
  await stagedDeclined.finish();
  assert.equal(fs.existsSync(declinedPath), false);
  await stagedDeclined.abort();

  assert.equal(fs.existsSync(declinedPath), false);
  const leftovers = fs.readdirSync(tmpDir).filter((f) => f.includes(".enc"));
  assert.deepEqual(leftovers, []);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("mapMysqlFieldToExportColumn maps BIT(1) to bool, BIT(n>1) to binary, keeps TINYINT(1) int32, and checks characterSet", () => {
  const bit1 = mapMysqlFieldToExportColumn({
    name: "is_enabled",
    columnType: 16,
    columnLength: 1,
    characterSet: 63,
    flags: 0x01,
    decimals: 0,
  });
  assert.equal(bit1.logicalType, "bool");
  assert.equal(bit1.nullable, false);

  const bit8 = mapMysqlFieldToExportColumn({
    name: "mask",
    columnType: 16,
    columnLength: 8,
    characterSet: 63,
    flags: 0,
    decimals: 0,
  });
  assert.equal(bit8.logicalType, "binary");
  assert.equal(bit8.nullable, true);

  const tiny1 = mapMysqlFieldToExportColumn({
    name: "status_flag",
    columnType: 1,
    columnLength: 1,
    characterSet: 63,
    flags: 0,
    decimals: 0,
  });
  assert.equal(tiny1.logicalType, "int32");

  const varbinary = mapMysqlFieldToExportColumn({
    name: "payload",
    columnType: 253,
    characterSet: 63,
    flags: 0,
    decimals: 0,
  });
  assert.equal(varbinary.logicalType, "binary");

  const blob = mapMysqlFieldToExportColumn({
    name: "raw_blob",
    columnType: 252,
    characterSet: 63,
    flags: 0,
    decimals: 0,
  });
  assert.equal(blob.logicalType, "binary");

  const varchar = mapMysqlFieldToExportColumn({
    name: "label",
    columnType: 253,
    characterSet: 45,
    flags: 0,
    decimals: 0,
  });
  assert.equal(varchar.logicalType, "utf8");
});

test("applyBooleanColumnOverrides overrides matching columns, deduplicates names, and rejects unknown columns", () => {
  const cols = [
    { name: "id", sourceType: "INT", logicalType: "int32" },
    {
      name: "flag",
      sourceType: "DECIMAL",
      logicalType: "decimal",
      precision: 10,
      scale: 0,
    },
    { name: "is_high", sourceType: "BIGINT", logicalType: "int64" },
  ];

  const overridden = applyBooleanColumnOverrides(cols, [
    " flag ",
    "is_high",
    "flag",
    "",
  ]);
  assert.equal(overridden[0].logicalType, "int32");
  assert.equal(overridden[1].logicalType, "bool");
  assert.equal(overridden[1].precision, undefined);
  assert.equal(overridden[1].scale, undefined);
  assert.equal(overridden[2].logicalType, "bool");

  assert.throws(
    () => applyBooleanColumnOverrides(cols, ["flag", "missing_col"]),
    /missing_col.*Available columns: id, flag, is_high/
  );
});

test("ParquetExporter round-trips BIT(1) buffers and strictly validates boolean values", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-pq-bool-"));
  const validPath = path.join(tmpDir, "valid-bools.parquet");

  const exporter = createRowExporter(
    "parquet",
    validPath,
    [{ name: "b", sourceType: "BIT", logicalType: "bool" }],
    { batchSize: 10 }
  );
  const validInputs = [
    true,
    false,
    1,
    0,
    1n,
    0n,
    "1",
    "0",
    "true",
    "false",
    "t",
    "f",
    Buffer.from([1]),
    Buffer.from([0]),
    new Uint8Array([1]),
    new Uint8Array([0]),
    null,
  ];
  for (const v of validInputs) {
    await exporter.writeRow([v]);
  }
  await exporter.finish();

  const table = readParquetFile(validPath);
  assert.equal(table.numRows, validInputs.length);
  const col = table.getChild("b");
  assert.deepEqual(
    Array.from({ length: validInputs.length }, (_, i) => col.get(i)),
    [
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      null,
    ]
  );

  for (const [idx, badValue] of [
    2,
    -1,
    2n,
    "yes",
    Buffer.from([2]),
    Buffer.from([0, 1]),
  ].entries()) {
    const badPath = path.join(tmpDir, `bad-${idx}.parquet`);
    const badExporter = createRowExporter(
      "parquet",
      badPath,
      [{ name: "flag", sourceType: "TINYINT", logicalType: "bool" }],
      { batchSize: 10 }
    );
    await badExporter.writeRow([badValue]);
    await assert.rejects(() => badExporter.finish(), /cannot be exported as boolean/i);
    await badExporter.abort();
    assert.equal(fs.existsSync(badPath), false);
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("parseTimestampToMicros handles short/second TZ offsets and StagedFileSink never clobbers when overwrite=false", async () => {
  // DATE strings preserved without UTC+ shift
  assert.equal(parseDateToDays("2026-01-15"), Date.UTC(2026, 0, 15) / 86_400_000);

  // ±HH, ±HH:MM, ±HH:MM:SS timezone offsets
  const baseUtc = BigInt(Date.UTC(2026, 0, 15, 12, 0, 0)) * 1000n + 123456n;
  assert.equal(parseTimestampToMicros("2026-01-15 12:00:00.123456+00"), baseUtc);
  assert.equal(parseTimestampToMicros("2026-01-15 07:00:00.123456-05"), baseUtc);
  assert.equal(parseTimestampToMicros("2026-01-15 17:30:00.123456+05:30"), baseUtc);
  assert.equal(parseTimestampToMicros("2026-01-15 14:30:15.123456+02:30:15"), baseUtc - 0n);

  // Disk-spilled StagedFileSink with overwrite=false must refuse to clobber existing target
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-stage-noclobber-"));
  try {
    const targetPath = path.join(tmpDir, "existing.bin");
    fs.writeFileSync(targetPath, "KEEP_ORIGINAL");

    const sink = new StagedFileSink(targetPath, {
      overwrite: false,
      ramThresholdBytes: 4,
      chunkBytes: 1024,
    });
    await new Promise((resolve, reject) => {
      sink.writable.once("error", reject);
      sink.writable.end(Buffer.from("NEW_PAYLOAD_DATA"), resolve);
    });
    await sink.finishStaging();
    assert.equal(sink.isSpilledToDisk, true);
    assert.equal(fs.existsSync(sink.stageFilePath), true);

    await assert.rejects(() => sink.commit(), /already exists/i);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "KEEP_ORIGINAL");
    assert.equal(fs.existsSync(sink.stageFilePath), false);

    // WorkerParquetExporter staged abort cleans up its .enc file from main thread
    const workerOut = path.join(tmpDir, "aborted.parquet");
    const exporter = new WorkerParquetExporter(
      workerOut,
      [{ name: "id", sourceType: "INT4", logicalType: "int32" }],
      { staged: true, ramThresholdBytes: 1, chunkBytes: 1024, batchSize: 1 }
    );
    await exporter.writeRow([1]);
    await exporter.finish();
    const encBefore = fs
      .readdirSync(tmpDir)
      .filter((f) => f.startsWith(".dripdb-stage-") && f.endsWith(".enc"));
    assert.equal(encBefore.length, 1);

    await exporter.abort();
    const encAfter = fs
      .readdirSync(tmpDir)
      .filter((f) => f.startsWith(".dripdb-stage-") && f.endsWith(".enc"));
    assert.equal(encAfter.length, 0);
    assert.equal(fs.existsSync(workerOut), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ParquetExporter deduplicates duplicate SQL column names cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-dup-cols-"));
  try {
    const outPath = path.join(tmpDir, "dups.parquet");
    const exporter = createRowExporter(
      "parquet",
      outPath,
      [
        { name: "id", sourceType: "INT4", logicalType: "int32" },
        { name: "id", sourceType: "INT4", logicalType: "int32" },
        { name: "id_2", sourceType: "TEXT", logicalType: "utf8" },
      ],
      { batchSize: 10 }
    );
    await exporter.writeRow([1, 2, "x"]);
    await exporter.finish();

    const table = readParquetFile(outPath);
    assert.deepEqual(
      table.schema.fields.map((f) => f.name),
      ["id", "id_3", "id_2"]
    );
    assert.equal(table.getChildAt(0).get(0), 1);
    assert.equal(table.getChildAt(1).get(0), 2);
    assert.equal(table.getChildAt(2).get(0), "x");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ParquetExporter streaming 20k rows cleans up staging files and bounds heap growth", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-stream-20k-"));
  try {
    const outPath = path.join(tmpDir, "large_20k.parquet");
    const columns = [
      { name: "id", sourceType: "INT4", logicalType: "int32" },
      { name: "grp", sourceType: "TEXT", logicalType: "utf8" },
      { name: "payload", sourceType: "TEXT", logicalType: "utf8" },
    ];
    const exporter = createRowExporter("parquet", outPath, columns, {
      batchSize: 500,
      staged: true,
      overwrite: false,
    });

    if (typeof global.gc === "function") global.gc();
    const heapBefore = process.memoryUsage().heapUsed;
    const totalRows = 20_000;
    for (let i = 0; i < totalRows; i++) {
      await exporter.writeRow([i, `g_${i % 16}`, `row_payload_${i}_abcdefghijkl`]);
    }
    await exporter.finish();
    assert.equal(fs.existsSync(outPath), false, "output must stay staged before commit");
    await exporter.commit();
    const heapAfter = process.memoryUsage().heapUsed;

    assert.equal(fs.existsSync(outPath), true, "committed parquet output must exist");
    const leftovers = fs
      .readdirSync(tmpDir)
      .filter((f) => f.endsWith(".enc") || f.endsWith(".tmp") || f.includes(".stage"));
    assert.deepEqual(leftovers, [], `expected no leftover staging files, found: ${leftovers.join(", ")}`);

    // Keep bound generous (128 MiB) so GC timing never causes flakes while catching true blowups.
    const deltaMiB = (heapAfter - heapBefore) / (1024 * 1024);
    assert.ok(deltaMiB < 128, `unexpected heap growth: ${deltaMiB.toFixed(1)} MiB`);

    const table = readParquetFile(outPath);
    assert.equal(table.numRows, totalRows);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
