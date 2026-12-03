// A stand-in for the ngrok agent, for tests. It prints JSON log lines like
// `ngrok http <port> --log stdout --log-format json` does.
//
//   node fake-ngrok.mjs [--scenario ok|authtoken] http <port> ...
//
// ok:        prints "started tunnel" with a URL, then waits until killed.
// authtoken: prints the error ngrok gives without an authtoken, then exits 1.
const args = process.argv.slice(2);
const scenario = args.includes("--scenario") ? args[args.indexOf("--scenario") + 1] : "ok";
const port = args[args.indexOf("http") + 1];
const log = (record) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...record })}\n`);

log({ lvl: "info", msg: "starting web service", obj: "web", addr: "127.0.0.1:4040" });
if (scenario === "authtoken") {
  log({
    lvl: "eror",
    msg: "session closing",
    obj: "tunnels.session",
    err: "authentication failed: Usage of ngrok requires a verified account and authtoken. ERR_NGROK_4018",
  });
  process.exit(1);
}
log({
  lvl: "info",
  msg: "started tunnel",
  obj: "tunnels",
  name: "command_line",
  addr: `http://localhost:${port}`,
  url: "https://fake-share.ngrok-free.app",
});
setInterval(() => {}, 1000); // stay up until killed
