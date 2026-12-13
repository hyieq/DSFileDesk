import fs from "node:fs";

const lines = [];
try {
  const mod = await import("file:///app/server/thumbs.mjs");
  lines.push("tools " + JSON.stringify(mod.tools));
  const src = "/mnt/vol4/1000/docker/fnfiledesk/.probe/probe-test.jpg";
  lines.push(
    "source " + (fs.existsSync(src) ? fs.statSync(src).size + "B" : "missing"),
  );
  const started = Date.now();
  const out = await mod.thumbnail(src, 360);
  lines.push(
    "thumb " +
      (out ? `${out.type} ${fs.statSync(out.file).size}B` : "null") +
      ` in ${Date.now() - started}ms`,
  );
  const again = Date.now();
  const cached = await mod.thumbnail(src, 360);
  lines.push("cached " + (cached ? "yes" : "no") + ` ${Date.now() - again}ms`);
} catch (error) {
  lines.push("fail " + String(error?.stack || error).slice(0, 400));
}
fs.writeFileSync("/app/dist/probe2.txt", lines.join("\n") + "\n");
