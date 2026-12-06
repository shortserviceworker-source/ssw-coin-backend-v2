// S.S.W COIN — DEMO ONLY report export
// Uses mock rows only. No database/network access and no real user data.
const demoRows = [
  { date: "2026-12-01", metric: "demo_visits", count: 12 },
  { date: "2026-12-02", metric: "demo_visits", count: 18 },
  { date: "2026-12-03", metric: "demo_visits", count: 9 }
];

function toCsv(rows) {
  const columns = ["date", "metric", "count"];
  const quote = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
  return [
    columns.join(","),
    ...rows.map(row => columns.map(key => quote(row[key])).join(","))
  ].join("\n") + "\n";
}

if (require.main === module) {
  const fs = require("node:fs");
  const output = "ssw-demo-report.csv";
  fs.writeFileSync(output, toCsv(demoRows), "utf8");
  console.log(`DEMO ONLY: wrote ${output} using ${demoRows.length} mock rows.`);
  console.log("No database was accessed.");
}

module.exports = { toCsv };
