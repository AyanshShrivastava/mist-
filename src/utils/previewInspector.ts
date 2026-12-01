import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import nodeCrypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type { PreviewHealthSnapshot } from '../types/mist';

export interface PreviewInspectionResult {
  available: boolean;
  runtimeErrors: string[];
  consoleErrors: string[];
  domMetrics?: PreviewHealthSnapshot;
  interactiveGameplay?: {
    clickedCta: string | null;
    desktopOverflowPx: number;
    mobileLandscapeOverflowPx: number;
    canvasFrameDeltaAfterInput: number;
    hudVisible: boolean;
    hudContrastOk: boolean;
    reticleCentered: boolean;
    skyVisible: boolean;
    meanLuminance: number;
    nearBlackRatio: number;
    skyMeanLuminance: number;
    hudTextBefore: string;
    hudTextAfter: string;
    mouseLookResponsive: boolean;
    mobileTouchControlsCount: number;
  };
  screenshotDataUrl?: string;
  mobileScreenshotDataUrl?: string;
  inspectionMs: number;
  reason?: string;
}

export function findChromeExecutable(): string | null {
  const candidates = [
    process.env.MIST_CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((c): c is string => Boolean(c));

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

class MinimalCdpClient {
  private socket: net.Socket;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private eventHandlers = new Map<string, Array<(p: any) => void>>();
  private closed = false;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) p.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }

  static connect(wsUrl: string, timeoutMs = 4000): Promise<MinimalCdpClient> {
    const parsed = new URL(wsUrl);
    const port = Number(parsed.port || 80);
    const host = parsed.hostname || '127.0.0.1';
    const reqPath = `${parsed.pathname}${parsed.search}`;

    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('CDP WebSocket handshake timed out'));
      }, timeoutMs);
      const wsKey = nodeCrypto.randomBytes(16).toString('base64');
      let handshakeDone = false;
      let headerBuf = '';

      socket.on('connect', () => {
        socket.write(
          `GET ${reqPath} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });

      const onInit = (chunk: Buffer) => {
        if (handshakeDone) return;
        headerBuf += chunk.toString('latin1');
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        handshakeDone = true;
        clearTimeout(timer);
        socket.removeListener('data', onInit);
        const headerText = headerBuf.slice(0, idx);
        if (!/^HTTP\/1\.[01]\s+101\b/i.test(headerText)) {
          socket.destroy();
          reject(new Error(`CDP handshake rejected: ${headerText.split('\r\n')[0]}`));
          return;
        }
        const client = new MinimalCdpClient(socket);
        const leftover = Buffer.from(headerBuf.slice(idx + 4), 'latin1');
        if (leftover.length > 0) client.handleData(leftover);
        resolve(client);
      };
      socket.on('data', onInit);
      socket.once('error', (err) => {
        if (!handshakeDone) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  on(method: string, handler: (p: any) => void) {
    const arr = this.eventHandlers.get(method) || [];
    arr.push(handler);
    this.eventHandlers.set(method, arr);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 8000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
    this.writeFrame(0x1, payload);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      try {
        this.writeFrame(0x8, Buffer.alloc(0));
      } catch {
        // ignore
      }
      this.socket.destroy();
    }
  }

  private writeFrame(opcode: number, payload: Buffer) {
    const len = payload.length;
    const mask = nodeCrypto.randomBytes(4);
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
      mask.copy(header, 2);
    } else if (len < 65536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
    this.socket.write(Buffer.concat([header, masked]));
  }

  private handleData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = isMasked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;
      let frame = this.buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (isMasked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) out[i] = frame[i]! ^ mask[i % 4]!;
        frame = out;
      }
      this.buffer = this.buffer.subarray(offset + maskLen + len);
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this.writeFrame(0xa, frame);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        try {
          const msg = JSON.parse(frame.toString('utf8'));
          if (typeof msg.id === 'number') {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP error'));
              else waiter.resolve(msg.result);
            }
          } else if (msg.method) {
            const list = this.eventHandlers.get(msg.method);
            if (list) for (const fn of list) fn(msg.params);
          }
        } catch {
          // ignore malformed frame
        }
      }
    }
  }
}

function launchChromeHeadless(chromePath: string, userDataDir: string): Promise<{ proc: ChildProcess; debugPort: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      chromePath,
      [
        '--headless=new',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--mute-audio',
        '--window-size=1280,800',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error('Headless Chrome startup timed out'));
    }, 7000);

    let stderrBuf = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve({ proc, debugPort: Number(m[1]) });
      }
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}`));
    });
  });
}

async function analyzeCompositedPngInChrome(
  cdp: MinimalCdpClient,
  base64Png: string,
): Promise<{
  meanLuminance: number;
  nearBlackRatio: number;
  skyMeanLuminance: number;
  colorVarietyCount: number;
  signature: number[];
}> {
  return cdp.send('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression: `new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = 48; c.height = 30;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, 48, 30);
        const d = ctx.getImageData(0, 0, 48, 30).data;
        let nonBlack = 0, lumSum = 0, skyLumSum = 0, skyPixels = 0;
        const buckets = new Set();
        const sig = [];
        for (let y = 0; y < 30; y++) {
          for (let x = 0; x < 48; x++) {
            const idx = (y * 48 + x) * 4;
            const r = d[idx], g = d[idx+1], b = d[idx+2];
            const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            lumSum += lum;
            if (lum > 18) nonBlack++;
            if (y < 9) { skyLumSum += lum; skyPixels++; }
            buckets.add((r >> 5) + ',' + (g >> 5) + ',' + (b >> 5));
            if (sig.length < 360) sig.push(Math.round(lum));
          }
        }
        resolve({
          meanLuminance: Number((lumSum / (48 * 30)).toFixed(1)),
          nearBlackRatio: Number((1 - nonBlack / (48 * 30)).toFixed(3)),
          skyMeanLuminance: Number((skyLumSum / Math.max(1, skyPixels)).toFixed(1)),
          colorVarietyCount: buckets.size,
          signature: sig,
        });
      };
      img.onerror = () => resolve({ meanLuminance: 0, nearBlackRatio: 1, skyMeanLuminance: 0, colorVarietyCount: 0, signature: [] });
      img.src = 'data:image/png;base64,${base64Png}';
    })`,
  }).then((r) => r.result?.value);
}

export async function inspectRenderedPreviewInBrowser(
  html: string,
  options?: { waitMs?: number; clickSelector?: string },
): Promise<PreviewInspectionResult> {
  const startedAt = Date.now();
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    return {
      available: false,
      runtimeErrors: [],
      consoleErrors: [],
      inspectionMs: Date.now() - startedAt,
      reason: 'Headless Chrome executable not found in environment.',
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mist-chrome-inspect-'));
  const htmlPath = path.join(tmpDir, 'preview.html');
  const userDataDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(htmlPath, html, 'utf8');

  let proc: ChildProcess | null = null;
  let cdp: MinimalCdpClient | null = null;
  const runtimeErrors: string[] = [];
  const consoleErrors: string[] = [];

  try {
    const launched = await launchChromeHeadless(chromePath, userDataDir);
    proc = launched.proc;

    const targetRes = await fetch(`http://127.0.0.1:${launched.debugPort}/json/new?about:blank`, {
      method: 'PUT',
    });
    const target = (await targetRes.json()) as { webSocketDebuggerUrl?: string };
    if (!target.webSocketDebuggerUrl) {
      throw new Error('Failed to obtain Chrome CDP websocket debugger URL');
    }

    cdp = await MinimalCdpClient.connect(target.webSocketDebuggerUrl, 4000);
    cdp.on('Runtime.exceptionThrown', (params) => {
      const text =
        params?.exceptionDetails?.exception?.description ||
        params?.exceptionDetails?.text ||
        'Uncaught preview exception';
      runtimeErrors.push(String(text).slice(0, 300));
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params?.type === 'error') {
        const parts = (params?.args || [])
          .map((a: any) => a?.value || a?.description || '')
          .filter(Boolean);
        if (parts.length > 0) consoleErrors.push(parts.join(' ').slice(0, 300));
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `file://${htmlPath}` });
    await new Promise((r) => setTimeout(r, Math.min(3500, Math.max(600, options?.waitMs ?? 1500))));

    // Click primary menu CTA (e.g. DEPLOY / Play / Start Match) BEFORE inspecting gameplay scene
    const clickEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const explicitSel = ${options?.clickSelector ? JSON.stringify(options.clickSelector) : 'null'};
        const target = explicitSel
          ? document.querySelector(explicitSel)
          : Array.from(document.querySelectorAll('button, [role="button"], a')).find((el) =>
              /play|deploy|start|enter|join|quick|launch|arena|select\s*mission|mission|begin/i.test((el.textContent || '').trim())
            );
        if (target && typeof target.click === 'function') {
          target.click();
          return (target.textContent || '').trim().slice(0, 80);
        }
        return null;
      })()`,
    });
    const clickedCta: string | null = clickEval.result?.value ?? null;
    if (clickedCta) {
      await new Promise((r) => setTimeout(r, 1100));
    }

    const beforeShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const beforeStats = await analyzeCompositedPngInChrome(cdp, beforeShot.data);

    // Check HUD contrast, crosshair centering, canvas geometry, and DOM metrics right after entering gameplay
    const domEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const root = document.getElementById('root');
        const rootHtml = root ? root.innerHTML : '';
        const text = (document.body.innerText || '').trim();
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const imgs = Array.from(document.querySelectorAll('img'));
        let brokenImgs = 0;
        for (const im of imgs) if (!im.complete || im.naturalWidth === 0) brokenImgs++;
        const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);

        // Reticle / crosshair centering check
        let reticleCentered = true;
        const crosshair = document.querySelector('.crosshair, [data-testid="crosshair"], [aria-label*="crosshair" i]');
        if (crosshair) {
          const rect = crosshair.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          if (Math.abs(cx - window.innerWidth / 2) > window.innerWidth * 0.15 ||
              Math.abs(cy - window.innerHeight / 2) > window.innerHeight * 0.2) {
            reticleCentered = false;
          }
        }

        // Check HUD text readability against own or scene dark background
        let hudContrastOk = true;
        const textEls = Array.from(document.querySelectorAll('div, span, p, button')).filter((el) => {
          const ownText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent && n.textContent.trim().length > 0);
          return ownText && /hp|ammo|kills|score|wave|round|weapon/i.test(el.textContent || '');
        });
        const parseRgb = (s) => {
          const m = (s || '').match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
          if (!m) return null;
          return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
        };
        const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
        for (const el of textEls) {
          const cs = window.getComputedStyle(el);
          const fg = parseRgb(cs.color);
          const bg = parseRgb(cs.backgroundColor);
          if (fg && lum(fg) < 40 && (!bg || bg.a < 0.7 || lum(bg) < 55)) {
            hudContrastOk = false;
            break;
          }
        }

        return {
          rootHtmlLength: rootHtml.length,
          textLength: text.length,
          hudText: text.slice(0, 400),
          elementCount: document.querySelectorAll('*').length,
          canvasCount: canvases.length,
          brokenImages: brokenImgs,
          desktopOverflowPx: overflowPx,
          hudContrastOk,
          reticleCentered,
        };
      })()`,
    });
    const d1 = domEval.result?.value;

    // Interactive gameplay test: KeyW + Space + mouse drag look + left click
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 400, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 760, y: 365, button: 'left' });
    await new Promise((r) => setTimeout(r, 550));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 760, y: 365, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await new Promise((r) => setTimeout(r, 250));

    const afterShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const afterStats = await analyzeCompositedPngInChrome(cdp, afterShot.data);
    const hudAfterEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(document.body.innerText || '').trim().slice(0, 400)`,
    });
    const hudTextAfter: string = hudAfterEval.result?.value || '';

    let frameDelta = 0;
    const s1 = beforeStats?.signature || [];
    const s2 = afterStats?.signature || [];
    for (let i = 0; i < Math.min(s1.length, s2.length); i += 1) {
      frameDelta += Math.abs((s1[i] || 0) - (s2[i] || 0));
    }

    // Mobile landscape (844x390) check
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 844,
      height: 390,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await new Promise((r) => setTimeout(r, 450));
    const mobileShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const mobileEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => ({
        mobileLandscapeOverflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        touchControlsCount: document.querySelectorAll('button, [role="button"]').length,
      }))()`,
    });
    const mob = mobileEval.result?.value;

    const jpegDesktop = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
    const jpegMobile = mobileShot.data;

    const domMetrics: PreviewHealthSnapshot = {
      capturedAt: new Date().toISOString(),
      rootHtmlLength: Number(d1?.rootHtmlLength || 0),
      textLength: Number(d1?.textLength || 0),
      elementCount: Number(d1?.elementCount || 0),
      canvasCount: Number(d1?.canvasCount || 0),
      horizontalOverflowPx: Number(d1?.desktopOverflowPx || 0),
      mobileLandscapeOverflowPx: Number(mob?.mobileLandscapeOverflowPx || 0),
      viewportWidth: 1280,
      viewportHeight: 800,
      brokenImages: Number(d1?.brokenImages || 0),
      runtimeErrorCount: runtimeErrors.length,
      consoleErrorCount: consoleErrors.length,
      meanLuminance: beforeStats?.meanLuminance ?? 0,
      nearBlackRatio: beforeStats?.nearBlackRatio ?? 1,
      colorVarietyCount: beforeStats?.colorVarietyCount ?? 0,
      hasCanvasAnimation: frameDelta > 45,
      canvasFrameDelta: frameDelta,
      hudContrastOk: Boolean(d1?.hudContrastOk),
      reticleCentered: Boolean(d1?.reticleCentered),
      clickedCtaLabel: clickedCta,
      screenshotDataUrl: `data:image/jpeg;base64,${jpegDesktop.data}`,
      screenshotFormat: 'jpeg',
    };

    return {
      available: true,
      runtimeErrors,
      consoleErrors,
      domMetrics,
      interactiveGameplay: {
        clickedCta,
        desktopOverflowPx: Number(d1?.desktopOverflowPx || 0),
        mobileLandscapeOverflowPx: Number(mob?.mobileLandscapeOverflowPx || 0),
        canvasFrameDeltaAfterInput: frameDelta,
        hudVisible: Boolean(d1?.hudText),
        hudContrastOk: Boolean(d1?.hudContrastOk),
        reticleCentered: Boolean(d1?.reticleCentered),
        skyVisible: (beforeStats?.skyMeanLuminance ?? 0) >= 35,
        meanLuminance: beforeStats?.meanLuminance ?? 0,
        nearBlackRatio: beforeStats?.nearBlackRatio ?? 1,
        skyMeanLuminance: beforeStats?.skyMeanLuminance ?? 0,
        hudTextBefore: String(d1?.hudText || ''),
        hudTextAfter,
        mouseLookResponsive: frameDelta > 45,
        mobileTouchControlsCount: Number(mob?.touchControlsCount || 0),
      },
      screenshotDataUrl: `data:image/jpeg;base64,${jpegDesktop.data}`,
      mobileScreenshotDataUrl: `data:image/png;base64,${jpegMobile}`,
      inspectionMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      available: false,
      runtimeErrors,
      consoleErrors,
      inspectionMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    cdp?.close();
    try {
      proc?.kill('SIGKILL');
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
