const test = require("node:test");
const assert = require("node:assert/strict");
const { ClaudeSubscription, Bridge } = require("../app/claude");

const image = "data:image/png;base64,AAAA";

function client(overrides = {}) {
  const sent = [];
  const events = { done: [], error: [], acted: [] };
  class FakeSession {
    constructor(options) {
      this.options = options;
      events.session = this;
    }
    send(content) {
      sent.push(content);
    }
    close() {
      this.closed = true;
    }
  }
  const c = new ClaudeSubscription(
    "",
    {
      model: "haiku",
      language: "en",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => image,
      act: async (steps) => {
        events.acted.push(steps);
        return "Executed";
      },
      done: (text) => events.done.push(text),
      error: (message) => events.error.push(message),
      ...overrides,
    },
    { command: () => "claude", Session: FakeSession },
  );
  return { c, sent, events };
}

async function post(bridge, body) {
  await bridge.listening;
  const res = await fetch(bridge.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

test("a request sends the screenshot and the text to Claude Code", async () => {
  const { c, sent, events } = client();
  await c.ask("open the bin");
  assert.equal(events.session.options.model, "haiku");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0][0], {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "AAAA" },
  });
  assert.deepEqual(sent[0].at(-1), { type: "text", text: "open the bin" });
  c.receive({ type: "result", subtype: "success", result: "Opened" });
  assert.deepEqual(events.done, ["Opened"]);
  c.close();
});

test("the desktop tool runs validated steps and returns a new picture", async () => {
  const { c, events } = client();
  await c.ask("click it");
  const listed = await post(c.bridge, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  assert.equal(listed.result.tools[0].name, "desktop");
  const called = await post(c.bridge, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "desktop",
      arguments: {
        steps: [{ action: "click", x: 500, y: 500, effect: "none" }],
      },
    },
  });
  assert.equal(events.acted.length, 1);
  assert.equal(called.result.content[1].type, "image");
  assert.equal(called.result.content[1].data, "AAAA");
  c.close();
});

test("invalid steps run nothing and Claude can plan again", async () => {
  const { c, events } = client();
  await c.ask("do it");
  const called = await post(c.bridge, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop", arguments: { steps: [{ action: "format" }] } },
  });
  assert.equal(called.result.isError, true);
  assert.match(called.result.content[0].text, /^Nothing ran/);
  assert.equal(events.acted.length, 0);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.error.length, 0);
  // After three corrections the request ends.
  for (let id = 10; id < 13; id++)
    await post(c.bridge, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "desktop", arguments: { steps: [{ action: "format" }] } },
    });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.acted.length, 0);
  assert.equal(events.error.length, 1);
});

test("a click after a click runs nothing and asks Claude to look again", async () => {
  const { c, events } = client();
  await c.ask("draw");
  const called = await post(c.bridge, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "desktop",
      arguments: {
        steps: [
          { action: "click", x: 400, y: 150, effect: "none" },
          { action: "click", x: 600, y: 350, effect: "none" },
        ],
      },
    },
  });
  assert.equal(called.result.isError, true);
  assert.match(called.result.content[0].text, /at most one click per call/);
  assert.equal(events.acted.length, 0);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.error.length, 0);
  c.close();
});

test("a tool call with no request in progress runs nothing", async () => {
  const { c, events } = client();
  const called = await post(c.bridge, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "desktop",
      arguments: { steps: [{ action: "click", x: 1, y: 1, effect: "none" }] },
    },
  });
  assert.equal(called.result.isError, true);
  assert.equal(events.acted.length, 0);
  c.close();
});

test("the bridge answers only on its secret path", async () => {
  const bridge = new Bridge({ name: "desktop", parameters: {} }, () => {});
  await bridge.listening;
  const wrong = bridge.url.replace(/\/[0-9a-f]+$/, "/nope");
  const res = await fetch(wrong, { method: "POST", body: "{}" });
  assert.equal(res.status, 404);
  bridge.close();
});

test("between requests the conversation carries on", async () => {
  const { c, events } = client();
  await c.ask("hello");
  c.receive({ type: "result", subtype: "success", result: "Hi" });
  const session = events.session;
  c.interrupt();
  assert.equal(session.closed, undefined);
  assert.equal(c.session, session);
  c.close();
});

test("Stop ends the Claude Code process while it works", async () => {
  const { c, events } = client();
  await c.ask("wait");
  const session = events.session;
  c.interrupt();
  assert.equal(session.closed, true);
  assert.equal(c.session, null);
  c.close();
});
