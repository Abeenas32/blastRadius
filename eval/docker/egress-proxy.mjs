// Egress proxy for the LLM stage of a container eval (eval/docker/run.ps1). Plain Node, no dependencies.
//
// Why it exists: configs A/C/D/E call an LLM API in the same process that runs the PR's tests, so the eval container
// cannot simply have --network none. Instead it sits on an internal Docker network with no route out, and this proxy
// (on that network AND the normal one) is the only way out:
//   - CONNECT only (HTTPS tunnels), port 443 only, to the hosts in ALLOW_HOSTS only. Everything else gets 403.
//   - A per-run token (Proxy-Authorization) that only the ChangePilot process has: it gets it through HTTPS_PROXY,
//     and src/utils/exec.ts never passes HTTPS_PROXY to install/test processes (explicit env allowlist).
// Residual risk (README): PR code running as the same user could still read the parent's environment from /proc.
import http from "node:http";
import net from "node:net";

const PORT = 3128;
const allow = new Set(
  (process.env.ALLOW_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
);
const token = process.env.PROXY_TOKEN ?? "";
if (allow.size === 0 || token === "") {
  console.error("egress-proxy: ALLOW_HOSTS and PROXY_TOKEN are required");
  process.exit(2);
}
const expectedAuth = `Basic ${Buffer.from(`changepilot:${token}`).toString("base64")}`;

const server = http.createServer((_req, res) => {
  res.writeHead(405, { "content-type": "text/plain" }); // plain-HTTP proxying is never needed
  res.end("CONNECT only\n");
});

server.on("connect", (req, client, head) => {
  const target = req.url ?? "";
  const sep = target.lastIndexOf(":");
  const host = target.slice(0, sep).toLowerCase();
  const port = Number(target.slice(sep + 1));
  const authorised = req.headers["proxy-authorization"] === expectedAuth;

  if (!authorised || port !== 443 || !allow.has(host)) {
    // Logged without the header value, so the token never lands in the log.
    console.log(`deny ${target}${authorised ? "" : " (no or wrong token)"}`);
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }

  const upstream = net.connect(port, host, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", (err) => {
    console.log(`upstream error ${target}: ${err.message}`);
    client.destroy();
  });
  client.on("error", () => upstream.destroy());
  console.log(`allow ${target}`);
});

server.listen(PORT, () => console.log(`egress-proxy on :${PORT}, allowed: ${[...allow].join(", ")}`));
