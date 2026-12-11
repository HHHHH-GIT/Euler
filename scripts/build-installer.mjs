import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const INSTALLER_SRC = join(REPO_ROOT, "installer");
const RELEASE_DIR = join(REPO_ROOT, "release");
const STAGING_DIR = join(RELEASE_DIR, "staging");

const PI_VERSION = process.env.PI_BUNDLE_VERSION || "1.9.0";
const SUBAGENTS_SRC = process.env.PI_SUBAGENTS_ROOT || join(REPO_ROOT, "packages", "pi-hybrid-subagents");
const ELECTRON_DIST = join(REPO_ROOT, "node_modules", "electron", "dist");

function resolveOrPreparePiRuntimeNodeModules() {
  const candidates = [
    process.env.PI_RELEASE_NODE_MODULES,
    process.env.PI_SOURCE_DIR
      ? join(process.env.PI_SOURCE_DIR, "install", "releases", PI_VERSION, "node_modules")
      : undefined,
    process.env.PI_CODING_AGENT_DIR
      ? join(process.env.PI_CODING_AGENT_DIR, "install", "releases", PI_VERSION, "node_modules")
      : undefined,
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(join(dir, "@earendil-works", "pi-coding-agent", "dist", "index.js"))) {
      return dir;
    }
  }

  // Fallback for fresh clones / CI: install clean production-only Pi SDK packages into release/pi-runtime-stage
  const stagePkgDir = join(RELEASE_DIR, "pi-runtime-stage");
  const stagedNm = join(stagePkgDir, "node_modules");
  if (!existsSync(join(stagedNm, "@earendil-works", "pi-coding-agent", "dist", "index.js"))) {
    console.log(`      Staging standalone Pi ${PI_VERSION} runtime from npm...`);
    rmSync(stagePkgDir, { recursive: true, force: true });
    mkdirSync(stagePkgDir, { recursive: true });
    writeFileSync(
      join(stagePkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-runtime-bundle",
          private: true,
          dependencies: {
            "@earendil-works/pi-coding-agent": PI_VERSION,
            "@earendil-works/pi-ai": PI_VERSION,
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    execFileSync("cmd.exe", ["/c", "npm install --omit=dev --no-audit --no-fund"], {
      cwd: stagePkgDir,
      stdio: "inherit",
    });
  }
  return stagedNm;
}

const SKIP_BUILD = process.argv.includes("--skip-build");
const KEEP_STAGING = process.argv.includes("--keep-staging");

// ---------------------------------------------------------------------------
// 1. Pure-Node Z-Buffered 3D Euler Helix PNG + ICO Generator
//    Matte Obsidian Squircle + 3D Helix e^(i*theta) = cos(theta) + i*sin(theta)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // Filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function roundedRectSdf(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function distToSegT(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  const t = lenSq > 1e-12 ? clamp(((px - ax) * abx + (py - ay) * aby) / lenSq, 0, 1) : 0;
  return { dist: Math.hypot(px - (ax + abx * t), py - (ay + aby * t)), t };
}

const EULER_HELIX_CFG = {
  bgTop: [21, 22, 26],
  bgBot: [12, 13, 16],
  border: [255, 255, 255],
  borderAlpha: 0.11,
  toneBack: [98, 106, 120],
  toneFront: [250, 250, 252],
  axis: [255, 255, 255],
  axisAlpha: 0.25,
  axisLen: 0.72,
  axisOvershoot: 1.20,
  radius: 0.35,
  turns: 2.5,
  thetaStart: 0.0,
  yaw: 0.76,
  tilt: -0.66,
  perspStrength: 0.10,
  strokeWidth: 0.052,
  gapWidth: 0.036,
  axisWidth: 0.016,
};

function projectEulerPoint(u, re, im) {
  const c = EULER_HELIX_CFG;
  const px = c.axisLen * u;
  const py = -c.radius * re;
  const pz = c.radius * im;
  const qx = px * Math.cos(c.yaw) + pz * Math.sin(c.yaw);
  const qy = py;
  const qz = -px * Math.sin(c.yaw) + pz * Math.cos(c.yaw);
  const sx = qx * Math.cos(c.tilt) - qy * Math.sin(c.tilt);
  const sy = qx * Math.sin(c.tilt) + qy * Math.cos(c.tilt);
  const persp = 1 / (1 - qz * c.perspStrength);
  return { x: sx * persp, y: sy * persp, z: qz, localZ: im };
}

function renderEulerIconPng(size) {
  const c = EULER_HELIX_CFG;
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 260;
  const pts = [];
  for (let i = 0; i <= samples; i++) {
    const f = i / samples;
    const u = -1 + 2 * f;
    const theta = c.thetaStart + f * c.turns * Math.PI * 2;
    pts.push({ ...projectEulerPoint(u, Math.cos(theta), Math.sin(theta)), f });
  }

  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, zMin = 1e9, zMax = -1e9;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.z < zMin) zMin = p.z;
    if (p.z > zMax) zMax = p.z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  for (const p of pts) {
    p.x -= cx;
    p.y -= cy;
  }

  const aStart = projectEulerPoint(-c.axisOvershoot, 0, 0);
  const aEnd = projectEulerPoint(c.axisOvershoot, 0, 0);
  aStart.x -= cx; aStart.y -= cy;
  aEnd.x -= cx; aEnd.y -= cy;

  const segs = [];
  for (let i = 0; i < samples; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    segs.push({
      ax: a.x, ay: a.y, bx: b.x, by: b.y,
      za: a.z, zb: b.z,
      lza: a.localZ, lzb: b.localZ,
      fa: a.f, fb: b.f,
      minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
      minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y),
    });
  }

  const pad = size * 0.05;
  const half = size * 0.5 - pad;
  const radius = size * 0.225;
  const aa = Math.max(1.2 / half, 0.008);
  const boost = size <= 20 ? 1.45 : size <= 32 ? 1.22 : 1.0;

  const strokeW = c.strokeWidth * boost;
  const gapW = strokeW + c.gapWidth * boost;
  const axisW = c.axisWidth * boost;
  const queryPad = gapW + aa * 2;

  const shadeColor = (localZ, globalZ) => {
    const zNorm = clamp((globalZ - zMin) / Math.max(1e-6, zMax - zMin), 0, 1);
    const localNorm = smoothstep(-0.95, 0.75, localZ);
    const t = clamp(localNorm * 0.78 + zNorm * 0.22, 0, 1);
    return [
      c.toneBack[0] + (c.toneFront[0] - c.toneBack[0]) * t,
      c.toneBack[1] + (c.toneFront[1] - c.toneBack[1]) * t,
      c.toneBack[2] + (c.toneFront[2] - c.toneBack[2]) * t,
    ];
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const dRect = roundedRectSdf(px, py, size * 0.5, size * 0.5, half, half, radius);
      const covRect = clamp(0.5 - dRect, 0, 1);
      if (covRect <= 0) continue;

      const nx = (px - size * 0.5) / half;
      const ny = (py - size * 0.5) / half;
      const vt = clamp((ny + 1) * 0.5, 0, 1);

      const bgR = c.bgTop[0] + (c.bgBot[0] - c.bgTop[0]) * vt;
      const bgG = c.bgTop[1] + (c.bgBot[1] - c.bgTop[1]) * vt;
      const bgB = c.bgTop[2] + (c.bgBot[2] - c.bgTop[2]) * vt;
      let r = bgR, g = bgG, b = bgB;

      const borderPx = Math.max(1.0, size * 0.011);
      if (dRect > -borderPx - 0.8 && dRect <= 0) {
        const bCov = smoothstep(-borderPx - 0.8, -borderPx * 0.3, dRect);
        const ba = c.borderAlpha * bCov;
        r = r * (1 - ba) + c.border[0] * ba;
        g = g * (1 - ba) + c.border[1] * ba;
        b = b * (1 - ba) + c.border[2] * ba;
      }

      const hits = [];
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (nx < s.minX - queryPad || nx > s.maxX + queryPad || ny < s.minY - queryPad || ny > s.maxY + queryPad) {
          continue;
        }
        const { dist, t } = distToSegT(nx, ny, s.ax, s.ay, s.bx, s.by);
        if (dist > gapW + aa) continue;
        const f = s.fa + (s.fb - s.fa) * t;
        const z = s.za + (s.zb - s.za) * t;
        const lz = s.lza + (s.lzb - s.lza) * t;

        let merged = false;
        for (let h = 0; h < hits.length; h++) {
          if (Math.abs(hits[h].f - f) < 0.14) {
            if (dist < hits[h].dist) hits[h] = { dist, z, lz, f, kind: "helix" };
            merged = true;
            break;
          }
        }
        if (!merged) hits.push({ dist, z, lz, f, kind: "helix" });
      }

      const { dist: dAxis, t: tAxis } = distToSegT(nx, ny, aStart.x, aStart.y, aEnd.x, aEnd.y);
      if (dAxis < axisW + aa) {
        const zAxis = aStart.z + (aEnd.z - aStart.z) * tAxis;
        hits.push({ dist: dAxis, z: zAxis, lz: 0, f: tAxis, kind: "axis" });
      }

      if (hits.length > 1) hits.sort((a, b) => a.z - b.z);

      const blend = (sr, sg, sb, sa) => {
        if (sa <= 0.001) return;
        const a = clamp(sa, 0, 1);
        r = r * (1 - a) + sr * a;
        g = g * (1 - a) + sg * a;
        b = b * (1 - a) + sb * a;
      };

      for (let h = 0; h < hits.length; h++) {
        const hit = hits[h];
        if (hit.kind === "axis") {
          const cov = 1 - smoothstep(axisW - aa, axisW + aa, hit.dist);
          const fade = smoothstep(0.0, 0.14, hit.f) * smoothstep(1.0, 0.86, hit.f);
          blend(c.axis[0], c.axis[1], c.axis[2], cov * c.axisAlpha * fade);
        } else {
          if (h > 0 && hit.dist < gapW + aa) {
            const gcov = 1 - smoothstep(gapW - aa, gapW + aa, hit.dist);
            blend(bgR, bgG, bgB, gcov * 0.96);
          }
          const w = strokeW * (0.86 + 0.14 * clamp((hit.lz + 1) * 0.5, 0, 1));
          if (hit.dist < w + aa) {
            const cov = 1 - smoothstep(w - aa, w + aa, hit.dist);
            const [cr, cg, cb] = shadeColor(hit.lz, hit.z);
            blend(cr, cg, cb, cov);
          }
        }
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = clamp(Math.round(r), 0, 255);
      rgba[idx + 1] = clamp(Math.round(g), 0, 255);
      rgba[idx + 2] = clamp(Math.round(b), 0, 255);
      rgba[idx + 3] = clamp(Math.round(covRect * 255), 0, 255);
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

function buildMultiSizeIco(outPath) {
  const sizes = [256, 64, 48, 32, 16];
  const pngs = sizes.map((sz) => ({ size: sz, data: renderEulerIconPng(sz) }));
  const header = Buffer.alloc(6 + pngs.length * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(pngs.length, 4);

  let offset = header.length;
  for (let i = 0; i < pngs.length; i++) {
    const { size, data } = pngs[i];
    const base = 6 + i * 16;
    header[base] = size >= 256 ? 0 : size;
    header[base + 1] = size >= 256 ? 0 : size;
    header[base + 2] = 0;
    header[base + 3] = 0;
    header.writeUInt16LE(1, base + 4); // planes
    header.writeUInt16LE(32, base + 6); // bpp
    header.writeUInt32LE(data.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }
  writeFileSync(outPath, Buffer.concat([header, ...pngs.map((p) => p.data)]));
}

// ---------------------------------------------------------------------------
// 2. Fast Windows Directory Mirror (robocopy) & Helpers
// ---------------------------------------------------------------------------

function mirrorDir(src, dst, excludeDirs = []) {
  mkdirSync(dst, { recursive: true });
  const args = [src, dst, "/E", "/MT:16", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:1", "/W:1"];
  if (excludeDirs.length > 0) {
    args.push("/XD", ...excludeDirs);
  }
  const res = spawnSync("robocopy", args, { stdio: "pipe", windowsHide: true });
  // Robocopy exit codes 0..7 are success (8+ indicates copy failure)
  if (res.status === null || res.status >= 8) {
    throw new Error(`robocopy failed (${res.status}) for ${src} -> ${dst}: ${res.stdout?.toString() || res.stderr?.toString()}`);
  }
}

async function appendStream(srcPath, dstStream) {
  await new Promise((resolveDone, rejectErr) => {
    const rs = createReadStream(srcPath);
    rs.on("error", rejectErr);
    rs.on("end", resolveDone);
    rs.pipe(dstStream, { end: false });
  });
}

function buildFooter(payloadOffset, payloadLength, appVersion, piVersion) {
  const footer = Buffer.alloc(64, 0);
  footer.write("EULERST1", 0, "ascii");
  footer.writeBigInt64LE(BigInt(payloadOffset), 8);
  footer.writeBigInt64LE(BigInt(payloadLength), 16);
  Buffer.from(appVersion, "utf8").copy(footer, 24, 0, Math.min(20, Buffer.byteLength(appVersion, "utf8")));
  Buffer.from(piVersion, "utf8").copy(footer, 44, 0, Math.min(20, Buffer.byteLength(piVersion, "utf8")));
  return footer;
}

// ---------------------------------------------------------------------------
// 3. Main Packaging Pipeline
// ---------------------------------------------------------------------------

async function main() {
  const t0 = Date.now();
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const appVersion = pkg.version || "0.1.0";

  console.log(`[1/6] Generating crisp multi-size app icon (installer/euler.ico)...`);
  const iconPath = join(INSTALLER_SRC, "euler.ico");
  buildMultiSizeIco(iconPath);

  if (!SKIP_BUILD) {
    console.log(`[2/6] Building Euler main/preload/renderer bundles...`);
    execFileSync("cmd.exe", ["/c", "npm run build"], { cwd: REPO_ROOT, stdio: "inherit" });
  } else {
    console.log(`[2/6] Skipping electron-vite build (--skip-build).`);
  }

  const piReleaseNodeModules = resolveOrPreparePiRuntimeNodeModules();

  for (const required of [
    ELECTRON_DIST,
    join(REPO_ROOT, "out", "main", "index.mjs"),
    join(REPO_ROOT, "out", "preload", "index.cjs"),
    join(REPO_ROOT, "out", "renderer", "index.html"),
    piReleaseNodeModules,
    SUBAGENTS_SRC,
  ]) {
    if (!existsSync(required)) {
      throw new Error(`Required build/runtime asset missing: ${required}`);
    }
  }

  console.log(`[3/6] Staging self-contained portable layout (Electron + Pi ${PI_VERSION} + pi-hybrid-subagents)...`);
  rmSync(STAGING_DIR, { recursive: true, force: true });
  mkdirSync(STAGING_DIR, { recursive: true });

  // 3a. Stage Electron app runtime
  const stagedApp = join(STAGING_DIR, "app");
  mirrorDir(ELECTRON_DIST, stagedApp);
  const electronExe = join(stagedApp, "electron.exe");
  const brandedExe = join(stagedApp, "Euler.exe");
  if (existsSync(electronExe)) renameSync(electronExe, brandedExe);

  // Prune extra Chromium locales (keep zh-CN & en-US to save ~35 MB)
  const localesDir = join(stagedApp, "locales");
  if (existsSync(localesDir)) {
    for (const file of readdirSync(localesDir)) {
      const lower = file.toLowerCase();
      if (lower !== "zh-cn.pak" && lower !== "en-us.pak") {
        rmSync(join(localesDir, file), { force: true });
      }
    }
  }

  // Remove Electron default_app.asar and deploy our compiled out/ + production package.json + icon
  rmSync(join(stagedApp, "resources", "default_app.asar"), { force: true });
  copyFileSync(iconPath, join(stagedApp, "resources", "icon.ico"));

  const stagedAppCode = join(stagedApp, "resources", "app");
  mkdirSync(stagedAppCode, { recursive: true });
  writeFileSync(
    join(stagedAppCode, "package.json"),
    `${JSON.stringify({
      name: pkg.name || "euler",
      version: appVersion,
      private: true,
      description: pkg.description,
      main: "./out/main/index.mjs",
    }, null, 2)}\n`,
    "utf8",
  );
  mirrorDir(join(REPO_ROOT, "out"), join(stagedAppCode, "out"));

  // 3b. Stage bundled Pi core & SDK + pi-hybrid-subagents
  const stagedRuntime = join(STAGING_DIR, "pi-runtime");
  mkdirSync(stagedRuntime, { recursive: true });
  writeFileSync(join(stagedRuntime, "current-version"), `${PI_VERSION}\n`, "utf8");
  mirrorDir(piReleaseNodeModules, join(stagedRuntime, "releases", PI_VERSION, "node_modules"));
  mirrorDir(SUBAGENTS_SRC, join(stagedRuntime, "packages", "pi-hybrid-subagents"), [".git", "node_modules"]);

  console.log(`[4/6] Compressing portable payload archive (payload.zip)...`);
  const payloadZip = join(RELEASE_DIR, "payload.zip");
  rmSync(payloadZip, { force: true });
  const psZipCmd = [
    "Add-Type -AssemblyName System.IO.Compression.FileSystem;",
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${STAGING_DIR.replace(/'/g, "''")}', '${payloadZip.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
  ].join(" ");
  execFileSync("powershell.exe", ["-NoProfile", "-Command", psZipCmd], { stdio: "inherit", windowsHide: true });
  const payloadSize = statSync(payloadZip).size;
  console.log(`      payload.zip created (${(payloadSize / 1024 / 1024).toFixed(2)} MB)`);

  console.log(`[5/6] Compiling custom frameless WPF installer stub (csc.exe, .NET Framework 4.8)...`);
  const fxDir = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319";
  const cscExe = join(fxDir, "csc.exe");
  const wpfDir = join(fxDir, "WPF");
  const stubExe = join(RELEASE_DIR, "Euler-Setup-Stub.exe");
  rmSync(stubExe, { force: true });

  const cscArgs = [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    `/out:${stubExe}`,
    `/win32icon:${iconPath}`,
    `/win32manifest:${join(INSTALLER_SRC, "app.manifest")}`,
    `/resource:${join(INSTALLER_SRC, "InstallerWindow.xaml")},InstallerWindow.xaml`,
    `/resource:${iconPath},euler.ico`,
    `/r:${join(wpfDir, "PresentationFramework.dll")}`,
    `/r:${join(wpfDir, "PresentationCore.dll")}`,
    `/r:${join(wpfDir, "WindowsBase.dll")}`,
    `/r:${join(fxDir, "System.Xaml.dll")}`,
    `/r:${join(fxDir, "System.IO.Compression.dll")}`,
    `/r:${join(fxDir, "System.IO.Compression.FileSystem.dll")}`,
    join(INSTALLER_SRC, "PayloadReader.cs"),
    join(INSTALLER_SRC, "WindowsShell.cs"),
    join(INSTALLER_SRC, "Program.cs"),
  ];
  execFileSync(cscExe, cscArgs, { stdio: "inherit", windowsHide: true });
  const stubSize = statSync(stubExe).size;
  console.log(`      Stub compiled (${(stubSize / 1024).toFixed(1)} KB)`);

  console.log(`[6/6] Assembling single-file Euler-Setup.exe...`);
  const finalExe = join(RELEASE_DIR, "Euler-Setup.exe");
  rmSync(finalExe, { force: true });

  const footer = buildFooter(stubSize, payloadSize, appVersion, PI_VERSION);
  const outStream = createWriteStream(finalExe);
  await appendStream(stubExe, outStream);
  await appendStream(payloadZip, outStream);
  await new Promise((resolveDone, rejectErr) => {
    outStream.end(footer, (err) => (err ? rejectErr(err) : resolveDone()));
  });

  const finalSize = statSync(finalExe).size;
  const sha256 = await new Promise((resolveHash, rejectErr) => {
    const hash = createHash("sha256");
    const rs = createReadStream(finalExe);
    rs.on("error", rejectErr);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolveHash(hash.digest("hex")));
  });

  writeFileSync(
    join(RELEASE_DIR, "release-manifest.json"),
    `${JSON.stringify({
      artifact: "Euler-Setup.exe",
      appVersion,
      piVersion: PI_VERSION,
      sizeBytes: finalSize,
      stubBytes: stubSize,
      payloadBytes: payloadSize,
      sha256,
      builtAt: new Date().toISOString(),
    }, null, 2)}\n`,
    "utf8",
  );

  // Clean up temporary staging & intermediate files unless --keep-staging
  rmSync(stubExe, { force: true });
  rmSync(payloadZip, { force: true });
  if (!KEEP_STAGING) {
    rmSync(STAGING_DIR, { recursive: true, force: true });
  }

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n✅ Built ${finalExe}`);
  console.log(`   Size:    ${(finalSize / 1024 / 1024).toFixed(2)} MB (stub ${(stubSize / 1024).toFixed(1)} KB + payload ${(payloadSize / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`   SHA-256: ${sha256}`);
  console.log(`   Time:    ${elapsedSec}s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
