const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
function collect(root, nodes) {
    const doc = root.ownerDocument || root; const w = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) {
        if (n.nodeType === 3) { if (!SKIP.has(n.parentNode.nodeName)) nodes.push(n); continue; }
        if (n.shadowRoot) collect(n.shadowRoot, nodes);
        if (n.nodeName === "IFRAME") { try { if (n.contentDocument) collect(n.contentDocument, nodes); } catch {} }
    }
}
function walk() { const nodes = []; collect(document, nodes); const parts = new Array(nodes.length); for (let i = 0; i < nodes.length; i++) parts[i] = nodes[i].data; return parts.join("\n"); }
document.addEventListener("wm-go", async () => {
    const now = () => performance.now(); const o = {};
    const text1 = walk(); o.chars = text1.length;
    let t = now(); const r = await chrome.runtime.sendMessage({ text: text1 }); o.T_ship = now() - t; o.ok = r && r.n === text1.length;
    t = now(); const text2 = walk(); const t1 = now(); const same = text2 === text1; const t2 = now();
    o.T_same_total = t2 - t; o.T_compare = t2 - t1; o.same = same; o.T_walk2 = t1 - t;
    // proxy for comparison
    t = now(); const j = JSON.stringify({ text: text1 }); const c = structuredClone({ text: text1 }); o.T_proxy_json_clone = now() - t;
    document.documentElement.dataset.wmResult = JSON.stringify(o);
});
document.documentElement.dataset.wmReady = "1";
