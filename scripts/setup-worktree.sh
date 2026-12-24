#!/usr/bin/env sh
set -eu
root=$(git rev-parse --show-toplevel)
git_dir=$(git rev-parse --absolute-git-dir)
common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
if [ "$git_dir" = "$common_dir" ]; then
  echo 'Refusing worktree setup from the primary checkout' >&2
  exit 1
fi
cd "$root"
bun install --frozen-lockfile
bun -e '
const fs = require("node:fs");
const net = require("node:net");
const crypto = require("node:crypto");
let text = fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "";
const identity = process.argv.slice(1).map(p => fs.realpathSync(p)).join("\n");
const ports = [];
for (let i = 0; i < 3; i++) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  ports.push(server);
}
const values = {
  COMPOSE_PROJECT_NAME: "beacon-" + crypto.createHash("sha256").update(identity).digest("hex").slice(0, 24),
  BEACON_PG_PORT: "0",
  ADMIN_PORT: ports[0].address().port,
  DENY_PORT: ports[1].address().port,
  CUSTOM_PORT: ports[2].address().port,
};
for (const [key, value] of Object.entries(values)) {
  if (!new RegExp("^\\s*(?:export\\s+)?" + key + "\\s*=", "m").test(text)) {
    if (text && !text.endsWith("\n")) text += "\n";
    text += key + "=" + value + "\n";
  }
}
fs.writeFileSync(".env", text);
for (const server of ports) server.close();
' "$common_dir" "$root"
