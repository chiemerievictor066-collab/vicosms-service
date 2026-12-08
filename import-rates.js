// Usage: node import-rates.js infobip-prices.csv [--multiplier 1.08]
// CSV needs a header row with columns for: country code (iso/code), country name (name/country), price (price/rate).
// --multiplier converts the CSV currency to USD (e.g. EUR->USD). Existing rates.json entries are kept/updated.
const fs = require("fs");
const file = process.argv[2];
if (!file) { console.log("Usage: node import-rates.js prices.csv [--multiplier 1.08]"); process.exit(1); }
const mi = process.argv.indexOf("--multiplier");
const mult = mi > -1 ? Number(process.argv[mi + 1]) : 1;
const split = l => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map(c => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"').trim());
const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
const head = split(lines[0]).map(h => h.toLowerCase());
const col = names => head.findIndex(h => names.some(n => h.includes(n)));
const iIso = col(["iso", "code"]), iName = col(["name", "country"]), iPrice = col(["price", "rate"]);
if (iIso < 0 || iPrice < 0) { console.log("Could not find ISO code and price columns in the header:", head.join(" | ")); process.exit(1); }
const out = JSON.parse(fs.readFileSync("rates.json", "utf8"));
let n = 0;
for (const line of lines.slice(1)) {
  const c = split(line), iso = (c[iIso] || "").toUpperCase(), price = Number(c[iPrice]) * mult;
  if (!/^[A-Z]{2}$/.test(iso) || !Number.isFinite(price) || price <= 0) continue;
  out.countries[iso] = { ...(out.countries[iso] || {}), name: (iName > -1 && c[iName]) || (out.countries[iso] || {}).name || iso, infobipUsd: Number(price.toFixed(6)) };
  n++;
}
fs.writeFileSync("rates.json", JSON.stringify(out, null, 2));
console.log("Imported " + n + " countries into rates.json");
