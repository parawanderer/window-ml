// gen-walk-pages.mjs — the synthetic pages (table, shadow, code, iframe, longdoc) that measure-walk.mjs and measure-walk-ext.mjs load beside the two downloaded real ones.
//
//     node notebooks/secrets/gen-walk-pages.mjs tmp/walk-pages     (writes the five .html files into that directory; create it first)
//
// Seeded, so a rerun writes the same pages.

import fs from "node:fs";
const out = process.argv[2];
const words = "the quick brown fox jumps over a lazy dog while secret values stay hidden from screenshots and logs".split(" ");
let seed = 1; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const sent = (n) => Array.from({ length: n }, () => words[(rnd() * words.length) | 0]).join(" ");
// big table
let t = "<!doctype html><meta charset=utf-8><title>table</title><table><tbody>";
for (let r = 0; r < 20000; r++) { t += "<tr>"; for (let c = 0; c < 10; c++) t += `<td>r${r}c${c} ${sent(2)}</td>`; t += "</tr>"; }
fs.writeFileSync(out + "/table.html", t + "</tbody></table>");
// shadow
let s = `<!doctype html><meta charset=utf-8><title>shadow</title><body><h1>2000 shadow hosts</h1><div id=r></div><script>
for(let i=0;i<2000;i++){const h=document.createElement('x-card');document.getElementById('r').appendChild(h);const sr=h.attachShadow({mode:'open'});
sr.innerHTML='<div class=c><h3>Card '+i+'</h3><p>'+${JSON.stringify(sent(25))}+' <b>item '+i+'</b> '+${JSON.stringify(sent(10))}+'</p><span>tail '+i+'</span></div>';}
</script>`;
fs.writeFileSync(out + "/shadow.html", s);
// code view (GitHub-like: table, line number cell, token spans)
let c = `<!doctype html><meta charset=utf-8><title>code</title><body style="font-family:monospace"><table><tbody>`;
for (let i = 1; i <= 6000; i++) {
  c += `<tr><td id=L${i}>${i}</td><td><span class=pl-k>const</span> <span class=pl-c1>x${i}</span> <span class=pl-k>=</span> <span class=pl-en>call</span>(<span class=pl-s>"${sent(3)}"</span>, <span class=pl-c1>${i}</span>); <span class=pl-c>// ${sent(6)}</span></td></tr>`;
}
fs.writeFileSync(out + "/code.html", c + "</tbody></table>");
// iframe host
let doc = `<!doctype html><meta charset=utf-8><title>doc</title><body>`;
for (let p = 0; p < 3000; p++) doc += `<p>Paragraph ${p}: ${sent(40)} <em>${sent(3)}</em> ${sent(10)}.</p>`;
fs.writeFileSync(out + "/longdoc.html", doc);
fs.writeFileSync(out + "/iframe.html", `<!doctype html><meta charset=utf-8><title>host</title><body><h1>Host</h1><p>Intro paragraph of the host page with enough text to count here.</p><iframe src="/longdoc.html" style="width:1200px;height:700px"></iframe><p>Footer paragraph of the host page after the frame, long enough for a hit.</p>`);
