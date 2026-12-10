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
// 1. Pure-Node Crisp Anti-Aliased PNG + ICO Generator (Blue Squircle + White π)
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

function isInsidePiGlyph(nx, ny) {
  // Normalized coordinates in [-1, 1] inside the icon badge
  // Top crossbar: y in [-0.36, -0.20], x in [-0.46, 0.46] with slight serif flare
  if (ny >= -0.36 && ny <= -0.20 && nx >= -0.46 && nx <= 0.46) return true;
  // Left leg: slight taper/curve downward
  const leftCenter = -0.22 - Math.max(0, (ny - 0.15) * 0.28);
  if (ny >= -0.22 && ny <= 0.44 && Math.abs(nx - leftCenter) <= 0.085) return true;
  // Right leg: vertical stem with subtle bottom foot hook right
  if (ny >= -0.22 && ny <= 0.34 && Math.abs(nx - 0.21) <= 0.085) return true;
  if (ny >= 0.26 && ny <= 0.44 && nx >= 0.125 && nx <= 0.41) {
    // Smooth rounded foot curve
    const dx = (nx - 0.295) / 0.16;
    const dy = (ny - 0.31) / 0.13;
    if (dx * dx + dy * dy <= 1.2) return true;
  }
  return false;
}

function renderPiIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const sub = 3; // 3x3 supersampling for crisp edges
  const pad = size * 0.06;
  const half = size * 0.5 - pad;
  const radius = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0, gAcc = 0, bAcc = 0, aAcc = 0;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const px = x + (sx + 0.5) / sub;
          const py = y + (sy + 0.5) / sub;
          const d = roundedRectSdf(px, py, size * 0.5, size * 0.5, half, half, radius);
          if (d <= 0) {
            const t = Math.max(0, Math.min(1, (px + py) / (size * 2)));
            // Smooth #2563EB -> #1D4ED8 gradient
            let r = 37 + (29 - 37) * t;
            let g = 99 + (78 - 99) * t;
            let b = 235 + (216 - 235) * t;

            const nx = (px - size * 0.5) / half;
            const ny = (py - size * 0.5) / half;
            if (isInsidePiGlyph(nx, ny)) {
              r = 255; g = 255; b = 255;
            }
            rAcc += r; gAcc += g; bAcc += b; aAcc += 255;
          }
        }
      }
      const n = sub * sub;
      const idx = (y * size + x) * 4;
      if (aAcc > 0) {
        const samplesHit = aAcc / 255;
        rgba[idx] = Math.round(rAcc / samplesHit);
        rgba[idx + 1] = Math.round(gAcc / samplesHit);
        rgba[idx + 2] = Math.round(bAcc / samplesHit);
        rgba[idx + 3] = Math.round(aAcc / n);
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

function buildMultiSizeIco(outPath) {
  const sizes = [256, 64, 48, 32, 16];
  const pngs = sizes.map((sz) => ({ size: sz, data: renderPiIconPng(sz) }));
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
  footer.write("PISETUP1", 0, "ascii");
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

  console.log(`[1/6] Generating crisp multi-size app icon (installer/pi-desktop.ico)...`);
  const iconPath = join(INSTALLER_SRC, "pi-desktop.ico");
  buildMultiSizeIco(iconPath);

  if (!SKIP_BUILD) {
    console.log(`[2/6] Building Pi Desktop main/preload/renderer bundles...`);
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
  const brandedExe = join(stagedApp, "Pi Desktop.exe");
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
      name: pkg.name || "pi-desktop",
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
  const stubExe = join(RELEASE_DIR, "Pi-Desktop-Setup-Stub.exe");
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
    `/resource:${iconPath},pi-desktop.ico`,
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

  console.log(`[6/6] Assembling single-file Pi-Desktop-Setup.exe...`);
  const finalExe = join(RELEASE_DIR, "Pi-Desktop-Setup.exe");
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
      artifact: "Pi-Desktop-Setup.exe",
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
