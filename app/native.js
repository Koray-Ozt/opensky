// Bind once. No shell or helper process on the input path.
const ffi = require("koffi");
const {
  windowsKeys,
  windowsKeyboard,
  windowsTyping,
  windowsClick,
  countPresses,
  countStrokes,
  waitForApprovalRelease,
  waitForEnterRelease,
} = require("./input-guard");
const { normalizeShortcut } = require("./commands");
const mac = process.platform === "darwin";
const keys = {
  enter: [36, 13],
  tab: [48, 9],
  space: [49, 32],
  escape: [53, 27],
  backspace: [51, 8],
  delete: [117, 46],
  left: [123, 37],
  right: [124, 39],
  down: [125, 40],
  up: [126, 38],
  home: [115, 36],
  end: [119, 35],
  pageup: [116, 33],
  pagedown: [121, 34],
  primary: [55, 17],
  ctrl: [59, 17],
  shift: [56, 16],
  alt: [58, 18],
  meta: [55, 91],
  "-": [27, 189],
  "=": [24, 187],
  ",": [43, 188],
  ".": [47, 190],
  "/": [44, 191],
  "[": [33, 219],
  "]": [30, 221],
};
[
  0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32,
  9, 13, 7, 16, 6,
].forEach((code, i) => (keys[String.fromCharCode(97 + i)] = [code, 65 + i]));
[29, 18, 19, 20, 21, 23, 22, 26, 28, 25].forEach(
  (code, i) => (keys[i] = [code, 48 + i]),
);

function quartz() {
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const point = ffi.struct("SkyPoint", { x: "double", y: "double" });
  const mouse = lib.func("CGEventCreateMouseEvent", "void *", [
    "void *",
    "int",
    point,
    "int",
  ]);
  const wheel = lib.func(
    "void *CGEventCreateScrollWheelEvent(void *, int, uint32_t, ...)",
  );
  const keyboard = lib.func(
    "void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)",
  );
  const unicode = lib.func(
    "void CGEventKeyboardSetUnicodeString(void *, unsigned long, const void *)",
  );
  const flags = lib.func("void CGEventSetFlags(void *, uint64_t)");
  const field = lib.func(
    "void CGEventSetIntegerValueField(void *, int, int64_t)",
  );
  const post = lib.func("void CGEventPost(int, void *)");
  const release = lib.func("void CFRelease(void *)");
  const idle = lib.func(
    "double CGEventSourceSecondsSinceLastEventType(int, uint32_t)",
  );
  const held = lib.func("bool CGEventSourceButtonState(int, uint32_t)");
  const counter = lib.func(
    "uint32_t CGEventSourceCounterForEventType(int, uint32_t)",
  );
  const emit = (e, place = 0) => {
    post(place, e);
    release(e);
  };
  return {
    typing: () => idle(1, 10) < 0.032,
    pressing: () => [0, 1, 2].some((button) => held(1, button)),
    // How often a mouse button has gone down. Only the difference means something.
    clicks: () => [1, 3, 25].reduce((sum, type) => sum + counter(1, type), 0),
    // The same for keys. What Opensky types isn't in here.
    strokes: () => counter(1, 10),
    move: (p) => emit(mouse(null, 5, p, 0)),
    click(p, button, count) {
      const right = button === "right";
      for (let i = 1; i <= count; i++)
        for (const type of right ? [3, 4] : [1, 2]) {
          const e = mouse(null, type, p, +right);
          field(e, 1, i);
          emit(e);
        }
    },
    scroll: (dy) => emit(wheel(null, 0, 1, "int", -dy)),
    key(code, down, mask) {
      const e = keyboard(null, code, down);
      flags(e, mask);
      emit(e);
    },
    // Takes the key events that macText prepares. They enter after the hardware
    // (1), or `typing` above would take them for the person's own keys.
    type(events) {
      for (const text of events) {
        for (const down of [true, false]) {
          const e = keyboard(null, 0, down);
          flags(e, 0);
          unicode(e, text.length, Buffer.from(text, "utf16le"));
          emit(e, 1);
        }
      }
    },
  };
}
function windows() {
  const lib = ffi.load("user32.dll");
  const move = lib.func("int SetCursorPos(int, int)");
  const getCursor = lib.func("int GetCursorPos(void *)");
  const monitor = lib.func("void *MonitorFromRect(const void *, uint32_t)");
  const info = lib.func("int GetMonitorInfoW(void *, void *)");
  const mouse = lib.func(
    "void mouse_event(uint32_t, uint32_t, uint32_t, uint32_t, uintptr_t)",
  );
  const send = lib.func("uint32_t SendInput(uint32_t, const void *, int)");
  const active = lib.func("void *GetForegroundWindow()");
  const focus = lib.func("int SetForegroundWindow(void *)");
  const highest = lib.func("void *GetTopWindow(void *)");
  const below = lib.func("void *GetWindow(void *, uint32_t)");
  const long = lib.func("int32_t GetWindowLongW(void *, int)");
  const owner = lib.func("uint32_t GetWindowThreadProcessId(void *, void *)");
  const visible = lib.func("int IsWindowVisible(void *)");
  const minimized = lib.func("int IsIconic(void *)");
  const classOf = lib.func("int GetClassNameW(void *, void *, int)");
  const keyboard = windowsKeyboard(lib.func("int16_t GetAsyncKeyState(int)"));
  const held = countPresses(keyboard);
  const strokes = countStrokes(held);
  const metric = lib.func("int GetSystemMetrics(int)");
  const clip = lib.func("int ClipCursor(const void *)");
  const outer = lib.func("int GetWindowRect(void *, void *)");
  const attribute = ffi
    .load("dwmapi.dll")
    .func("int DwmGetWindowAttribute(void *, uint32_t, void *, uint32_t)");
  // Start and Search never close. Windows only stops drawing them.
  const cloaked = (window) => {
    const value = Buffer.alloc(4);
    return (
      !!window &&
      !attribute(window, 14 /* CLOAKED */, value, 4) &&
      value.readUInt32LE() > 0
    );
  };
  // Somebody can still go back to this window.
  const standing = (window) =>
    !!window && !!visible(window) && !minimized(window) && !cloaked(window);
  let pinned = false;
  const affinity = lib.func(
    "int GetWindowDisplayAffinity(void *, _Out_ uint32_t *)",
  );
  const device = lib.func(
    "int EnumDisplayDevicesW(const void *, uint32_t, void *, uint32_t)",
  );
  const className = (window) => {
    const name = Buffer.alloc(128);
    return name.toString("utf16le", 0, classOf(window, name, 64) * 2);
  };
  const rectangle = (buffer, at = 0) => {
    const [left, top, right, bottom] = [0, 4, 8, 12].map((n) =>
      buffer.readInt32LE(at + n),
    );
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  function monitorInfo({ x, y, width, height }, extended = false) {
    const rect = Buffer.alloc(16);
    [x, y, x + width, y + height].forEach((n, i) =>
      rect.writeInt32LE(n, 4 * i),
    );
    const handle = monitor(rect, 0); // No nearest-monitor fallback.
    const data = Buffer.alloc(extended ? 104 : 40); // MONITORINFOEXW or MONITORINFO
    data.writeUInt32LE(data.length);
    if (handle && info(handle, data)) return data;
  }
  // Page Up through the arrows and Delete share scan codes with the keypad.
  // Without the extended flag, Num Lock makes Windows release Shift around them.
  // The left Windows key (91) is extended too.
  const extended = new Set([33, 34, 35, 36, 37, 38, 39, 40, 46, 91]);
  // Browser apps use these extended scan codes to identify the arrow keys.
  const arrows = { 37: 0x4b, 38: 0x48, 39: 0x4d, 40: 0x50, 91: 0x5b };
  function key(code, down, unicode = false) {
    const b = Buffer.alloc(40);
    b.writeUInt32LE(1);
    b.writeUInt16LE(unicode ? 0 : code, 8);
    b.writeUInt16LE(unicode ? code : (arrows[code] ?? 0), 10);
    b.writeUInt32LE(
      (unicode ? 4 : extended.has(code) ? 1 : 0) | (down ? 0 : 2),
      12,
    );
    if (!send(1, b, 40)) throw Error("Windows blocked input to this window.");
  }
  return {
    active,
    focus,
    // The taskbar has the keyboard for a moment while it moves between apps.
    // The icons that don't fit on it open in a window of their own.
    passing: (window) =>
      /^(?:Shell_(?:Secondary)?TrayWnd|NotifyIconOverflowWindow|TopLevelWindowForOverflowXamlIsland)$/.test(
        className(window),
      ),
    standing,
    cloaked,
    // The app window people see on top, which is the one they used last. Null
    // without one. The taskbar, Start and floating tools don't count.
    latest() {
      let window = highest(null);
      for (let i = 0; window && i < 1000; i++, window = below(window, 2)) {
        if (!standing(window)) continue;
        // Topmost, tool window, or one that never takes the keyboard.
        if (long(window, -20) & (8 | 0x80 | 0x08000000)) continue;
        if (
          /^(?:Progman|WorkerW|Windows\.UI\.Core\.CoreWindow)$/.test(
            className(window),
          )
        )
          continue;
        const pid = Buffer.alloc(4);
        owner(window, pid);
        if (pid.readUInt32LE() !== process.pid) return window;
      }
      return null;
    },
    // The empty desktop. It covers every display.
    desktop: (window) =>
      !!window && /^(?:Progman|WorkerW)$/.test(className(window)),
    // Where a window is, in pixels. Null for the taskbar and the desktop, which
    // say nothing about the display somebody is using.
    frameOf(window) {
      if (
        !window ||
        /^(?:Progman|WorkerW|Shell_(?:Secondary)?TrayWnd)$/.test(
          className(window),
        )
      )
        return null;
      // The border you grab to resize is invisible, and it reaches onto the
      // next display when a window is maximized. Prefer the visible frame.
      for (const read of [
        (rect) => attribute(window, 9 /* EXTENDED_FRAME_BOUNDS */, rect, 16),
        (rect) => !outer(window, rect),
      ]) {
        const rect = Buffer.alloc(16);
        if (read(rect)) continue;
        const frame = rectangle(rect);
        if (frame.width > 0 && frame.height > 0) return frame;
      }
      return null;
    },
    typing: () => windowsTyping(held),
    beginInput: keyboard.begin,
    keyStuck: keyboard.stuck,
    pressing: () => [1, 2, 4].some((button) => held(button) < 0),
    clicks: () => held.clicks(),
    strokes,
    enterHeld: () => held(13) < 0,
    heldKeys: () => [...windowsKeys(held)],
    cursorPixels() {
      const p = Buffer.alloc(8);
      if (!getCursor(p)) throw Error("Paused · The target changed. Ask again.");
      return { x: p.readInt32LE(0), y: p.readInt32LE(4) };
    },
    // Electron rounds the size to whole DIPs. Use that estimate only to
    // identify the monitor, never to calculate an input coordinate.
    monitorPixels(estimate, scale = 1) {
      const data = monitorInfo(estimate);
      if (data) {
        const actual = rectangle(data, 4);
        if (
          actual.width > 0 &&
          actual.height > 0 &&
          Object.keys(actual).every(
            (k) => Math.abs(actual[k] - estimate[k]) <= Math.ceil(scale),
          )
        )
          return actual;
      }
      throw Error("Display changed. Ask again.");
    },
    // The number Windows gives the main display, or null if that's unclear.
    // Chromium numbers the screens it captures in the same order.
    primaryScreen() {
      const main = [];
      for (let i = 0; i < 64; i++) {
        const info = Buffer.alloc(840); // DISPLAY_DEVICEW
        info.writeUInt32LE(info.length);
        if (!device(null, i, info, 0)) break;
        // Switched on (1) and main (4).
        if ((info.readUInt32LE(324) & 5) === 5) main.push(i);
      }
      return main.length === 1 ? main[0] : null;
    },
    // Without DirectX, WebRTC identifies captures by their Windows
    // enumeration index. Match the selected monitor by its native name and
    // recheck the physical rectangle before accepting that index.
    screenNumber(bounds) {
      const data = monitorInfo(bounds, true);
      if (!data) return null;
      const { x, y, width, height } = bounds;
      if (
        [x, y, x + width, y + height].some(
          (n, i) => data.readInt32LE(4 + 4 * i) !== n,
        )
      )
        return null;
      const nameAt = (buf, at) =>
        buf.toString("utf16le", at, at + 64).split("\0")[0];
      const name = nameAt(data, 40);
      if (!name) return null;
      let found = null;
      for (let i = 0; i < 64; i++) {
        const output = Buffer.alloc(840);
        output.writeUInt32LE(output.length);
        if (!device(null, i, output, 0)) return found;
        if (!(output.readUInt32LE(324) & 1) || nameAt(output, 4) !== name)
          continue;
        if (found !== null) return null;
        found = i;
      }
      return null;
    },
    // Did Windows agree to leave this window out of pictures of the screen?
    leftOut(handle) {
      const value = [0];
      return (
        !!affinity(ffi.decode(handle, "void *"), value) && value[0] === 0x11
      );
    },
    waitForApprovalRelease: (options) => waitForApprovalRelease(held, options),
    waitForEnterRelease: (options) => waitForEnterRelease(held, options),
    move: (p) => {
      if (!move(p.x, p.y)) throw Error("Windows could not move the pointer.");
    },
    // Keep the pointer on one spot for a moment. A click goes wherever it is
    // when the app gets to it, and a hand on the mouse would move that.
    pin({ x, y }) {
      const area = Buffer.alloc(16);
      [x, y, x + 1, y + 1].forEach((v, i) => area.writeInt32LE(v, i * 4));
      if (!clip(area)) throw Error("Paused · The target changed. Ask again.");
      pinned = true;
    },
    unpin() {
      if (pinned) clip(null);
      pinned = false;
    },
    // The click also carries its own position.
    click(p, button, count) {
      const flag = button === "right" ? 8 : 2;
      const area = [76, 77, 78, 79].map((index) => metric(index));
      const events = windowsClick(p, area, flag, count);
      // Confirm the actual borrowed pixel after the final asynchronous check.
      // A local command at the person's own pointer never borrows it.
      if (pinned) {
        const at = this.cursorPixels();
        if (at.x !== p.x || at.y !== p.y)
          throw Error("Paused · The target changed. Ask again.");
      }
      const size = events.length / 40;
      if (send(size, events, 40) !== size)
        throw Error("Windows blocked input to this window.");
    },
    scroll: (dy) => mouse(2048, 0, 0, -dy >>> 0, 0),
    key: (code, down) => key(code, down),
    type(value) {
      for (let i = 0; i < value.length; i++)
        for (const down of [true, false]) key(value.charCodeAt(i), down, true);
    },
  };
}
const driver = mac ? quartz() : windows();
driver.press = (value) => {
  const chord = normalizeShortcut(value).split("+");
  const modifiers = {
    primary: 1 << 20,
    meta: 1 << 20,
    shift: 1 << 17,
    ctrl: 1 << 18,
    alt: 1 << 19,
  };
  if (
    chord.length > 5 ||
    chord.some(
      (k, i) =>
        !Object.hasOwn(keys, k) ||
        (i < chord.length - 1 && !Object.hasOwn(modifiers, k)),
    )
  )
    throw Error("Unsupported shortcut");
  let mask = 0;
  const held = [];
  let releaseError;
  try {
    for (const k of chord) {
      const flags = mask | (modifiers[k] || 0);
      driver.key(keys[k][mac ? 0 : 1], true, flags);
      mask = flags;
      held.unshift(k);
    }
  } finally {
    for (const k of held) {
      mask &= ~(modifiers[k] || 0);
      try {
        driver.key(keys[k][mac ? 0 : 1], false, mask);
      } catch (error) {
        // Attempt every remaining release without masking a failed press.
        releaseError ??= error;
      }
    }
  }
  if (releaseError) throw releaseError;
};
module.exports = driver;
