chrome.runtime.onMessage.addListener((m, s, send) => { send({ n: m.text.length }); });
