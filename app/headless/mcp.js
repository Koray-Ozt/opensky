// MCP server over stdio, so an agent such as Claude Code can be the model.
// The agent sees the screen and sends action batches. Opensky keeps the same
// rules as the headless CLI: the whole batch is validated before any input,
// guarded steps are approved by the person in a dialog the agent can't answer,
// and takeover, focus and target checks run before every input.
const { createInterface } = require("node:readline");
const { needsReview } = require("../controls/guard");
const { supported } = require("./runner");
const { bindTarget, keyboard } = require("./target");
const { describe, terminalApprover } = require("./approve");

const protocol = "2025-06-18";

const stepSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "move",
        "click",
        "double_click",
        "right_click",
        "scroll",
        "type",
        "press",
        "open",
        "wait",
        "label",
        "box",
        "line",
      ],
    },
    x: { type: "number", description: "0–1000 across the screen" },
    y: { type: "number", description: "0–1000 down the screen" },
    w: { type: "number", description: "Width for box/line, 0–1000" },
    h: { type: "number", description: "Height for box/line, 0–1000" },
    dy: {
      type: "integer",
      description: "Scroll amount; positive scrolls down",
    },
    text: {
      type: "string",
      description:
        "Text to type, a shortcut such as ctrl+c for press, an app name for open, or a label",
    },
  },
  required: ["action"],
};

const tools = [
  {
    name: "screenshot",
    description:
      "Capture the primary display as a JPEG (longest side at most 1440 px). Positions for act use a 0–1000 grid over this image: x across, y down.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "act",
    description:
      "Run 1–10 desktop steps in order. Positions use the 0–1000 grid of the last screenshot. Clicks, typing and most key presses show the person an approval dialog first; nothing runs if they refuse. If the person moves the mouse or types, the batch stops. Take a new screenshot after each batch.",
    inputSchema: {
      type: "object",
      properties: { steps: { type: "array", items: stepSchema } },
      required: ["steps"],
    },
  },
  {
    name: "cursor",
    description: "Where the pointer is, in the 0–1000 grid.",
    inputSchema: { type: "object", properties: {} },
  },
];

// A Windows message box. The agent's own batch is waiting on it, and a second
// batch is refused while it is open, so the agent can't press its buttons.
// No is the default button, so a stray Enter refuses.
function dialogApprover() {
  const ffi = require("koffi");
  const box = ffi
    .load("user32.dll")
    .func("int MessageBoxW(void *, str16, str16, uint32_t)");
  const flags = 0x4 | 0x30 | 0x100 | 0x1000 | 0x10000 | 0x40000;
  return function approve(steps, signal) {
    if (signal?.aborted) return Promise.reject(Error("Cancelled"));
    const text =
      "Claude wants Opensky to:\n\n" +
      steps.map((s) => "• " + describe(s)).join("\n") +
      "\n\nAllow?";
    return new Promise((resolve, reject) => {
      box.async(null, text, "Opensky · Allow?", flags, (error, answer) => {
        if (error) return reject(error);
        if (signal?.aborted) return reject(Error("Cancelled"));
        if (answer !== 6) return reject(Error("The person refused. Nothing was sent."));
        resolve();
      });
    });
  };
}

function defaultDriver(platform = process.platform) {
  return platform === "linux"
    ? require("../linux").linux()
    : require("../native");
}

function createDesktop({
  driver = defaultDriver(),
  screen = require("./capture").createScreen(),
  createRunner = require("./runner").createRunner,
  approve = process.platform === "win32" ? dialogApprover() : terminalApprover(),
  separatePrompt = process.platform === "win32",
  patience = 15000,
  interval = 150,
} = {}) {
  const marks = [];
  const runner = createRunner({
    driver,
    screen,
    onMark: (mark) => marks.push(mark),
  });
  let busy = false;

  async function act(steps) {
    if (busy)
      throw Error("Another batch is running or waiting for approval.");
    busy = true;
    const controller = new AbortController();
    const { signal } = controller;
    marks.length = 0;
    try {
      supported(steps);
      const review = steps.some((s) => needsReview(s));
      if (!review) {
        if (!steps.some((s) => keyboard(s.action)))
          await runner.act(steps, { signal });
        else {
          const target = await bindTarget(steps, screen, { signal, review });
          await runner.act(target.steps, {
            signal,
            verify: target.verify,
            bounds: target.bounds,
          });
        }
      } else {
        for (let rest = steps; ;) {
          const target = await bindTarget(rest, screen, { signal });
          await approve(target.steps, signal);
          await target.ready({ patience, interval, separatePrompt });
          try {
            await runner.act(target.steps, {
              signal,
              verify: target.verify,
              bounds: target.bounds,
            });
            break;
          } catch (e) {
            if (!e.retarget || signal.aborted) throw e;
            rest = target.steps.slice(target.steps.indexOf(e.retarget));
          }
        }
      }
      return marks.length
        ? "Done. Marks: " + JSON.stringify(marks)
        : "Done. Take a screenshot to see the result.";
    } finally {
      controller.abort();
      busy = false;
    }
  }

  async function cursor() {
    const [b, p] = await Promise.all([screen.bounds(), screen.cursor()]);
    return {
      x: Math.round(((p.x - b.x) * 1000) / b.width),
      y: Math.round(((p.y - b.y) * 1000) / b.height),
    };
  }

  return {
    screenshot: () => screen.frame(),
    act,
    cursor,
  };
}

async function call(desktop, name, args = {}) {
  if (name === "screenshot") {
    const url = await desktop.screenshot();
    const [head, data] = url.split(",");
    const mimeType = /^data:([^;]+);/.exec(head)?.[1] ?? "image/jpeg";
    return { content: [{ type: "image", data, mimeType }] };
  }
  if (name === "act") {
    if (!Array.isArray(args.steps)) throw Error("Pass steps as an array.");
    // Copy only known fields, so nothing else reaches the runner.
    const steps = args.steps.map(({ action, x, y, w, h, dy, text }) =>
      Object.fromEntries(
        Object.entries({ action, x, y, w, h, dy, text }).filter(
          ([, v]) => v !== undefined,
        ),
      ),
    );
    return { content: [{ type: "text", text: await desktop.act(steps) }] };
  }
  if (name === "cursor")
    return {
      content: [{ type: "text", text: JSON.stringify(await desktop.cursor()) }],
    };
  throw Object.assign(Error("Unknown tool " + name), { code: -32602 });
}

function serve({
  stdin = process.stdin,
  stdout = process.stdout,
  desktop,
} = {}) {
  let ready;
  const get = () => (ready ??= desktop ?? createDesktop());
  const send = (message) =>
    stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const lines = createInterface({ input: stdin, crlfDelay: Infinity });
  lines.on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
    const { id, method, params } = message;
    if (id === undefined) return; // Notifications need no answer.
    try {
      let result;
      if (method === "initialize")
        result = {
          protocolVersion: params?.protocolVersion ?? protocol,
          capabilities: { tools: {} },
          serverInfo: { name: "opensky", version: "0.9.9-mcp" },
          instructions:
            "Opensky lets you see and control this desktop. Call screenshot first. Use act with positions on its 0–1000 grid. The person approves clicks and typing in a dialog; if they refuse, don't retry the same batch without asking them.",
        };
      else if (method === "ping") result = {};
      else if (method === "tools/list") result = { tools };
      else if (method === "tools/call") {
        try {
          result = await call(get(), params?.name, params?.arguments);
        } catch (e) {
          if (e.code) throw e;
          result = {
            isError: true,
            content: [{ type: "text", text: e.message }],
          };
        }
      } else
        throw Object.assign(Error("Method not found"), { code: -32601 });
      send({ id, result });
    } catch (e) {
      send({ id, error: { code: e.code ?? -32603, message: e.message } });
    }
  });
  return new Promise((resolve) => lines.on("close", resolve));
}

module.exports = { serve, createDesktop, call, tools, dialogApprover };
