// Copia os arquivos estáticos da GUI (html/js/css) para dist/gui depois do tsc.
const fs = require("node:fs");
const path = require("node:path");
const srcDir = path.join(__dirname, "..", "src", "gui");
const dstDir = path.join(__dirname, "..", "dist", "gui");
fs.mkdirSync(dstDir, { recursive: true });
for (const f of ["index.html", "app.js", "app.css"]) {
  fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
}
