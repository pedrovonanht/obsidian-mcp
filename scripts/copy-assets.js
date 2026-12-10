// Copia arquivos estáticos (HTML da GUI) para dist/ depois do tsc.
const fs = require("node:fs");
const path = require("node:path");
const src = path.join(__dirname, "..", "src", "gui", "index.html");
const dst = path.join(__dirname, "..", "dist", "gui", "index.html");
if (fs.existsSync(src)) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
