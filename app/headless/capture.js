// Screen capture without Electron. Frames and crops come from system tools,
// geometry from the same API the input driver uses, so the 0–1000 grid maps
// onto the space that move() expects on each platform.
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { linux } = require("../linux");

// A cancel stops the helper, so the files it writes can be removed.
function run(file, args, signal) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: "buffer",
        timeout: 15000,
        maxBuffer: 64 * 1024 * 1024,
        signal,
      },
      (error, out, stderr) => {
        if (!error) return resolve(out);
        if (signal?.aborted) return reject(Error("Cancelled"));
        if (error.code === "ENOENT")
          return reject(Error("Install " + file + " to use screen capture."));
        // PowerShell can include script text in stderr. Only use its error ID.
        if (
          file === "powershell.exe" &&
          /^[ \t]*\+[ \t]*FullyQualifiedErrorId[ \t]*:[ \t]*ScriptContainedMaliciousContent[ \t]*\r?$/m.test(
            String(stderr ?? ""),
          )
        )
          return reject(
            Error("Windows security software blocked screen capture."),
          );
        reject(
          Error(file + " failed. Check your desktop session and permissions."),
        );
      },
    );
  });
}

// Setup such as a geometry lookup can outlast a cancel, so the request's
// signal is checked right before each capture helper starts.
const guard = (exec, signal) => (file, args) => {
  if (signal?.aborted) throw Error("Cancelled");
  return exec(file, args, signal);
};

const jpeg = (buffer) =>
  "data:image/jpeg;base64," + Buffer.from(buffer).toString("base64");
const png = (buffer) =>
  "data:image/png;base64," + Buffer.from(buffer).toString("base64");

// Same scaling as bar.js media(): longest side at most 1440 px.
function fit(width, height) {
  const scale = Math.min(1, 1440 / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Map a 0–1000 grid rectangle onto a width × height area, kept inside it.
function region({ x, y, w, h }, width, height) {
  const left = Math.min(width - 1, Math.max(0, Math.floor((width * x) / 1000)));
  const top = Math.min(
    height - 1,
    Math.max(0, Math.floor((height * y) / 1000)),
  );
  return {
    x: left,
    y: top,
    width: Math.max(1, Math.min(width - left, Math.floor((width * w) / 1000))),
    height: Math.max(
      1,
      Math.min(height - top, Math.floor((height * h) / 1000)),
    ),
  };
}

// A window ID in the backend's format, or null when no window has focus or
// the answer can't be read. Zero means no window on both backends.
const windowId = (value, format) =>
  format.test(value) && !/^(0x)?0+$/i.test(value) ? value : null;

function x11(exec, env) {
  if (env.WAYLAND_DISPLAY)
    throw Error("Screen capture requires Hyprland or an X11 session.");
  if (!env.DISPLAY) throw Error("No X11 display. Set DISPLAY to capture.");
  async function bounds() {
    const [width, height] = String(
      await exec("xdotool", ["getdisplaygeometry"]),
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    if (!(width > 0 && height > 0)) throw Error("Cannot read the X11 screen.");
    return { x: 0, y: 0, width, height };
  }
  const grab = (r) => [
    "-loglevel",
    "error",
    "-f",
    "x11grab",
    // The desktop app's captures don't include the pointer either.
    "-draw_mouse",
    "0",
    "-video_size",
    r.width + "x" + r.height,
    "-i",
    env.DISPLAY + "+" + r.x + "," + r.y,
    "-frames:v",
    "1",
  ];
  return {
    bounds,
    // The focused window's ID, as a decimal X11 window ID.
    focus: async () =>
      windowId(
        String(await exec("xdotool", ["getactivewindow"])).trim(),
        /^\d+$/,
      ),
    async cursor() {
      const out = String(
        await exec("xdotool", ["getmouselocation", "--shell"]),
      );
      const x = Number(/^X=(-?\d+)$/m.exec(out)?.[1]),
        y = Number(/^Y=(-?\d+)$/m.exec(out)?.[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y))
        throw Error("Cannot read the X11 pointer.");
      return { x, y };
    },
    async frame(signal) {
      const b = await bounds();
      const size = fit(b.width, b.height);
      // mjpeg q:v 5 is close to JPEG quality 78 in size and detail.
      return jpeg(
        await guard(exec, signal)("ffmpeg", [
          ...grab(b),
          "-vf",
          "scale=" + size.width + ":" + size.height,
          "-q:v",
          "5",
          "-f",
          "mjpeg",
          "-",
        ]),
      );
    },
    async crop(arg, signal) {
      const b = await bounds();
      return png(
        await guard(exec, signal)("ffmpeg", [
          ...grab(region(arg, b.width, b.height)),
          "-c:v",
          "png",
          "-f",
          "image2pipe",
          "-",
        ]),
      );
    },
  };
}

// grim works in logical layout coordinates, like hyprctl and the driver.
function hyprland(exec, env) {
  const driver = linux(env, exec);
  return {
    bounds: async () => {
      const { x, y, width, height } = await driver.monitor();
      return { x, y, width, height };
    },
    cursor: () => driver.cursor(),
    focus: async () =>
      windowId(
        String(
          JSON.parse(await exec("hyprctl", ["-j", "activewindow"])).address,
        ),
        /^0x[0-9a-f]+$/i,
      ),
    async frame(signal) {
      const m = await driver.monitor();
      const scale = Math.min(1, 1440 / Math.max(m.width, m.height));
      return jpeg(
        await guard(exec, signal)("grim", [
          "-o",
          m.name,
          "-s",
          String(scale),
          "-t",
          "jpeg",
          "-q",
          "78",
          "-",
        ]),
      );
    },
    async crop(arg, signal) {
      const m = await driver.monitor();
      const r = region(arg, m.width, m.height);
      const geometry =
        m.x + r.x + "," + (m.y + r.y) + " " + r.width + "x" + r.height;
      return png(
        await guard(exec, signal)("grim", [
          "-g",
          geometry,
          "-t",
          "png",
          "-l",
          "1",
          "-",
        ]),
      );
    },
  };
}

function quartz() {
  const ffi = require("koffi");
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const point = ffi.struct("SkyCapturePoint", { x: "double", y: "double" });
  const rect = ffi.struct("SkyCaptureRect", { origin: point, size: point });
  const main = lib.func("uint32_t CGMainDisplayID()");
  const displayBounds = lib.func("CGDisplayBounds", rect, ["uint32_t"]);
  const create = lib.func("void *CGEventCreate(void *)");
  const location = lib.func("CGEventGetLocation", point, ["void *"]);
  const release = lib.func("void CFRelease(void *)");
  return {
    bounds() {
      const { origin, size } = displayBounds(main());
      return { x: origin.x, y: origin.y, width: size.x, height: size.y };
    },
    cursor() {
      const e = create(null);
      if (!e) throw Error("Cannot read the pointer.");
      try {
        return location(e);
      } finally {
        release(e);
      }
    },
  };
}

// The PNG header stores the pixel size at a fixed offset.
const pngSize = (b) => ({
  width: b.readUInt32BE(16),
  height: b.readUInt32BE(20),
});

async function scratch(work) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "opensky-capture-"));
  try {
    return await work((name) => path.join(dir, name));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Bounds and pointer are CoreGraphics points, the space CGEventCreateMouseEvent
// uses in native.js. screencapture -R also takes points.
function mac(exec, cg) {
  const bounds = async () => {
    const b = cg.bounds();
    return {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    };
  };
  return {
    bounds,
    async cursor() {
      const { x, y } = cg.cursor();
      return { x: Math.round(x), y: Math.round(y) };
    },
    frame: (signal) =>
      scratch(async (file) => {
        await guard(exec, signal)("/usr/sbin/screencapture", [
          "-x",
          "-m",
          "-t",
          "png",
          file("s.png"),
        ]);
        const { width, height } = pngSize(await fs.readFile(file("s.png")));
        const resize = Math.max(width, height) > 1440 ? ["-Z", "1440"] : [];
        await guard(exec, signal)("/usr/bin/sips", [
          "-s",
          "format",
          "jpeg",
          "-s",
          "formatOptions",
          "78",
          ...resize,
          file("s.png"),
          "--out",
          file("s.jpg"),
        ]);
        return jpeg(await fs.readFile(file("s.jpg")));
      }),
    crop: (arg, signal) =>
      scratch(async (file) => {
        const b = await bounds();
        const r = region(arg, b.width, b.height);
        const rect = [b.x + r.x, b.y + r.y, r.width, r.height].join(",");
        await guard(exec, signal)("/usr/sbin/screencapture", [
          "-x",
          "-R",
          rect,
          "-t",
          "png",
          file("c.png"),
        ]);
        return png(await fs.readFile(file("c.png")));
      }),
  };
}

// Per-monitor DPI awareness makes SetCursorPos, GetCursorPos and the screen
// metrics all use physical pixels, the same space PowerShell captures in.
// If awareness was already fixed by a manifest the call fails harmlessly and
// the three calls still agree with each other.
function user32() {
  const ffi = require("koffi");
  const lib = ffi.load("user32.dll");
  const aware = lib.func("int SetProcessDpiAwarenessContext(intptr_t)");
  const metric = lib.func("int GetSystemMetrics(int)");
  const point = ffi.struct("SkyCapturePOINT", { x: "int32_t", y: "int32_t" });
  const where = lib.func("int GetCursorPos(_Out_ SkyCapturePOINT *)");
  const foreground = lib.func("void *GetForegroundWindow()");
  aware(-4);
  return {
    bounds: () => ({ x: 0, y: 0, width: metric(0), height: metric(1) }),
    // The foreground window's handle as a decimal string, or null.
    focus() {
      const handle = foreground();
      return handle ? String(ffi.address(handle)) : null;
    },
    cursor() {
      const p = {};
      if (!where(p)) throw Error("Windows could not read the pointer.");
      return p;
    },
  };
}

// Minimal PNG encoder for 32-bit BGRA rows, top-down.
function encodePng(bgra, width, height) {
  const zlib = require("node:zlib");
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0, o = 0; y < height; y++) {
    raw[o++] = 0;
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      raw[o++] = bgra[i + 2];
      raw[o++] = bgra[i + 1];
      raw[o++] = bgra[i];
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Screen pixels through GDI, in the same physical-pixel space as user32()
// (that call sets the process DPI awareness first). No helper process, so
// security software that blocks capture scripts doesn't stop it.
function gdi() {
  const ffi = require("koffi");
  const user = ffi.load("user32.dll");
  const g = ffi.load("gdi32.dll");
  const getDC = user.func("void *GetDC(void *)");
  const releaseDC = user.func("int ReleaseDC(void *, void *)");
  const compatibleDC = g.func("void *CreateCompatibleDC(void *)");
  const compatibleBitmap = g.func(
    "void *CreateCompatibleBitmap(void *, int, int)",
  );
  const select = g.func("void *SelectObject(void *, void *)");
  const remove = g.func("int DeleteObject(void *)");
  const removeDC = g.func("int DeleteDC(void *)");
  const stretchMode = g.func("int SetStretchBltMode(void *, int)");
  const brushOrigin = g.func("int SetBrushOrgEx(void *, int, int, void *)");
  const stretch = g.func(
    "int StretchBlt(void *, int, int, int, int, void *, int, int, int, int, uint32_t)",
  );
  const bits = g.func(
    "int GetDIBits(void *, void *, uint32_t, uint32_t, _Out_ uint8_t *, void *, uint32_t)",
  );
  // Copies the source rectangle, scaled to width × height, as BGRA rows.
  return function grab(src, width, height) {
    const screen = getDC(null);
    if (!screen) throw Error("Windows could not read the screen.");
    const memory = compatibleDC(screen);
    const bitmap = compatibleBitmap(screen, width, height);
    const previous = select(memory, bitmap);
    try {
      const scaled = width !== src.width || height !== src.height;
      if (scaled) {
        stretchMode(memory, 4 /* HALFTONE */);
        brushOrigin(memory, 0, 0, null);
      }
      // SRCCOPY | CAPTUREBLT, so layered windows are included.
      if (
        !stretch(
          memory, 0, 0, width, height,
          screen, src.x, src.y, src.width, src.height,
          0x00cc0020 | 0x40000000,
        )
      )
        throw Error("Windows could not copy the screen.");
      select(memory, previous);
      const info = Buffer.alloc(44);
      info.writeUInt32LE(40);
      info.writeInt32LE(width, 4);
      info.writeInt32LE(-height, 8);
      info.writeUInt16LE(1, 12);
      info.writeUInt16LE(32, 14);
      const out = Buffer.alloc(width * height * 4);
      if (bits(memory, bitmap, 0, height, out, info, 0) !== height)
        throw Error("Windows could not read the screen.");
      return encodePng(out, width, height);
    } finally {
      select(memory, previous);
      remove(bitmap);
      removeDC(memory);
      releaseDC(null, screen);
    }
  };
}

// Only finite numbers reach the script, never model text.
function shot(kind, r) {
  const head = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -Namespace Sky -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][Sky.Dpi]::SetProcessDPIAware()
$s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$o=New-Object System.IO.MemoryStream
`;
  if (kind === "crop")
    return (
      head +
      `$x=[math]::Min($s.Width-1,[math]::Floor($s.Width*${r.x}/1000))
$y=[math]::Min($s.Height-1,[math]::Floor($s.Height*${r.y}/1000))
$w=[math]::Max(1,[math]::Min($s.Width-$x,[math]::Floor($s.Width*${r.w}/1000)))
$h=[math]::Max(1,[math]::Min($s.Height-$y,[math]::Floor($s.Height*${r.h}/1000)))
$b=New-Object System.Drawing.Bitmap($w,$h)
$g=[System.Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen($s.X+$x,$s.Y+$y,0,0,$b.Size)
$b.Save($o,[System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($o.ToArray())`
    );
  return (
    head +
    `$b=New-Object System.Drawing.Bitmap($s.Width,$s.Height)
$g=[System.Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen($s.X,$s.Y,0,0,$b.Size)
$k=[math]::Min(1,1440/[math]::Max($s.Width,$s.Height))
$w=[math]::Max(1,[math]::Round($s.Width*$k))
$h=[math]::Max(1,[math]::Round($s.Height*$k))
$t=New-Object System.Drawing.Bitmap($w,$h)
$q=[System.Drawing.Graphics]::FromImage($t)
$q.InterpolationMode='HighQualityBilinear'
$q.DrawImage($b,0,0,$w,$h)
$c=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()|Where-Object{$_.MimeType -eq 'image/jpeg'}
$p=New-Object System.Drawing.Imaging.EncoderParameters(1)
$p.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[long]78)
$t.Save($o,$c,$p)
[Convert]::ToBase64String($o.ToArray())`
  );
}

function windows(exec, win) {
  const powershell = async (script, signal) => {
    const out = String(
      await guard(exec, signal)("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        script,
      ]),
    ).trim();
    if (!/^[A-Za-z0-9+/]+=*$/.test(out))
      throw Error("No screen image from PowerShell.");
    return Buffer.from(out, "base64");
  };
  return {
    bounds: async () => win.bounds(),
    focus: async () => windowId(String(win.focus?.() ?? ""), /^\d+$/),
    cursor: async () => {
      const { x, y } = win.cursor();
      return { x, y };
    },
    frame: async (signal) => jpeg(await powershell(shot("frame"), signal)),
    async crop(arg, signal) {
      const r = {};
      for (const k of ["x", "y", "w", "h"]) {
        r[k] = Number(arg[k]);
        if (!Number.isFinite(r[k])) throw Error("Invalid crop region.");
      }
      return png(await powershell(shot("crop", r), signal));
    },
  };
}

function createScreen({
  platform = process.platform,
  env = process.env,
  exec = run,
  native,
} = {}) {
  if (platform === "darwin") return mac(exec, native || quartz());
  if (platform === "win32") return windows(exec, native || user32());
  if (platform === "linux")
    return env.HYPRLAND_INSTANCE_SIGNATURE
      ? hyprland(exec, env)
      : x11(exec, env);
  throw Error("Screen capture is not supported on " + platform + ".");
}

module.exports = { createScreen, fit, region, run };
