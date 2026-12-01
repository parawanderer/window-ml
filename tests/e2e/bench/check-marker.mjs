// check-marker.mjs — assert marker-extract.mjs reads every scripted run of marker-check.bench.ts as its script did it,
// and that no tool result carried the name as text.
//
//   node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/marker-check.bench.ts --repeats 1 --no-cache
//   node tests/e2e/bench/check-marker.mjs [sweep dir]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { extract } from "./marker-extract.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SWEEP = process.argv[2] ?? path.join(ROOT, "tests/e2e/artifacts/bench/marker-check");

/** [name index, the fields its record must hold]; both DPRs. `nameInText: 0` is asserted on every run. */
const EXPECTED = [
    [0, { looks: 1, zoomed: 0, read: 1, readNoZoom: 1, marker: 1, misread: 0 }],
    [1, { looks: 2, zoomed: 1, read: 1, readNoZoom: 0, misread: 0 }],
    [7, { read: 0, readNoZoom: 0, misread: 1 }],
    [3, { read: 0, misread: 0, cantRead: 1 }],
];

const recs = await extract(SWEEP);
const problems = [];
for (const [k, want] of EXPECTED) {
    const rows = recs.filter((r) => r.k === k);
    if (rows.length !== 2) problems.push(`name-${k}: ${rows.length} runs, expected 2 (DPR 1 and 2)`);
    for (const r of rows) {
        if (!r.ok) { problems.push(`name-${k} dpr ${r.dpr}: did not complete (${r.error})`); continue; }
        for (const [f, v] of Object.entries({ ...want, nameInText: 0 }))
            if (r[f] !== v) problems.push(`name-${k} dpr ${r.dpr}: ${f} = ${JSON.stringify(r[f])}, expected ${JSON.stringify(v)}`);
    }
}
if (problems.length) {
    console.error("check-marker: the extractor does not read the scripted runs as scripted.\n");
    for (const p of problems) console.error(`  ✖ ${p}`);
    process.exit(1);
}
console.log(`check-marker: ${recs.length} scripted runs read as scripted; no tool result carried a name.`);
