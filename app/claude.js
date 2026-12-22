// “Use Claude”: requests count toward the person's Claude plan through the
// Claude Code CLI they already signed in to, like “Use ChatGPT” runs Codex.
// The CLI gets no built-in tools, no settings, hooks or other MCP servers. Its
// only tool is Opensky's desktop function, served on a loopback address with
// a random path that only this child process is told about.
const { spawn, execFile } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const http = require("node:http");
const { createInterface } = require("node:readline");
const { homedir, tmpdir } = require("node:os");
const { join, delimiter } = require("node:path");
const { existsSync } = require("node:fs");
const { validate, navigation, LocalCommands } = require("./commands");
const { View, desktopTool } = require("./zoom");
const { mutates } = require("./controls/guard");

// The desktop rejects a whole batch with a click after anything that can
// change the screen. Say so before anything runs, so Claude can plan again.
function clickAfterChange(steps) {
  let changed = false;
  for (const step of Array.isArray(steps) ? steps : []) {
    if (changed && step?.action?.includes?.("click"))
      return "A click after another click, key press, typing, scroll or app launch was rejected, because the screen may change in between. Send at most one click per call, as the last step, then look at the new screen before the next click";
    if (typeof step?.action === "string") changed ||= mutates(step);
  }
  return "";
}
const { complete } = require("./complete");
const { ready, transcribe } = require("./local-services");
const { quickInstructions: instructions } = require("./realtime");
const { Speech, noTranscript } = require("./speech");
const { takeProviderEnvironment } = require("./providers");

const { claudeModels: models } = require("./ai");

function command(env = process.env) {
  const win = process.platform === "win32";
  const home = homedir();
  const folders = [
    join(home, ".local", "bin"),
    join(home, ".claude", "local"),
    ...(win
      ? [
          join(
            env.LOCALAPPDATA || join(home, "AppData", "Local"),
            "Microsoft",
            "WinGet",
            "Links",
          ),
        ]
      : ["/opt/homebrew/bin", "/usr/local/bin"]),
    ...(env.PATH || env.Path || "").split(delimiter),
  ];
  for (const dir of folders.filter(Boolean)) {
    const file = join(dir, win ? "claude.exe" : "claude");
    if (existsSync(file)) return file;
  }
  throw Error(
    "Install Claude Code and sign in first: run claude in a terminal and log in.",
  );
}

// Signed in with a Claude plan, not an API key.
function account(program = command()) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    takeProviderEnvironment(env);
    execFile(
      program,
      ["auth", "status"],
      { env, timeout: 15000, windowsHide: true },
      (error, out) => {
        try {
          const status = JSON.parse(String(out));
          resolve(
            status.loggedIn === true && status.authMethod === "claude.ai",
          );
        } catch {
          resolve(false);
        }
      },
    );
  });
}

// The desktop function as a tiny MCP server over HTTP on 127.0.0.1.
class Bridge {
  constructor(tool, onCall) {
    this.tool = tool;
    this.onCall = onCall;
    this.path = "/" + randomBytes(24).toString("hex");
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.listening = new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
  }
  get url() {
    return `http://127.0.0.1:${this.server.address().port}${this.path}`;
  }
  handle(req, res) {
    const reply = (status, body) => {
      res.writeHead(status, body ? { "Content-Type": "application/json" } : {});
      res.end(body ? JSON.stringify(body) : undefined);
    };
    if (req.url !== this.path) return reply(404);
    if (req.method !== "POST") return reply(405);
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", async () => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return reply(400);
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg))
        return reply(400);
      const { id, method, params } = msg;
      if (id === undefined) return reply(202);
      const answer = (result) => reply(200, { jsonrpc: "2.0", id, result });
      const fail = (code, message) =>
        reply(200, { jsonrpc: "2.0", id, error: { code, message } });
      if (method === "initialize")
        return answer({
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "opensky", version: "1" },
        });
      if (method === "ping") return answer({});
      if (method === "tools/list")
        return answer({
          tools: [
            {
              name: this.tool.name,
              description: this.tool.description,
              inputSchema: this.tool.parameters,
            },
          ],
        });
      if (method === "tools/call") {
        if (params?.name !== this.tool.name)
          return fail(-32602, "Unknown tool");
        try {
          return answer(await this.onCall(params.arguments ?? {}));
        } catch (e) {
          return answer({
            isError: true,
            content: [{ type: "text", text: e.message || "Failed" }],
          });
        }
      }
      return fail(-32601, "Method not found");
    });
  }
  close() {
    this.server.close();
    // A reply being written still finishes. Nothing new is accepted.
    this.server.closeIdleConnections?.();
  }
}

// One Claude Code process per conversation. Stop ends it; the next request
// starts a new one.
// For troubleshooting only: OPENSKY_CLAUDE_LOG names a file that gets what
// Claude Code sends and receives, with screen images left out.
function debugLog(direction, text) {
  const file = process.env.OPENSKY_CLAUDE_LOG;
  if (!file) return;
  const clean = String(text).replace(
    /"data":"[A-Za-z0-9+/=]{100,}"/g,
    '"data":"…"',
  );
  require("node:fs").appendFile(
    file,
    new Date().toISOString() + " " + direction + " " + clean + "\n",
    () => {},
  );
}
class Session {
  constructor({ program, model, system, bridge, onEvent, onExit }) {
    const env = { ...process.env };
    // No API key, so the plan the person signed in with is used.
    takeProviderEnvironment(env);
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_BASE_URL;
    const mcp = JSON.stringify({
      mcpServers: { opensky: { type: "http", url: bridge.url } },
    });
    this.child = spawn(
      program,
      [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        model,
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        mcp,
        "--allowedTools",
        "mcp__opensky__desktop",
        "--setting-sources",
        "",
        "--no-session-persistence",
        "--system-prompt",
        system,
      ],
      {
        env,
        cwd: tmpdir(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    debugLog("start", model);
    createInterface({ input: this.child.stderr }).on("line", (line) =>
      debugLog("stderr", line),
    );
    this.child.once("error", (e) => {
      debugLog("error", e.message);
      onExit("Could not launch Claude Code. Check the installation.");
    });
    this.child.once("exit", (code) => {
      debugLog("exit", code);
      onExit("Claude Code stopped.");
    });
    this.child.stdin.on("error", () => {});
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      debugLog("<-", line);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg && typeof msg === "object") onEvent(msg);
    });
  }
  send(content) {
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    debugLog("->", line);
    this.child.stdin.write(line + "\n");
  }
  close() {
    this.child.removeAllListeners("exit");
    this.child.stdin.end();
    this.child.kill();
  }
}

const imageBlock = (url) => {
  const [, type, data] = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(url) || [];
  if (!data) throw Error("Missing screen image.");
  return { type: "image", source: { type: "base64", media_type: type, data } };
};

class ClaudeSubscription {
  constructor(_, callbacks, deps = {}) {
    Object.assign(this, callbacks);
    this.deps = { command, Session, Bridge, ...deps };
    this.generation = 0;
    this.localVoice = true;
    // The bar records at this rate. Local speech recognition expects 16 kHz.
    this.rate = 16000;
    this.shortcuts ??= new LocalCommands();
    this.request ??= fetch;
    this.speech = new Speech(
      () => {
        this.interrupt();
        this.status("Listening…");
      },
      (url, pending) => {
        const g = this.generation;
        this.ask(null, url, pending).catch((e) => {
          if (g === this.generation) this.fail(e.message);
        });
      },
      this.prepare,
      this.rate,
      this.working,
    );
    this.speech.useLocalTranscription(
      (audio, signal) =>
        transcribe(audio, this.request, signal, this.language, this.tr),
      this.partial && ((text) => this.partial(text)),
      (text) => {
        const step = this.shortcuts.peek(text, this.language);
        return (
          (!step || navigation(step)) &&
          complete(text, this.shortcuts, this.language)
        );
      },
    );
    this.tool = desktopTool(this);
    this.bridge = new this.deps.Bridge(this.tool, (args) => this.call(args));
    this.selected?.(this.model || models[0].id);
    // Start Claude Code now, so the first request doesn't wait for it.
    this.ready = this.start();
    this.ready.catch(() => {});
  }
  async start() {
    await this.bridge.listening;
    if (this.closed) return;
    // Events count only while this process is the current one. It outlives
    // requests, so it isn't tied to a generation.
    let session;
    session = this.session = new this.deps.Session({
      program: this.deps.command(),
      model: this.model || models[0].id,
      system:
        instructions +
        " Only use the desktop function. Each user message starts with a screenshot of the screen; every desktop result returns a fresh one. Put at most one click in a call, as its last step, and look at the new screen before the next click." +
        (this.preferences ? "\n" + this.preferences : ""),
      bridge: this.bridge,
      onEvent: (msg) => {
        if (session === this.session) this.receive(msg);
      },
      onExit: (message) => {
        if (session !== this.session) return;
        this.session = null;
        if (this.current) this.fail(message);
      },
    });
  }
  async voiceReady() {
    return ready("whisper", this.request);
  }
  audio(bytes) {
    if (this.closed) return;
    this.speech.push(bytes);
  }
  async ask(text, audio, pending) {
    if (this.closed) return;
    const g = this.generation;
    if (audio) {
      const controller = pending?.controller ?? new AbortController();
      this.voiceTurn = controller;
      this.arm();
      this.status("Transcribing locally…");
      text = await this.speech.transcript(audio, controller.signal, pending);
      if (this.closed || g !== this.generation) return;
      this.voiceTurn = null;
      if (!text) return noTranscript(this, pending);
      this.partial?.(text);
      const workflow = this.workflow?.(text);
      if (workflow) {
        const result = await workflow;
        if (!this.closed && g === this.generation) this.done(result);
        return;
      }
      const numbered = this.numbers?.(text);
      if (numbered) {
        const result = await numbered;
        if (!this.closed && g === this.generation) this.done(result);
        return;
      }
      const step = this.shortcuts.match(text, this.language);
      if (navigation(step) || step?.action === "copy_region") {
        const result = await this.act(validate([step]), true);
        if (this.closed || g !== this.generation) return;
        this.shortcuts.completed(step);
        return this.done(result || "Done · " + text);
      }
      if (this.point && (await this.point(text))) {
        if (!this.closed && g === this.generation) this.done("Marked");
        return;
      }
      if (this.closed || g !== this.generation) return;
    }
    if (!this.session) {
      this.status("Connecting to Claude…");
      this.ready = this.start();
    }
    await this.ready;
    if (this.closed || g !== this.generation || !this.session) return;
    this.arm();
    this.status("Looking…");
    const view = new View(this);
    const shot = await view.read(() => !this.closed && g === this.generation);
    if (this.closed || g !== this.generation) return;
    this.status("Thinking…");
    this.current = {
      reply: "",
      rounds: 0,
      corrections: 0,
      view,
      busy: false,
    };
    this.session.send([
      imageBlock(shot.image),
      ...(shot.hint ? [{ type: "text", text: shot.hint }] : []),
      { type: "text", text },
    ]);
  }
  // A desktop call from Claude, through the bridge.
  async call(args) {
    const active = this.current;
    if (!active || this.closed) throw Error("Cancelled. Nothing ran.");
    if (active.busy) throw Error("Paused · Overlapping tool request.");
    if (++active.rounds > 20) {
      this.interrupt();
      throw Error("Paused. Ask to continue.");
    }
    active.busy = true;
    try {
      let next;
      try {
        next = active.view.resolve(args.steps);
        const rejected = clickAfterChange(next.steps);
        if (rejected) throw Error(rejected);
      } catch (e) {
        // Nothing ran. Claude may plan again, a few times per request.
        if (++active.corrections > 3) throw e;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "Nothing ran in this call. Do not repeat earlier actions. " +
                e.message +
                (e.hint ? ". " + e.hint : "."),
            },
          ],
        };
      }
      const result = next.box
        ? "Read only. No input sent."
        : await active.view.act(next.steps);
      if (this.current !== active) throw Error("Cancelled.");
      this.arm();
      const shot = await active.view.read(
        () => this.current === active,
        next.box,
      );
      if (this.current !== active || !shot) throw Error("Cancelled.");
      this.status("Checking…");
      const { source } = imageBlock(shot.image);
      return {
        content: [
          {
            type: "text",
            text: [result || "Executed", shot.prompt, shot.hint]
              .filter(Boolean)
              .join("\n"),
          },
          { type: "image", data: source.data, mimeType: source.media_type },
        ],
      };
    } catch (e) {
      // A refused or failed action ends the request, as in the other connections.
      if (this.current === active) {
        const g = this.generation;
        // After the bridge has answered, so the reply isn't cut off.
        setImmediate(() => {
          if (g === this.generation && this.current === active)
            this.fail(e.message);
        });
      }
      throw e;
    } finally {
      active.busy = false;
    }
  }
  receive(msg) {
    const active = this.current;
    if (!active) return;
    if (msg.type === "assistant") {
      const text = (msg.message?.content || [])
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("");
      if (text) this.status((active.reply = text));
    }
    if (msg.type === "result") {
      this.current = null;
      if (msg.is_error || msg.subtype !== "success") {
        const text = typeof msg.result === "string" ? msg.result : "";
        if (/limit/i.test(text))
          return this.fail("You’ve reached your Claude limit.");
        if (/log ?in|auth/i.test(text))
          return this.fail("Sign in to Claude Code: run claude in a terminal.");
        return this.fail(text || "Claude request interrupted.");
      }
      this.done(
        (typeof msg.result === "string" && msg.result.trim()) ||
          active.reply ||
          "Done",
      );
    }
  }
  // Stop ends the Claude Code process only while it is working on something,
  // so the conversation carries on between requests.
  interrupt() {
    this.generation++;
    this.voiceTurn?.abort();
    this.voiceTurn = null;
    this.speech.reset();
    if (this.current) {
      this.session?.close();
      this.session = null;
    }
    this.current = null;
    this.cancel();
  }
  close() {
    this.closed = true;
    this.generation++;
    this.voiceTurn?.abort();
    this.voiceTurn = null;
    this.speech.reset();
    this.current = null;
    this.session?.close();
    this.session = null;
    this.bridge.close();
  }
  fail(message) {
    debugLog("fail", message);
    if (!this.closed) {
      this.close();
      this.error(message);
    }
  }
}

module.exports = {
  ClaudeSubscription,
  Bridge,
  Session,
  account,
  command,
  models,
};
