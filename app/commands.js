const { quickCommand, withoutTrailingPunctuation } = require("./languages");
const { shortcut } = require("./shortcuts");
const { windowsApps } = require("./windows-apps");
const folders = ["desktop", "downloads", "documents", "pictures", "videos"];
const programs = {
  calendar: ["Calendar", "outlookcal:"],
  mail: ["Mail", "mailto:"],
  calculator: ["Calculator", "calc.exe"],
  notes: ["Notes", "notepad.exe"],
  files: ["Finder", "explorer.exe"],
  browser: ["Safari", "https://www.google.com"],
  settings: ["System Settings", "ms-settings:"],
  music: ["Music", "spotify:"],
  camera: ["Photo Booth", "microsoft.windows.camera:"],
  spotify: ["Spotify", "spotify:"],
  chrome: ["Google Chrome"],
  slack: ["Slack", "slack:"],
  textedit: ["TextEdit", "notepad.exe"],
  notepad: ["TextEdit", "notepad.exe"],
};
const appNames = [...Object.keys(programs), ...folders];
if (process.platform === "win32")
  for (const name of windowsApps)
    if (!appNames.includes(name)) appNames.push(name);
// Names models often use for the same programs.
const aliases = {
  safari: "browser",
  "web browser": "browser",
  "default browser": "browser",
  "google chrome": "chrome",
  "microsoft edge": "edge",
  "microsoft word": "word",
  "microsoft excel": "excel",
  "microsoft teams": "teams",
  "visual studio code": "vscode",
  "vs code": "vscode",
  finder: "files",
  "file explorer": "files",
  "system settings": "settings",
  "system preferences": "settings",
  "photo booth": "camera",
  "apple music": "music",
};
// "Chrome", "Google Chrome.app" and "Safari" mean listed programs.
function appName(text) {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.app$/, "");
  return Object.hasOwn(aliases, name) ? aliases[name] : name;
}
// Keep the initial instructions and first-call correction in sync.
const openHint =
  "Use open only for listed app and folder names. It cannot search. For an unlisted app, use a clearly identified icon on the current screen or explain the limitation. Never substitute a different app.";
const shortcutHint =
  "Use press for one key or chord such as down, enter, primary+l or primary+c. Modifiers (primary for Cmd or Ctrl, ctrl, alt, shift, meta) cannot be pressed alone" +
  (process.platform === "win32"
    ? ", except meta, which opens the Windows Start menu."
    : ".");

// Every desktop driver accepts these chords.
const chordPattern =
  "(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)";
const chordOnly = new RegExp("^" + chordPattern + "$", "i");
// On Windows the Windows key alone opens Start. Only that driver sends it.
const windowsKey = (text, platform = process.platform) =>
  platform === "win32" && text === "meta";
const pressable = (text) => chordOnly.test(text) || windowsKey(text);
// Models and people spell the same keys many ways. Map every alias onto a
// canonical chord the drivers and chordPattern already accept.
const aliasKeys = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  os: "meta",
  gui: "meta",
  option: "alt",
  opt: "alt",
  return: "enter",
  cr: "enter",
  esc: "escape",
  del: "delete",
  bs: "backspace",
  spacebar: "space",
  "space bar": "space",
  arrowup: "up",
  arrow_up: "up",
  "arrow up": "up",
  arrowdown: "down",
  arrow_down: "down",
  "arrow down": "down",
  arrowleft: "left",
  arrow_left: "left",
  "arrow left": "left",
  arrowright: "right",
  arrow_right: "right",
  "arrow right": "right",
  pgup: "pageup",
  page_up: "pageup",
  "page up": "pageup",
  prior: "pageup",
  pgdn: "pagedown",
  page_down: "pagedown",
  "page down": "pagedown",
  next: "pagedown",
  equal: "=",
  equals: "=",
  minus: "-",
  dash: "-",
  hyphen: "-",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  forwardslash: "/",
  bracketleft: "[",
  leftbracket: "[",
  bracketright: "]",
  rightbracket: "]",
};
// Empty components stay in the result so chordOnly and the drivers reject
// "+delete", "ctrl++a" and "ctrl+enter+" instead of dropping them. A literal
// plus stays unsupported: unshifted "=" types "=" on a US layout.
function normalizeShortcut(value) {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*\+\s*/g, "+")
    .split("+")
    .map((part) => (Object.hasOwn(aliasKeys, part) ? aliasKeys[part] : part))
    .join("+");
}

// Workflows also accept these prefixes but their values are case-sensitive.
function withoutCommandPrefix(input) {
  return input
    .replace(/^(?:hey,?\s+)?open\s*sky,?\s+/i, "")
    .replace(/^(?:please,?\s+)?(?:can|could)\s+you\s+/i, "")
    .replace(/^please,?\s+/i, "");
}
function spoken(input) {
  const text = withoutTrailingPunctuation(input.trim().toLowerCase())
    .trim()
    .replace(/\s+/g, " ");
  return withoutCommandPrefix(text).replace(/,? please$/, "");
}
function cleanTranscript(input, language) {
  const line = input.trim();
  // A literal period can be the key in an otherwise complete shortcut.
  if (/[+\s]\.$/.test(line)) {
    const step = local(line, language);
    if (step?.action === "press" && step.text.endsWith(".")) return line;
  }
  const cleaned = line.replace(/[.!?。]+$/u, "").trimEnd();
  // Dropping the entire input in "run workflow note with ..." would
  // turn the argument marker into part of a different name, "note-with".
  if (
    /\swith$/i.test(cleaned) &&
    /^run\s+workflow\s+/i.test(withoutCommandPrefix(cleaned))
  )
    return line;
  return cleaned;
}
const chineseCommands = (language = "auto") =>
  ["auto", "zh", "zh-Hans", "zh-Hant"].includes(language);
const arrows = { 左: "left", 右: "right", 上: "up", 下: "down" };

function local(input, language, platform = process.platform) {
  const typed = /^type ([\s\S]+)$/i.exec(input.trimStart());
  if (typed && typed[1].trim()) return { action: "type", text: typed[1] };
  const label = /^label ([\s\S]+)$/i.exec(input.trim());
  if (label) return { action: "label", text: label[1], x: 500, y: 400 };
  if (chineseCommands(language)) {
    if (
      /^(?:打开|打開|开启|開啟) *(?:Google +)?Chrome[。！.!]?$/i.test(
        input.trim(),
      )
    )
      return { action: "open", text: "chrome" };
    const arrow = /^按下?向([左右上下])[键鍵][。！.!]?$/.exec(input.trim());
    if (arrow) return { action: "press", text: arrows[arrow[1]] };
  }
  const text = spoken(input);
  // "Open up Safari", "open the calculator app" and "open my pictures folder".
  const open =
    /^open (?:up )?(?:(?:my|the) )?([a-z ]+?)(?: (app|folder))?$/.exec(text);
  if (open) {
    const name = appName(open[1]);
    const kind = open[2];
    if (
      (kind !== "app" && folders.includes(name)) ||
      (kind !== "folder" &&
        (Object.hasOwn(programs, name) ||
          (platform === "win32" && windowsApps.includes(name))))
    )
      return { action: "open", text: name };
  }
  const step = shortcut(text, platform);
  if (step) return step;
  // Keep punctuation keys (press primary+.) intact and accept key aliases.
  // Normalize and validate each candidate in order: the raw text, then
  // prefixes stripped with the literal period kept, then the spoken form.
  // An invalid candidate falls through, so negations and added actions that
  // merely contain "press ..." stay rejected.
  const key = /^press ([\s\S]+)$/i;
  const spaced = input.trim().replace(/\s+/g, " ");
  for (const candidate of [input.trim(), withoutCommandPrefix(spaced), text]) {
    const chord = key.exec(candidate);
    if (!chord) continue;
    // Speech often omits the plus signs. Only split leading modifiers,
    // leaving names like "page down" and the model's grammar intact.
    let press = normalizeShortcut(chord[1]);
    if (!press.includes("+") && press.includes(" ")) {
      const words = press.split(" ");
      const modifiers = [];
      while (modifiers.length < 4 && words.length > 1) {
        const key = normalizeShortcut(words[0]);
        if (!/^(primary|ctrl|alt|shift|meta)$/.test(key)) break;
        modifiers.push(key);
        words.shift();
      }
      press = [...modifiers, normalizeShortcut(words.join(" "))].join("+");
    }
    if (pressable(press)) return { action: "press", text: press };
  }
  if (text === "click") return { action: "click" };
  const record = /^record (\d+)(?: seconds?)?$/.exec(text);
  if (record) return { action: "record", seconds: +record[1] };
  return quickCommand(input, language);
}

// Exact navigation commands can run locally after a short pause.
function navigation(step) {
  return (
    step?.action === "scroll" ||
    step?.action === "open" ||
    (step?.action === "press" &&
      /^(?:primary\+[0-9tfl=-]|ctrl\+(?:shift\+)?tab|pageup|pagedown|left|right|up|down)$/.test(
        step.text,
      ))
  );
}

// Resolve a short follow-up only after a successful local scroll. Never infer
// clicks, target coordinates, or a direction from a model's previous actions.
class LocalCommands {
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  reset() {
    this.previous = null;
  }
  match(input, language) {
    const step = this.peek(input, language);
    this.reset();
    return step;
  }
  // The same answer, without using up the follow-up.
  peek(input, language = "auto") {
    const { previous } = this;
    if (
      previous &&
      this.now() - previous.at < 15000 &&
      (/^(?:a little more|a bit more|scroll a little more)$/.test(
        spoken(input),
      ) ||
        (chineseCommands(language) &&
          /^(?:再滚动一点|再滾動一點|再捲動一點)[。！？.!?]?$/.test(
            input.trim(),
          )))
    )
      return { action: "scroll", dy: previous.direction * 200 };
    return local(input, language);
  }
  completed(step) {
    if (step.action === "scroll" && step.dy)
      this.previous = { at: this.now(), direction: Math.sign(step.dy) };
  }
}
const actions = [
  "open",
  "move",
  "click",
  "double_click",
  "right_click",
  "scroll",
  "press",
  "type",
  "label",
  "box",
  "line",
  "copy_region",
  "record",
  "wait",
];
const { effects } = require("./controls/cost");
const number = { type: "number", minimum: 0, maximum: 1000 };
const maxSteps = 8;
const tool = {
  type: "function",
  name: "desktop",
  description: `Perform 1–${maxSteps} ordered actions per call, including waits. All positions and dimensions use 0 to 1000 on each axis. For copy_region give x, y, w and h of the requested image. To copy text, use the app's Copy command. Inspect the new screen before the next batch.`,
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: maxSteps,
        items: {
          type: "object",
          required: ["action", "effect"],
          properties: {
            action: { type: "string", enum: actions },
            x: number,
            y: number,
            w: number,
            h: number,
            text: {
              type: "string",
              description:
                "Literal typing, label, shortcut or app name. " +
                (process.platform === "win32"
                  ? "On Windows, press meta alone opens the Start menu; inspect it before typing. "
                  : "") +
                "App names: " +
                appNames.join(", "),
            },
            dy: {
              type: "integer",
              minimum: -3000,
              maximum: 3000,
              description:
                "Scroll by an integer from -3000 to 3000. Positive scrolls down.",
            },
            seconds: {
              type: "number",
              description: "Recording length, 1–15 seconds",
            },
            effect: {
              type: "string",
              enum: effects,
              description:
                "What this step itself causes. pay: buys, books or orders. delete: removes anything. send: sends, posts, publishes or shares. move: moves or renames files. run: runs a command. agree: accepts terms, installs or grants access. Otherwise none. Opensky asks the person first.",
            },
          },
        },
      },
    },
  },
};
// Only these validation errors may request a new plan before dispatch.
// A view boundary or driver failure must never request another click.
class InvalidPosition extends Error {}
class InvalidStepCount extends Error {}
class InvalidEffect extends Error {}
class UnsupportedCommand extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

// Only a client with the person's permission and a one-use observation can
// resolve a reference. Raw references must never reach the input executor.
const supportsReferences = (client) =>
  client?.controlRefs === true &&
  typeof client.observe === "function" &&
  typeof client.bind === "function";
const usesReference = (s) =>
  s?.action === "click_control" || (s != null && Object.hasOwn(s, "ref"));
function referenceStep(steps) {
  // A misplaced reference isn't an ordinary batch-size mistake. It must
  // never trigger the provider's automatic correction of malformed lists.
  if (usesReference(steps)) throw Error("Unsupported action");
  if (!Array.isArray(steps) || !steps.some(usesReference)) return null;
  const [step] = steps;
  if (
    steps.length !== 1 ||
    step?.action !== "click_control" ||
    typeof step.ref !== "string" ||
    !/^c[0-9a-f]{12}-[1-9][0-9]?$/.test(step.ref) ||
    !effects.includes(step.effect) ||
    Object.keys(step).some((k) => !["action", "ref", "effect"].includes(k))
  )
    throw Error("Unsupported action");
  return step;
}
function modelSteps(steps, client, binding) {
  if (!referenceStep(steps)) return validateModel(steps);
  if (!supportsReferences(client) || typeof binding !== "function")
    throw Error("Unsupported action");
  return steps;
}
function modelTool(client, zoomInstructions = "") {
  const refs = supportsReferences(client);
  if (!refs && !zoomInstructions) return tool;
  const { steps } = tool.parameters.properties;
  const { action } = steps.items.properties;
  const properties = {
    ...steps.items.properties,
    action: { ...action, enum: [...action.enum] },
  };
  if (zoomInstructions) properties.action.enum.push("zoom");
  if (refs) {
    properties.action.enum.push("click_control");
    properties.ref = {
      type: "string",
      description:
        "Only for click_control. Copy the exact ref from the latest full view. Use that step alone with effect and no coordinates.",
    };
  }
  return {
    ...tool,
    description: tool.description + zoomInstructions,
    parameters: {
      ...tool.parameters,
      properties: {
        steps: { ...steps, items: { ...steps.items, properties } },
      },
    },
  };
}
function validate(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps)
    throw new InvalidStepCount(`Expected 1–${maxSteps} actions`);
  for (const s of steps) {
    if (!s || usesReference(s) || !actions.includes(s.action))
      throw Error("Unsupported action");
    const { action: a, x, y, w, h } = s;
    if (
      ["open", "type", "press", "label"].includes(a) &&
      (typeof s.text !== "string" || !s.text || s.text.length > 5000)
    )
      throw Error("Invalid text");
    if (a === "open") {
      const name = appName(s.text);
      if (!appNames.includes(name))
        throw new UnsupportedCommand("Unsupported app", openHint);
      s.text = name;
    }
    if (a === "press") {
      s.text = normalizeShortcut(s.text);
      if (!pressable(s.text))
        throw new UnsupportedCommand("Unsupported shortcut", shortcutHint);
    }
    if (a === "scroll" && (!Number.isInteger(s.dy) || Math.abs(s.dy) > 3000))
      throw Error("Invalid scroll amount");
    if (
      a === "record" &&
      (!Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 15)
    )
      throw Error("Record 1–15 seconds");
    if (
      ["move", "label", "line", "box", "copy_region"].includes(a) ||
      x != null ||
      y != null
    ) {
      if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000))
        throw new InvalidPosition("Invalid position");
    }
    if (
      ["box", "line", "copy_region"].includes(a) &&
      (![w, h].every((n) => Number.isFinite(n) && n > 0) ||
        x + w > 1000 ||
        y + h > 1000)
    ) {
      if (a === "copy_region" && (w == null || h == null))
        throw new InvalidPosition("Invalid region");
      throw Error("Invalid region");
    }
  }
  return steps;
}
// Only model tool calls must declare an effect. Opensky's own commands
// are checked locally without a model supplying their consequences.
function validateModel(steps) {
  validate(steps);
  if (steps.some((step) => !effects.includes(step.effect)))
    throw new InvalidEffect("The model sent an invalid response.");
  return steps;
}
module.exports = {
  chineseCommands,
  cleanTranscript,
  spoken,
  withoutCommandPrefix,
  local,
  navigation,
  normalizeShortcut,
  LocalCommands,
  programs,
  folders,
  InvalidPosition,
  InvalidStepCount,
  InvalidEffect,
  UnsupportedCommand,
  openHint,
  shortcutHint,
  windowsKey,
  supportsReferences,
  usesReference,
  referenceStep,
  modelSteps,
  modelTool,
  validate,
  validateModel,
  tool,
  maxSteps,
};
