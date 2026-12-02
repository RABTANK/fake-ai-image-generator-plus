"use strict";

const { createServer } = require("node:http");
const { createReadStream } = require("node:fs");
const { join } = require("node:path");

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/main.js", ["main.js", "text/javascript; charset=utf-8"]],
  ["/renderer.js", ["renderer.js", "text/javascript; charset=utf-8"]],
  ["/worker.js", ["worker.js", "text/javascript; charset=utf-8"]],
  ["/target.png", ["target.png", "image/png"]],
]);

function serve(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const asset = assets.get(request.url.split("?", 1)[0]);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  const [filename, contentType] = asset;
  const file = createReadStream(join(__dirname, filename));
  file.on("error", error => {
    if (response.headersSent) response.destroy(error);
    else response.writeHead(error.code === "ENOENT" ? 404 : 500).end();
  });
  file.on("open", () => {
    response.setHeader("Content-Type", contentType);
    if (request.method === "HEAD") {
      file.destroy();
      response.end();
    } else {
      file.pipe(response);
    }
  });
  response.on("close", () => file.destroy());
}

if (require.main === module) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 8080);
  const server = createServer(serve);
  server.listen(port, host, () => {
    const address = server.address();
    const name = address.family === "IPv6" ? `[${address.address}]` : address.address;
    console.log(`http://${name}:${address.port}`);
  });
}

module.exports = serve;
