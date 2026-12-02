// pilot-energy.mjs — each run's duration and electricity in a bench sweep, for secrets-section.ipynb's cost estimate:
// the duration from the cell's record (measurement.runMs), the electricity from the box log by the bench's own
// attribution (electricity.mjs runEnergy), so the notebook never re-implements either.
//
//     npx tsx notebooks/bench/pilot-energy.mjs <sweep dir> <box.sqlite> <out.json>
//
// <out.json> gets one row per run: { task, model, repeat, runMs, Wh, aboveWh }. No answer text, no backend address.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openBoxLog } from "../../tests/e2e/bench/box-stream.mjs";
import { runEnergy } from "../../tests/e2e/bench/electricity.mjs";

const [sweepDir, boxDb, outPath] = process.argv.slice(2);
const cells = [];
for (const task of readdirSync(sweepDir)) {
    const td = path.join(sweepDir, task);
    if (!statSync(td).isDirectory()) continue;
    for (const m of readdirSync(td).filter((d) => d.startsWith("model-"))) {
        for (const rep of readdirSync(path.join(td, m))) {
            const file = path.join(td, m, rep, "cell.json");
            if (!existsSync(file)) continue;
            const c = JSON.parse(readFileSync(file, "utf8"));
            cells.push({ task, model: m.slice("model-".length), repeat: rep, run: c.hash, runMs: c.measurement?.runMs ?? null });
        }
    }
}
const energy = runEnergy(await openBoxLog(boxDb), cells.map((c) => ({ run: c.run, price: null })));
writeFileSync(outPath, JSON.stringify(cells.map(({ run, ...c }) => ({ ...c, Wh: energy.get(run)?.Wh ?? null, aboveWh: energy.get(run)?.aboveWh ?? null }))));
