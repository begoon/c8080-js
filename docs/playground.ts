// c8080 browser playground — live C → asm pipeline with keystroke-driven
// recompile. Pure client-side: everything runs inside the page.

import { compileProgram } from "../src/codegen/i8080/compile.ts";
import { MemoryFileSystem } from "../src/frontend/fs.ts";
import { Preprocessor } from "../src/frontend/preprocessor.ts";
import { Lex } from "../src/frontend/lex.ts";
import { Parser } from "../src/frontend/parser.ts";
import { asm as assemble, AsmError, wrapRk86File } from "asm8080";
import { wrapRks } from "../src/formats/rks.ts";
import { assemblerErrorLine, compilerErrorLine } from "./error-line.ts";
import { highlightAsm, highlightC } from "./highlight.ts";

type Result = {
  asm: string;
  warnings: readonly string[];
  bytes: Uint8Array | null;
  rkStart: number;
  rkEnd: number;
  error: string | null;
  errorLine: number | null;
};

// Fallback when initial.c isn't reachable (e.g. offline, or the playground
// is served from a host that doesn't expose the file). The canonical
// starter program lives at docs/initial.c so it can be edited without
// rebuilding the bundle.
const FALLBACK_SOURCE = `int main(void) { puts("hello, c8080"); return 0; }
`;

async function fetchInitialSource(): Promise<string> {
  try {
    const r = await fetch("initial.c", { cache: "no-store" });
    if (!r.ok) return FALLBACK_SOURCE;
    return await r.text();
  } catch {
    return FALLBACK_SOURCE;
  }
}

// The playground uses ORG 0 — the same origin the RK tape-wrappers expect.
// The `rkStart`/`rkEnd` range tracks the actual code span so we can feed
// it to wrapRk86File for the Run button.
const PLAYGROUND_ORG = 0;

function compile(source: string): Result {
  const pp = new Preprocessor({ fs: new MemoryFileSystem({ "/a.c": source }) });
  try {
    pp.openFile("/a.c");
    const program = new Parser(new Lex(pp)).parseProgram();
    const { asm: asmSource, warnings: compileWarnings } = compileProgram(program, { org: PLAYGROUND_ORG, target: "rk86" });
    const warnings = [...pp.warnings, ...compileWarnings];
    let bytes: Uint8Array | null = null;
    let rkStart = 0;
    let rkEnd = 0;
    try {
      const sections = assemble(asmSource);
      if (sections.length > 0) {
        const sorted = [...sections].sort((a, b) => a.start - b.start);
        rkStart = sorted[0]!.start;
        rkEnd = sorted[sorted.length - 1]!.end;
        const buf = new Uint8Array(rkEnd - rkStart + 1);
        for (const s of sections) buf.set(s.data, s.start - rkStart);
        bytes = buf;
      }
    } catch (e) {
      const msg = e instanceof AsmError
        ? `asm8080 ${e.line}:${e.column}: ${e.message}`
        : (e as Error).message;
      return { asm: asmSource, warnings, bytes: null, rkStart: 0, rkEnd: 0, error: msg, errorLine: assemblerErrorLine(source, "/a.c", program, e) };
    }
    return { asm: asmSource, warnings, bytes, rkStart, rkEnd, error: null, errorLine: null };
  } catch (e) {
    return {
      asm: "",
      warnings: [],
      bytes: null,
      rkStart: 0,
      rkEnd: 0,
      error: (e as Error).message,
      errorLine: compilerErrorLine(source, "/a.c", pp, e),
    };
  }
}

function hex2(n: number): string { return n.toString(16).padStart(2, "0").toUpperCase(); }
function hex4(n: number): string { return n.toString(16).padStart(4, "0").toUpperCase(); }

function formatBytes(bytes: Uint8Array, origin: number): string {
  // Find the first non-zero byte and the last non-zero byte so we can trim
  // leading/trailing zero padding (e.g. the CP/M PSP area before 0x0100)
  // without dropping rows that happen to be mostly zero but contain a NUL
  // terminator or similar meaningful byte in the middle of the data span.
  let firstNonZero = -1;
  let lastNonZero = -1;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) {
      if (firstNonZero < 0) firstNonZero = i;
      lastNonZero = i;
    }
  }
  if (firstNonZero < 0) return "(all zero)";
  const start = firstNonZero & ~0xf;          // round down to 16-byte row
  const end = Math.min(bytes.length, (lastNonZero & ~0xf) + 16);
  const lines: string[] = [];
  for (let i = start; i < end; i += 16) {
    const row = [...bytes.slice(i, i + 16)].map(hex2).join(" ");
    const ascii = [...bytes.slice(i, i + 16)]
      .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(`${hex4(origin + i)}  ${row.padEnd(47)}  ${ascii}`);
  }
  return lines.join("\n");
}

const STORAGE_KEY = "c8080-playground-source";
const THEME_KEY = "c8080-playground-theme";
type Theme = "dark" | "light";

function loadTheme(): Theme {
  try { return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark"; } catch { return "dark"; }
}
function saveTheme(t: Theme): void {
  try { localStorage.setItem(THEME_KEY, t); } catch {}
}
function applyTheme(t: Theme): void {
  document.body.classList.toggle("theme-light", t === "light");
}

function debounce<T extends (...args: never[]) => void>(fn: T, ms: number): (...args: Parameters<T>) => void {
  let handle: ReturnType<typeof setTimeout> | null = null;
  return (...args: Parameters<T>) => {
    if (handle !== null) clearTimeout(handle);
    handle = setTimeout(() => fn(...args), ms);
  };
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

// Emulator URL defaults to the public rk86.ru. A same-origin embed can
// override this with `window.c8080EmulatorUrl = "../"` in conf.js (loaded
// before playground.js).
const EMULATOR_URL_DEFAULT = "https://rk86.ru/index.html";
const EMULATOR_URL =
  (window as unknown as { c8080EmulatorUrl?: string }).c8080EmulatorUrl ?? EMULATOR_URL_DEFAULT;

// Same-origin handoff lets the playground pass arbitrarily large binaries
// to the emulator through localStorage, sidestepping Chrome's URL-length
// cap (~2 MB HTTP 431) that bites the cross-origin `?run=<dataUrl>` path.
// The emulator reads and deletes the key one-shot when `?handoff=<id>` is
// present in its URL.
const HANDOFF_PREFIX = "c8080-handoff:";
const HANDOFF_TTL_MS = 60 * 60 * 1000;

function sweepStaleHandoffs(): void {
  try {
    const now = Date.now();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(HANDOFF_PREFIX)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { ts?: number };
        if (!parsed.ts || now - parsed.ts > HANDOFF_TTL_MS) localStorage.removeItem(key);
      } catch {
        localStorage.removeItem(key);
      }
    }
  } catch {}
}

function newHandoffId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
}

async function init(): Promise<void> {
  const srcEl = document.getElementById("source") as HTMLTextAreaElement;
  const asmEl = document.getElementById("asm") as HTMLPreElement;
  const colorsElement = (document.getElementById("source-colors") as HTMLPreElement).firstElementChild as HTMLElement;

  const errorLineElement = document.getElementById("error-line") as HTMLDivElement;

  // The editor is transparent over a coloured copy of its text, which
  // follows its scrolling.
  const follow = (): void => {
    colorsElement.style.transform = `translate(${-srcEl.scrollLeft}px, ${-srcEl.scrollTop}px)`;
    errorLineElement.style.transform = `translateY(${-srcEl.scrollTop}px)`;
  };
  const paint = (): void => {
    colorsElement.innerHTML = highlightC(srcEl.value) + "\n";
    follow();
  };
  srcEl.addEventListener("scroll", follow);
  const errEl = document.getElementById("error") as HTMLDivElement;
  const statusEl = document.getElementById("status") as HTMLDivElement;
  const bytesEl = document.getElementById("bytes") as HTMLPreElement;
  const runBtn = document.getElementById("run") as HTMLButtonElement;
  const downloadBtn = document.getElementById("download") as HTMLButtonElement;
  const downloadFmt = document.getElementById("download-format") as HTMLSelectElement;
  const resetBtn = document.getElementById("reset") as HTMLButtonElement;
  const themeBtn = document.getElementById("theme") as HTMLButtonElement;
  const confirmModal = document.getElementById("confirm-modal") as HTMLDivElement;
  const confirmMessage = document.getElementById("confirm-message") as HTMLParagraphElement;
  const confirmOk = document.getElementById("confirm-ok") as HTMLButtonElement;
  const confirmCancel = document.getElementById("confirm-cancel") as HTMLButtonElement;

  let confirmResolver: ((ok: boolean) => void) | null = null;
  const askConfirm = (message: string): Promise<boolean> => {
    confirmMessage.textContent = message;
    confirmModal.hidden = false;
    confirmOk.focus();
    return new Promise((resolve) => { confirmResolver = resolve; });
  };
  const closeConfirm = (result: boolean): void => {
    confirmModal.hidden = true;
    const r = confirmResolver;
    confirmResolver = null;
    if (r) r(result);
  };
  confirmOk.addEventListener("click", () => closeConfirm(true));
  confirmCancel.addEventListener("click", () => closeConfirm(false));
  confirmModal.addEventListener("click", (e) => { if (e.target === confirmModal) closeConfirm(false); });
  window.addEventListener("keydown", (e) => {
    if (confirmModal.hidden) return;
    if (e.key === "Escape") closeConfirm(false);
    if (e.key === "Enter") closeConfirm(true);
  });

  applyTheme(loadTheme());
  themeBtn.addEventListener("click", () => {
    const next: Theme = document.body.classList.contains("theme-light") ? "dark" : "light";
    applyTheme(next);
    saveTheme(next);
  });

  resetBtn.addEventListener("click", async () => {
    const ok = await askConfirm("Reset the editor to the starter example? Your current edits will be lost.");
    if (!ok) return;
    const fresh = await fetchInitialSource();
    srcEl.value = fresh;
    localStorage.setItem(STORAGE_KEY, fresh);
    paint();
    run();
    srcEl.focus();
  });

  let latest: Result | null = null;

  const triggerDownload = (filename: string, blob: Blob): void => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  downloadBtn.addEventListener("click", () => {
    const fmt = downloadFmt.value;
    const name = "c8080-playground";
    if (fmt === "c") {
      triggerDownload(`${name}.c`, new Blob([srcEl.value], { type: "text/plain" }));
      return;
    }
    if (!latest) return;
    if (fmt === "asm") {
      triggerDownload(`${name}.asm`, new Blob([latest.asm], { type: "text/plain" }));
      return;
    }
    if (!latest.bytes || latest.error) return;
    const { bytes, rkStart, rkEnd } = latest;
    let out: Uint8Array;
    switch (fmt) {
      case "bin": out = bytes; break;
      case "rks": out = wrapRks(bytes); break;
      case "rk":
      case "rkr":
      case "pki":
      case "gam": out = wrapRk86File(bytes, rkStart, rkEnd, fmt); break;
      default: return;
    }
    triggerDownload(`${name}.${fmt}`, new Blob([out as BlobPart], { type: "application/octet-stream" }));
  });

  const saved = localStorage.getItem(STORAGE_KEY);
  srcEl.value = saved ?? (await fetchInitialSource());

  runBtn.addEventListener("click", () => {
    if (!latest || !latest.bytes || latest.error) return;
    const rk = wrapRk86File(latest.bytes, latest.rkStart, latest.rkEnd, "rk");
    const dataUrl = `data:;name=c8080-playground.rk;base64,${toBase64(rk)}`;
    const target = new URL(EMULATOR_URL, location.href);
    if (target.origin === location.origin) {
      sweepStaleHandoffs();
      const id = newHandoffId();
      try {
        localStorage.setItem(HANDOFF_PREFIX + id, JSON.stringify({ ts: Date.now(), url: dataUrl }));
      } catch (e) {
        alert(`localStorage unavailable, cannot hand off to emulator: ${(e as Error).message}`);
        return;
      }
      target.searchParams.set("handoff", id);
    } else {
      target.searchParams.set("run", dataUrl);
    }
    window.open(target.toString(), "_blank", "noopener");
  });

  const run = (): void => {
    const t0 = performance.now();
    const result = compile(srcEl.value);
    const t1 = performance.now();
    latest = result;
    if (result.asm) asmEl.innerHTML = highlightAsm(result.asm);
    else asmEl.textContent = "(no output)";
    errorLineElement.hidden = result.errorLine === null;
    errorLineElement.style.setProperty("--line", String(result.errorLine ?? 1));
    if (result.error) {
      errEl.textContent = result.error;
      errEl.hidden = false;
    } else {
      errEl.textContent = "";
      errEl.hidden = true;
    }
    const parts: string[] = [];
    parts.push(`${(t1 - t0).toFixed(1)} ms`);
    if (result.bytes) parts.push(`${result.bytes.length} bytes @ ${result.rkStart.toString(16).toUpperCase()}h–${result.rkEnd.toString(16).toUpperCase()}h`);
    if (result.warnings.length > 0) parts.push(`${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}`);
    statusEl.textContent = parts.join(" · ");
    if (result.bytes) {
      bytesEl.textContent = formatBytes(result.bytes, result.rkStart);
      bytesEl.hidden = false;
    } else {
      bytesEl.textContent = "";
      bytesEl.hidden = true;
    }
    runBtn.disabled = !result.bytes || result.error !== null;
    localStorage.setItem(STORAGE_KEY, srcEl.value);
  };

  const debouncedRun = debounce(run, 150);
  srcEl.addEventListener("input", () => {
    paint();
    debouncedRun();
  });
  paint();
  run();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => { void init(); });
} else {
  void init();
}
