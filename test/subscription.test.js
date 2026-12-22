const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { Subscription } = require("../app/codex");
const { Speech } = require("../app/speech");
const { endpoint } = require("../app/local-services");
const { setImmediate: tick } = require("node:timers/promises");
class Mock {
  messages = [];
  account() {
    return true;
  }
  async request(method, p) {
    this.messages.push({ method, p });
    if (method === "model/list")
      return { data: [{ model: "mock", inputModalities: ["audio", "image"] }] };
    if (method === "thread/start") return { thread: { id: "test" } };
    if (method === "turn/start") return { turn: { id: "turn" } };
  }
  send(msg) {
    this.messages.push(msg);
  }
  close() {}
}
function client(Transport = Mock, overrides = {}) {
  const events = [];
  const bot = new Subscription(
    null,
    {
      arm() {},
      cancel() {},
      status() {},
      preferences: "",
      frame: async () => {
        events.push("frame");
        return "sample";
      },
      act: async (steps) => {
        events.push(steps);
      },
      done: (s) => events.push(s),
      error: (e) => events.push(e),
      ...overrides,
    },
    Transport,
  );
  return { bot, events };
}
const tool = {
  id: 1,
  method: "item/tool/call",
  params: {
    threadId: "test",
    turnId: "turn",
    tool: "desktop",
    arguments: {
      steps: [{ action: "label", effect: "none", x: 123, y: 456, text: "Hi" }],
    },
  },
};
const screenshot = (name) =>
  "data:image/jpeg;base64," +
  readFileSync(join(__dirname, "fixtures", name + ".jpg"), "base64");

test("no account means no screen capture or API fallback", async () => {
  const { bot, events } = client(
    class extends Mock {
      account() {
        return false;
      }
    },
  );
  await assert.rejects(bot.ask("hello"), /Sign in/);
  assert(!events.includes("frame"));
  assert(bot.closed);
});
function catalog(data) {
  return class extends Mock {
    async request(method, p) {
      if (method === "model/list") return { data };
      return super.request(method, p);
    }
  };
}
test("a malformed ChatGPT entry cannot hide a usable vision model", async () => {
  const vision = { model: "vision", inputModalities: ["image"] };
  for (const [serviceTiers, expected] of [
    [undefined, undefined],
    [{ id: "priority" }, undefined],
    [[null, { id: "priority", name: "Fast" }], "priority"],
  ]) {
    const { bot } = client(catalog([null, { ...vision, serviceTiers }]), {
      model: "vision",
      speed: "priority",
    });
    await bot.ready;
    assert.equal(bot.server.messages[0].method, "thread/start");
    assert.equal(bot.server.messages[0].p.model, "vision");
    assert.equal(bot.tier, expected);
    bot.close();
  }
});
test("a ChatGPT catalog without a usable vision model never starts a thread", async () => {
  for (const data of [
    null,
    [
      null,
      { inputModalities: ["image"] },
      { model: "bad id", inputModalities: ["image"] },
      { model: "hidden", inputModalities: ["image"], hidden: true },
      { model: "wrong", inputModalities: "image" },
      { model: "text-only", inputModalities: ["text"] },
    ],
  ]) {
    const { bot, events } = client(catalog(data));
    await assert.rejects(bot.ready, /available ChatGPT vision model/);
    assert.deepEqual(bot.server.messages, []);
    assert(!events.includes("frame"));
  }
});
test("one ephemeral ChatGPT thread handles screen, tools, feedback and audio", async () => {
  const { bot, events } = client();
  await bot.ask("hello");
  const msgs = bot.server.messages;
  assert.equal(msgs[1].p.ephemeral, true);
  assert.equal(msgs[1].p.approvalPolicy, "never");
  assert.deepEqual(msgs[2].p.input[0], { type: "image", url: "sample" });
  await bot.receive(tool);
  assert.deepEqual(events, ["frame", tool.params.arguments.steps, "frame"]);
  assert.equal(msgs.at(-1).result.contentItems[1].imageUrl, "sample");
  await bot.receive({
    method: "turn/completed",
    params: { threadId: "test", turn: { id: "turn", status: "completed" } },
  });
  await bot.ask(null, "audio");
  assert.equal(msgs.at(-1).p.input[1].type, "audio");
  assert.equal(msgs.filter((m) => m.method === "thread/start").length, 1);
});
test("ChatGPT pairs each hint with its own image and preserves the tool result", async () => {
  const frames = ["before", "after"];
  const { bot } = client(Mock, {
    frame: async () => frames.shift(),
    observe: async (frame) => "controls for " + frame,
    act: async () => "Marked",
  });
  await bot.ask("show me");
  assert.deepEqual(bot.server.messages.at(-1).p.input, [
    { type: "image", url: "before" },
    { type: "text", text: "controls for before", text_elements: [] },
    { type: "text", text: "show me", text_elements: [] },
  ]);
  await bot.receive(tool);
  assert.deepEqual(bot.server.messages.at(-1).result.contentItems, [
    { type: "inputText", text: "Marked\ncontrols for after" },
    { type: "inputImage", imageUrl: "after" },
  ]);
  await assert.rejects(bot.receive(tool), /Duplicate/);
});

test("ChatGPT omits consecutive identical images after labels within one turn", async () => {
  const blue = screenshot("blue");
  const red = screenshot("red");
  const frames = [blue, blue, red, red, blue, blue];
  const observed = [];
  const { bot } = client(Mock, {
    frame: async () => frames.shift(),
    observe: async (url) => "hint " + observed.push(url),
    act: async () => "Marked",
  });
  await bot.ask("mark the circle");
  assert.equal(bot.server.messages.at(-1).p.input[0].url, blue);
  for (const [id, image] of [
    [1, null],
    [2, red],
    [3, null],
    [4, blue],
  ]) {
    await bot.receive({ ...tool, id });
    const { success, contentItems } = bot.server.messages.at(-1).result;
    assert.equal(success, true);
    assert.match(contentItems[0].text, /^Marked\n/);
    assert.ok(contentItems[0].text.endsWith("hint " + (id + 1)));
    if (image) {
      assert.deepEqual(contentItems[1], {
        type: "inputImage",
        imageUrl: image,
      });
      assert.doesNotMatch(contentItems[0].text, /unchanged/);
    } else {
      assert.equal(contentItems.length, 1);
      assert.match(contentItems[0].text, /Fresh screenshot is unchanged/);
    }
  }
  await bot.receive({
    method: "turn/completed",
    params: { threadId: "test", turn: { id: "turn", status: "completed" } },
  });
  await bot.ask("check again");
  assert.equal(bot.server.messages.at(-1).p.input[0].url, blue);
  assert.deepEqual(observed, [blue, blue, red, red, blue, blue]);
  bot.close();
});

function desktopCall(id, ...steps) {
  return { ...tool, id, params: { ...tool.params, arguments: { steps } } };
}

test("ChatGPT binds a shared reference and never replans an invalid batch that contains one", async () => {
  const sent = [];
  const step = {
    action: "click_control",
    ref: "c111111111111-1",
    effect: "none",
  };
  const { bot, events } = client(Mock, {
    controlRefs: true,
    observe: async () => "Latest control",
    bind: () => async (steps) => sent.push(steps),
  });
  await bot.ask("Select the menu");
  const { messages } = bot.server;
  const schema = messages.find((m) => m.method === "thread/start").p
    .dynamicTools;
  assert.match(JSON.stringify(schema), /"click_control"/);
  await bot.receive(desktopCall(1, step));
  assert.deepEqual(sent, [[step]]);
  const replies = messages.length;
  await assert.rejects(
    bot.receive(desktopCall(2, ...Array(8).fill({ action: "wait" }), step)),
    /Unsupported action/,
  );
  assert.equal(messages.length, replies);
  assert.deepEqual(sent, [[step]]);
  assert.deepEqual(events, ["frame", "frame"]);
  bot.close();
});

test("ChatGPT can inspect a region without input and acts on the new full frame", async () => {
  const full = screenshot("blue");
  const detail = screenshot("red");
  const mapped = [];
  const region = { x: 300, y: 200, w: 150, h: 100 };
  const { bot, events } = client(Mock, {
    frame: async () => full,
    observe: async () => "Whole screen",
    bind: (frame) => (steps) => void mapped.push({ frame, steps }),
    zoom: async (box, source) => {
      assert.deepEqual(box, region);
      assert.equal(source, full);
      return { frame: full, image: detail, region };
    },
  });
  await bot.ask("Find and mark the icon");
  const { messages } = bot.server;
  const schema = messages.find((m) => m.method === "thread/start").p
    .dynamicTools;
  assert.match(JSON.stringify(schema), /"zoom"/);
  await bot.receive(
    desktopCall(101, { action: "zoom", ...region, effect: "none" }),
  );
  const [read, crop] = messages.at(-1).result.contentItems;
  assert.match(read.text, /close-up/i);
  assert.doesNotMatch(read.text, /Whole screen/);
  assert.equal(crop.imageUrl, detail);
  assert.deepEqual(mapped, []);
  const label = {
    action: "label",
    effect: "none",
    x: 400,
    y: 250,
    text: "Here",
  };
  await bot.receive(desktopCall(102, label));
  assert.deepEqual(mapped, [
    { frame: full, steps: [{ ...label, x: 360, y: 225 }] },
  ]);
  const [returned, image] = messages.at(-1).result.contentItems;
  assert.match(returned.text, /full screen/i);
  assert.equal(image.imageUrl, full);
  assert.deepEqual(events, []);
  bot.close();
});

test("ChatGPT shows a changed screen again on the first unchanged wait only", async () => {
  const blue = screenshot("blue");
  const red = screenshot("red");
  const wait = { action: "wait", effect: "none" };
  const click = { action: "click", effect: "none", x: 800, y: 200 };
  const frames = [blue, blue, red, red, red, blue, blue, blue];
  const { bot, events } = client(Mock, {
    frame: async () => frames.shift(),
    observe: async () => "frames left " + frames.length,
  });
  await bot.ask("open the next view and wait");
  for (const [id, steps, image] of [
    [1, [wait], null],
    [2, [click], red],
    [3, [wait, wait], red],
    [4, [wait], null],
    [5, [wait], blue],
    [6, [wait, ...tool.params.arguments.steps], null],
    [7, [wait], null],
  ]) {
    await bot.receive(desktopCall(id, ...steps));
    const items = bot.server.messages.at(-1).result.contentItems;
    assert.deepEqual(
      items.slice(1),
      image ? [{ type: "inputImage", imageUrl: image }] : [],
    );
    assert.ok(items[0].text.endsWith("frames left " + (7 - id)));
    if (id === 3) assert.doesNotMatch(items[0].text, /Refer to the last image/);
  }
  assert.deepEqual(
    events.flat().filter((s) => s.action === "click"),
    [click],
  );
  assert.equal(frames.length, 0);
  bot.close();
});

test("ChatGPT drops a pending wait image on Stop and starts the next turn fresh", async () => {
  const late = Promise.withResolvers();
  const red = screenshot("red");
  const frames = [screenshot("blue"), red, late.promise, red, red];
  const { bot } = client(Mock, { frame: async () => frames.shift() });
  const wait = { action: "wait", effect: "none" };
  await bot.ask("open the next view");
  await bot.receive(
    desktopCall(1, { action: "click", effect: "none", x: 800, y: 200 }),
  );
  const pending = bot.receive(desktopCall(2, wait));
  await tick();
  bot.interrupt();
  const count = bot.server.messages.length;
  late.resolve(red);
  await pending;
  assert.equal(bot.server.messages.length, count);
  await bot.ask("watch this view");
  await bot.receive(desktopCall(3, wait));
  assert.equal(bot.server.messages.at(-1).result.contentItems.length, 1);
  bot.close();
});

test("ChatGPT never deduplicates remote URLs or malformed data URLs", async () => {
  for (const url of [
    "https://example.invalid/frame.jpg",
    "data:image/jpeg;base64,",
    "data:image/jpeg;base64,AA=",
    "data:image/png;base64,!!!!",
  ]) {
    const { bot } = client(Mock, { frame: async () => url });
    await bot.ask("mark it");
    await bot.receive(tool);
    assert.equal(
      bot.server.messages.at(-1).result.contentItems[1].imageUrl,
      url,
    );
    bot.close();
  }
});

test("ChatGPT drops interrupted control lookups and blocks overlapping tool calls", async () => {
  for (const postAction of [false, true]) {
    const late = Promise.withResolvers();
    let observations = 0;
    const { bot, events } = client(Mock, {
      frame: async () => screenshot("blue"),
      observe: () =>
        ++observations === (postAction ? 2 : 1) ? late.promise : "",
    });
    if (postAction) await bot.ask("show me");
    const work = postAction ? bot.receive(tool) : bot.ask("show me");
    await tick();
    assert.equal(observations, postAction ? 2 : 1);
    if (postAction) {
      await assert.rejects(bot.receive({ ...tool, id: 2 }), /overlapping/);
      assert.deepEqual(events.filter(Array.isArray), [
        tool.params.arguments.steps,
      ]);
    }
    bot.interrupt();
    const sent = bot.server.messages.length;
    late.resolve("late hint");
    await work;
    assert.equal(bot.server.messages.length, sent);
    await bot.ask("try again");
    assert.equal(bot.server.messages.at(-1).p.input[0].url, screenshot("blue"));
    bot.close();
  }
});

test("no desktop action after interruption", async () => {
  const { bot, events } = client();
  await bot.ask("hello");
  bot.interrupt();
  await bot.receive(tool);
  assert.equal(bot.server.messages.at(-1).result.success, false);
  assert.deepEqual(events, ["frame"]);
});
class VisionOnly extends Mock {
  async request(method, p) {
    const result = await super.request(method, p);
    if (method === "model/list") result.data[0].inputModalities = ["image"];
    return result;
  }
}
class Fast extends Mock {
  async request(method, p) {
    const result = await super.request(method, p);
    if (method === "model/list")
      result.data[0].serviceTiers = [{ id: "priority", name: "Fast" }];
    return result;
  }
}
function withWhisper(recognize, Transport = VisionOnly) {
  const signals = [];
  const { bot, events } = client(Transport, {
    localVoice: true,
    language: "en",
    request: async (url, params) => {
      assert.equal(params.redirect, "error");
      if (url === endpoint("whisper") + "/health")
        return Response.json({ status: "ok" });
      assert.equal(url, endpoint("whisper") + "/inference");
      signals.push(params.signal);
      assert.equal(params.body.get("language"), "en");
      return Response.json({ text: await recognize(signals.length) });
    },
  });
  const push = (n, loud = false) => {
    for (let i = 0; i < n; i++) bot.audio(Buffer.alloc(640, loud ? 20 : 0));
  };
  return { bot, events, signals, push };
}
test("ChatGPT explains unrecognized local speech without sending a turn", async () => {
  const { bot, events, push } = withWhisper(() => "[BLANK_AUDIO]");
  const { translate } = require("../app/i18n");
  bot.tr = (text) => translate("zh-Hans", text);
  await bot.voiceReady();
  push(10, true);
  push(13);
  await tick();
  assert.deepEqual(events, ["Whisper 未能识别指令。请再说一次或输入指令。"]);
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
});

test("ChatGPT reports a local Whisper deadline without starting another request", async () => {
  const { bot, events, signals, push } = withWhisper(() => {
    throw new DOMException("deadline", "TimeoutError");
  });
  await bot.voiceReady();
  bot.tr = (_, { seconds }) => "Whisper: " + seconds;
  push(10, true);
  push(13);
  await tick();
  assert.equal(signals.length, 1);
  assert.deepEqual(events, ["Whisper: 30"]);
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
});

test("a locally transcribed workflow bypasses the model turn", async () => {
  const { bot, events } = withWhisper(() => "List workflows.");
  bot.workflow = async (text) => {
    assert.equal(text, "List workflows");
    return "No saved workflows";
  };
  await bot.ask(null, "data:audio/wav;base64,AA==");
  assert.deepEqual(events, ["No saved workflows"]);
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
});

test("ChatGPT can mark a locally transcribed target without a frame or model turn", async () => {
  const { bot, events } = withWhisper(() => "Point to the Play button.");
  bot.point = async (text) => text === "Point to the Play button";
  await bot.ask(null, "data:audio/wav;base64,AA==");
  assert.deepEqual(events, ["Marked"]);
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
});

test("a vision-only ChatGPT connection can navigate by voice without a screenshot or model turn", async () => {
  const lines = [
    "Scroll down.",
    "A little more.",
    "New tab.",
    "Press the left arrow key.",
    "Press right arrow.",
    "Press the up arrow.",
    "Press down arrow key.",
  ];
  const { bot, events, signals, push } = withWhisper((n) => lines[n - 1]);
  await bot.voiceReady();
  assert.equal(bot.hasAudio, false);
  assert.equal(bot.rate, 16000);
  for (let i = 1; i <= lines.length; i++) {
    push(10, true);
    push(12);
    await tick();
    assert.equal(signals.length, i);
    assert.equal(events.length, 2 * (i - 1));
    push(1);
    await tick();
  }
  assert.deepEqual(events.filter(Array.isArray), [
    [{ action: "scroll", dy: 600 }],
    [{ action: "scroll", dy: 200 }],
    [{ action: "press", text: "primary+t" }],
    [{ action: "press", text: "left" }],
    [{ action: "press", text: "right" }],
    [{ action: "press", text: "up" }],
    [{ action: "press", text: "down" }],
  ]);
  assert(!events.includes("frame"));
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
});
test("an exact screenshot request from Whisper stays on the computer", async () => {
  const { bot, events, push } = withWhisper(() => "Take a screenshot.");
  await bot.voiceReady();
  push(10, true);
  push(59);
  await tick();
  // The speaker might still add “of this panel”.
  assert.deepEqual(events, []);
  push(1);
  await tick();
  assert.deepEqual(events[0], [
    { action: "copy_region", x: 0, y: 0, w: 1000, h: 1000 },
  ]);
  assert(!events.includes("frame"));
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
  bot.close();
});

test("other Whisper commands go to ChatGPT as text with a fresh frame, even on audio-capable models", async () => {
  for (const text of [
    "Click",
    "Type hello",
    "Press enter",
    "Press shift+up",
    "Press the left arrow twice",
    "Scroll down and stop at the map",
    "Take a screenshot of this panel",
    "Take a screenshot and send it",
  ]) {
    const { bot, events, push } = withWhisper(() => text, Mock);
    await bot.voiceReady();
    push(8, true);
    // They may be thinking about the rest, so it waits longer than for a
    // command that can run here.
    push(59);
    await tick();
    assert.deepEqual(events, []);
    push(1);
    await tick();
    assert.deepEqual(events, ["frame"]);
    assert.deepEqual(bot.server.messages.at(-1).p.input, [
      { type: "image", url: "sample" },
      { type: "text", text, text_elements: [] },
    ]);
  }
});
test("a one-second pause inside a spoken instruction keeps both halves together", async () => {
  const { bot, events, push, signals } = withWhisper((n) =>
    n === 1 ? "Type the words" : "Type the words sample text.",
  );
  await bot.voiceReady();
  push(10, true);
  push(50);
  await tick();
  assert.equal(signals.length, 1);
  assert.deepEqual(events, []);
  push(10, true);
  assert(signals[0].aborted);
  push(60);
  await tick();
  const turns = bot.server.messages.filter((m) => m.method === "turn/start");
  assert.deepEqual(events, ["frame"]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].p.input[1].text, "Type the words sample text");
  bot.close();
});

for (const [speed, pause, limit] of [
  ["", 50, 60],
  ["priority", 40, 45],
])
  test(`direct ChatGPT audio (${speed || "standard"}) sends one clip after a pause`, async () => {
    const { bot, events } = client(Fast, { speed });
    await bot.voiceReady();
    const push = (count, sample) => {
      for (let i = 0; i < count; i++) bot.audio(Buffer.alloc(960, sample));
    };
    push(10, 20);
    push(pause, 0);
    await tick();
    assert.deepEqual(events, []);
    push(10, 30);
    push(limit - 1, 0);
    await tick();
    assert.deepEqual(events, []);
    push(1, 0);
    await tick();
    const turns = bot.server.messages.filter((m) => m.method === "turn/start");
    assert.deepEqual(events, ["frame"]);
    assert.equal(turns.length, 1);
    const clip = Buffer.from(turns[0].p.input[1].url.split(",")[1], "base64");
    assert.equal(clip[44], 20);
    assert.equal(clip[44 + (10 + pause) * 960], 30);
    bot.close();
  });

test("ChatGPT drops paused, corrected and stopped Whisper requests", async () => {
  for (const action of ["close", "interrupt"]) {
    for (const quiet of [6, 13]) {
      const late = Promise.withResolvers();
      const { bot, events, push, signals } = withWhisper((n) =>
        n === 1 ? "Open Chrome." : late.promise,
      );
      await bot.voiceReady();
      push(9, true);
      push(10);
      await tick();
      push(6, true);
      push(quiet);
      await tick();
      bot[action]();
      late.resolve("New tab.");
      await tick();
      assert.equal(signals.length, 2);
      assert(signals.every((s) => s.aborted));
      assert.deepEqual(events, []);
      assert(!bot.server.messages.some((m) => m.method === "turn/start"));
    }
  }
});
test("an unavailable local server cannot switch ChatGPT back to uploading microphone audio", async () => {
  const { bot, events } = client(Mock, {
    localVoice: true,
    request: async () => Response.json({}, { status: 503 }),
  });
  await assert.rejects(bot.voiceReady(), /whisper-server/);
  await assert.rejects(
    bot.ask(null, "data:audio/wav;base64,AQ=="),
    /speech recognition failed/,
  );
  assert.deepEqual(events, []);
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
  await bot.ask("What is on my screen?");
  assert.deepEqual(events, ["frame"]);
});
test("ChatGPT gets the launch and shortcut limits before the first call", async () => {
  const { bot } = client();
  await bot.ready;
  const { baseInstructions } = bot.server.messages.find(
    (m) => m.method === "thread/start",
  ).p;
  assert.doesNotMatch(baseInstructions, /otherwise use OS search/i);
  assert.match(baseInstructions, /open only.*listed app/i);
  assert.match(baseInstructions, /modifiers.*alone/i);
  bot.close();
});

for (const [bad, hint] of [
  [{ action: "open", effect: "none", text: "Firefox" }, /listed app/i],
  [{ action: "press", effect: "none", text: "Ctrl" }, /modifiers/i],
]) {
  test(`ChatGPT can replace a rejected first ${bad.action} batch before input`, async () => {
    const { bot, events } = client();
    await bot.ask("Use the visible Firefox icon");
    const click = { action: "click", effect: "none", x: 140, y: 400 };
    await bot.receive(
      desktopCall(
        1,
        { action: "press", effect: "none", text: "tab" },
        { ...bad },
      ),
    );
    assert.deepEqual(events, ["frame"]);
    const { result } = bot.server.messages.at(-1);
    assert.equal(result.success, false);
    assert.match(result.contentItems[0].text, hint);
    await bot.receive(desktopCall(2, click));
    assert.deepEqual(events, ["frame", [click], "frame"]);
  });
}

test("a rejected app and shortcut share one correction, only on the first call", async () => {
  const app = { action: "open", effect: "none", text: "Firefox" };
  const key = { action: "press", effect: "none", text: "alt" };
  const click = { action: "click", effect: "none", x: 110, y: 450 };
  for (const first of [app, click]) {
    const { bot, events } = client();
    await bot.ask("Find Firefox");
    await bot.receive(desktopCall(1, first));
    await assert.rejects(
      bot.receive(desktopCall(2, key)),
      /Unsupported shortcut/,
    );
    assert.deepEqual(
      events,
      first === click ? ["frame", [click], "frame"] : ["frame"],
    );
  }
  const { bot, events } = client();
  await bot.ask("Find Firefox");
  await bot.receive(desktopCall(1, key));
  await assert.rejects(
    bot.receive(desktopCall(2, { action: "copy_region", effect: "none" })),
    /Invalid position/,
  );
  assert.deepEqual(events, ["frame"]);
});

test("a corrected launch cannot survive Stop or repeat a failed action", async () => {
  const { bot, events } = client();
  await bot.ask("Open the visible app");
  await bot.receive(
    desktopCall(1, { action: "open", effect: "none", text: "Firefox" }),
  );
  bot.interrupt();
  await bot.receive(
    desktopCall(2, { action: "click", effect: "none", x: 110, y: 450 }),
  );
  assert.deepEqual(events, ["frame"]);

  let calls = 0;
  const failing = client(Mock, {
    act() {
      calls++;
      throw Error("Unsupported shortcut");
    },
  }).bot;
  await failing.ask("Go down");
  await assert.rejects(
    failing.receive(
      desktopCall(1, { action: "press", effect: "none", text: "down" }),
    ),
    /Unsupported shortcut/,
  );
  assert.equal(calls, 1);
  assert.equal(failing.server.messages.at(-1).method, "turn/start");
});

test("a later oversized call preserves the first successful shortcut", async () => {
  const { bot, events } = client();
  const down = { action: "press", effect: "none", text: "down" };
  await bot.ask("Go down and mark the icon");
  await bot.receive(desktopCall(1, down));
  await bot.receive(
    desktopCall(2, ...Array(8).fill(down), {
      action: "press",
      effect: "none",
      text: "win",
    }),
  );
  const { result } = bot.server.messages.at(-1);
  assert.match(
    result.contentItems[0].text,
    /this call.*Do not repeat earlier actions/,
  );
  const label = {
    action: "label",
    effect: "none",
    x: 110,
    y: 450,
    text: "Here",
  };
  await bot.receive(desktopCall(3, label));
  assert.deepEqual(events, ["frame", [down], "frame", [label], "frame"]);
});

test("a correction needs a new call ID and a current target", async () => {
  for (const id of [1, 2]) {
    const { bot, events } = client(Mock, {
      bind: () => () => {
        throw Error("The target changed");
      },
    });
    await bot.ask("Open the visible app");
    await bot.receive(
      desktopCall(1, { action: "open", effect: "none", text: "Firefox" }),
    );
    await assert.rejects(
      bot.receive(
        desktopCall(id, { action: "click", effect: "none", x: 110, y: 450 }),
      ),
      id === 1 ? /Duplicate/ : /target changed/,
    );
    assert.deepEqual(events, ["frame"]);
  }
});

test("ChatGPT must specify the image region before anything can be copied", async () => {
  const region = {
    action: "copy_region",
    effect: "none",
    x: 30,
    y: 40,
    w: 200,
    h: 150,
  };
  for (const fields of [{}, { w: 200 }, { x: 30, y: 40, h: 150 }]) {
    const { bot, events } = client();
    await bot.ask("Copy just the diagram");
    const incomplete = { action: "copy_region", effect: "none", ...fields };
    await bot.receive(
      desktopCall(
        1,
        { action: "press", effect: "none", text: "tab" },
        incomplete,
      ),
    );
    assert.deepEqual(events, ["frame"]);
    const { id, result } = bot.server.messages.at(-1);
    assert.equal(id, 1);
    assert.equal(result.success, false);
    assert.match(result.contentItems[0].text, /copy_region.*x, y, w.*h/);
    assert.deepEqual(incomplete, {
      action: "copy_region",
      effect: "none",
      ...fields,
    });
    await bot.receive(desktopCall(2, region));
    assert.deepEqual(events, ["frame", [region], "frame"]);
    await assert.rejects(
      bot.receive(desktopCall(3, incomplete)),
      /Invalid (position|region)/,
    );
    assert.deepEqual(events, ["frame", [region], "frame"]);
  }
});
test("an out-of-range ChatGPT click can be corrected before dispatch only", async () => {
  const { bot, events } = client();
  const bad = { action: "click", effect: "none", x: 1250, y: 615 };
  const fixed = { action: "click", effect: "none", x: 475, y: 380 };
  await bot.ask("Use the Copy button");
  await bot.receive(desktopCall(1, bad));
  const { result } = bot.server.messages.at(-1);
  assert.equal(result.success, false);
  assert.match(result.contentItems[0].text, /0 to 1000/);
  assert.equal(bad.x, 1250);
  assert.deepEqual(events, ["frame"]);
  await bot.receive(desktopCall(2, fixed));
  assert.deepEqual(events, ["frame", [fixed], "frame"]);
  await assert.rejects(bot.receive(desktopCall(3, bad)), /Invalid position/);

  let dispatched = 0;
  const failing = client(Mock, {
    act: async () => {
      dispatched++;
      throw Error("Invalid position");
    },
  }).bot;
  await failing.ask("Use the Copy button");
  await assert.rejects(
    failing.receive(desktopCall(1, fixed)),
    /Invalid position/,
  );
  assert.equal(dispatched, 1);
  assert.equal(failing.server.messages.at(-1).method, "turn/start");
});
test("a failed correction keeps overlapping ChatGPT actions blocked", async () => {
  const { bot, events } = client();
  const incomplete = { action: "copy_region", effect: "none" };
  await bot.ask("Copy the image");
  await bot.receive(desktopCall(1, incomplete));
  // More than one event can arrive before the caller handles the failure.
  const failed = bot.receive(desktopCall(2, incomplete));
  const overlap = bot.receive(
    desktopCall(3, { action: "click", effect: "none", x: 10, y: 10 }),
  );
  await assert.rejects(failed, /Invalid position/);
  await assert.rejects(overlap, /overlapping/);
  assert.deepEqual(events, ["frame"]);
});
test("a corrected text copy leaves earlier steps alone", async () => {
  const { bot, events } = client();
  const select = { action: "press", effect: "none", text: "primary+a" };
  const copy = { action: "press", effect: "none", text: "primary+c" };
  await bot.ask("Select the sample text and copy it");
  await bot.receive(desktopCall(1, select));
  await bot.receive(desktopCall(2, { action: "copy_region", effect: "none" }));
  const { result } = bot.server.messages.at(-1);
  assert.equal(result.success, false);
  assert.match(
    result.contentItems[0].text,
    /this call.*earlier actions.*copy text/,
  );
  await bot.receive(desktopCall(3, copy));
  assert.deepEqual(events, ["frame", [select], "frame", [copy], "frame"]);
});
test("a rejected ChatGPT copy cannot survive Stop or finish silently as Done", async () => {
  const { bot, events } = client();
  await bot.ask("Copy the image");
  await bot.receive(desktopCall(1, { action: "copy_region", effect: "none" }));
  bot.interrupt();
  await bot.receive(
    desktopCall(2, {
      action: "copy_region",
      effect: "none",
      x: 1,
      y: 1,
      w: 30,
      h: 30,
    }),
  );
  assert.deepEqual(events, ["frame"]);
  await bot.ask("Copy the image");
  await bot.receive(desktopCall(3, { action: "copy_region", effect: "none" }));
  await assert.rejects(
    bot.receive({
      method: "turn/completed",
      params: { threadId: "test", turn: { id: "turn", status: "completed" } },
    }),
    /Invalid position/,
  );
  assert.deepEqual(events, ["frame", "frame"]);
});
test("a script that calls desktop passes the whole result on to ChatGPT", async () => {
  const { bot } = client();
  await bot.ask("play");
  const { p } = bot.server.messages.find((m) => m.method === "thread/start");
  const [, script] = /exactly like this: (.+;)$/m.exec(p.baseInstructions);
  // Codex joins the parts of a result with line breaks before a script gets it.
  const picture = "data:image/jpeg;base64,YWJj";
  const shown = [];
  const run = Object.getPrototypeOf(async () => {}).constructor;
  await new run("tools", "text", "image", script.replace("…", ""))(
    { desktop: async () => "Executed\nA close-up.\n" + picture },
    (text) => shown.push(["text", text]),
    (url) => shown.push(["image", url]),
  );
  assert.deepEqual(shown, [
    ["text", "Executed"],
    ["text", "A close-up."],
    ["image", picture],
  ]);
});
test("ChatGPT can add a missing effect once, and nothing runs before that", async () => {
  const { bot, events } = client();
  await bot.ask("show me the button");
  const box = { action: "box", x: 10, y: 10, w: 50, h: 50, text: "Here" };
  const call = (id, steps) => ({
    ...tool,
    id,
    params: { ...tool.params, arguments: { steps } },
  });
  await bot.receive(call(1, [box]));
  assert.deepEqual(events, ["frame"]);
  const { result } = bot.server.messages.at(-1);
  assert.equal(result.success, false);
  assert.match(
    result.contentItems[0].text,
    /Nothing ran.+every step an effect/,
  );
  await bot.receive(call(2, [{ ...box, effect: "none" }]));
  assert.deepEqual(events, ["frame", [{ ...box, effect: "none" }], "frame"]);
  await assert.rejects(bot.receive(call(3, [box])), /invalid response/);
});
test("ChatGPT can correct an oversized batch once before any actions run", async () => {
  const { bot, events } = client();
  await bot.ask("play");
  const moves = Array.from({ length: 8 }, () => ({
    action: "press",
    text: "down",
    effect: "none",
  }));
  const oversized = {
    ...tool,
    params: {
      ...tool.params,
      arguments: {
        steps: [...moves, { action: "wait", effect: "none", seconds: 0.3 }],
      },
    },
  };
  await bot.receive(oversized);
  assert.deepEqual(events, ["frame"]);
  const { id, result } = bot.server.messages.at(-1);
  assert.equal(id, oversized.id);
  assert.equal(result.success, false);
  assert.match(
    result.contentItems[0].text,
    /at most 8 actions including waits/,
  );
  await bot.receive({
    ...tool,
    id: 2,
    params: { ...tool.params, arguments: { steps: moves } },
  });
  assert.deepEqual(events, ["frame", moves, "frame"]);
  await assert.rejects(bot.receive({ ...oversized, id: 3 }), /Expected 1–8/);
  assert.deepEqual(events, ["frame", moves, "frame"]);
});
test("local speech segmentation rejects short noises and sends a WAV after pause", () => {
  const clips = [];
  let starts = 0;
  const speech = new Speech(
    () => starts++,
    (url) => clips.push(Buffer.from(url.split(",")[1], "base64")),
  );
  const quiet = Buffer.alloc(960);
  const loud = Buffer.alloc(960, 20);
  speech.push(loud);
  for (let i = 0; i < 30; i++) speech.push(quiet);
  assert.equal(starts, 0);
  for (let i = 0; i < 10; i++) speech.push(loud);
  for (let i = 0; i < 60; i++) speech.push(quiet);
  assert.equal(starts, 1);
  assert.equal(clips.length, 1);
  assert.equal(clips[0].toString("ascii", 0, 4), "RIFF");
  assert.equal(clips[0].readUInt32LE(24), 24000);
  assert.equal(clips[0].readUInt32LE(40), clips[0].length - 44);
});
test("Fast requires an advertised tier and explicit selection", async () => {
  for (const [transport, speed, expected] of [
    [Fast, "priority", "priority"],
    [Mock, "priority", undefined],
    [Fast, "", undefined],
  ]) {
    const { bot } = client(transport, { speed });
    await bot.ask("test");
    assert.equal(bot.server.messages.at(-1).p.serviceTierForTurn, expected);
    assert.equal(bot.speech.pauseBlocks, expected ? 45 : 60);
  }
});

test("ChatGPT routes numbered Whisper commands locally", async () => {
  const { bot, events } = withWhisper(() => "Show numbers.");
  bot.numbers = async (text) => "Local: " + text;
  await bot.ask(null, "data:audio/wav;base64,AA==");
  assert.deepEqual(events, ["Local: Show numbers"]);
  assert(!bot.server.messages.some((m) => m.method === "turn/start"));
});
