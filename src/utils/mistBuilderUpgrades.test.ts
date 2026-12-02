import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  callByokAgentTurn,
  classifyByokError,
  compactAgentMessages,
  parseRetryAfterMs,
  ProviderHttpError,
  validateConversationBeforeSend,
  type ByokChatMessage,
} from './byokClient';
import {
  analyzeReachabilityGraph,
  buildCompactProjectManifest,
  evaluateRequirementsAndVerification,
} from './mistBuilderIntelligence';
import { runMistBuilderAgent } from './mistAgentBuilder';
import { executeSandboxTerminalCommand } from './mistSandboxRunner';
import { bundleProjectToHtml, createMistApp } from './mistServerApp';
import type { ProjectFile } from '../types/mist';

test('Part 3: compactAgentMessages preserves atomic multi-tool groups and never leaves orphan tool messages', () => {
  const history: ByokChatMessage[] = [
    { role: 'system', content: 'System prompt' },
    { role: 'user', content: 'Build shooter' },
  ];

  // Build 12 tool-call groups (each has 1 assistant + 2 tool responses = 36 messages)
  for (let i = 0; i < 12; i += 1) {
    history.push({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: `c_${i}_a`, type: 'function', function: { name: 'read_file', arguments: '{"path":"src/App.tsx"}' } },
        { id: `c_${i}_b`, type: 'function', function: { name: 'list_files', arguments: '{}' } },
      ],
    });
    history.push({ role: 'tool', tool_call_id: `c_${i}_a`, name: 'read_file', content: 'x'.repeat(900) });
    history.push({ role: 'tool', tool_call_id: `c_${i}_b`, name: 'list_files', content: JSON.stringify({ ok: true, files: [] }) });
  }

  // Inject an illegal stray orphan tool turn in the middle (simulating corruption)
  history.splice(10, 0, { role: 'tool', tool_call_id: 'orphan_999', name: '', content: '{"ok":true}' });

  const once = compactAgentMessages(history, { maxMessages: 12, maxApproxChars: 20_000, keepRecentGroups: 2 });
  assert.ok(once.length <= 12);
  assert.equal(once[0]?.role, 'system');
  assert.equal(once[1]?.role, 'user');
  assert.equal(once[2]?.role, 'assistant', 'First message after head must NEVER be an orphan tool turn');

  const v1 = validateConversationBeforeSend(once);
  assert.equal(v1.ok, true, `Expected valid compacted history: ${(v1 as any).error}`);

  // Repeated compaction must stay idempotent and valid
  const twice = compactAgentMessages(once, { maxMessages: 12, maxApproxChars: 20_000, keepRecentGroups: 2 });
  assert.equal(validateConversationBeforeSend(twice).ok, true);
  assert.deepEqual(twice, once);

  // Direct validation rejects orphan tool messages & empty function names explicitly
  const bad = validateConversationBeforeSend([
    { role: 'system', content: 'sys' },
    { role: 'tool', tool_call_id: 'call_bad', name: '', content: 'oops' },
  ]);
  assert.equal(bad.ok, false);
});

test('Part 4: callByokAgentTurn preserves extra_content, handles Retry-After backoff, fast-fails quota exhaustion, and deduplicates keyed requests', async () => {
  // 1. Quota exhausted -> fails immediately without retrying
  let quotaAttempts = 0;
  await assert.rejects(
    () =>
      callByokAgentTurn({
        config: { provider: 'custom', name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.1-flash-lite', apiKey: 'sk-test' },
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 3,
        baseRetryDelayMs: 10,
        skipDnsLookup: true,
        fetchImpl: (async () => {
          quotaAttempts += 1;
          return new Response(
            JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.' } }),
            { status: 429, headers: { 'Content-Type': 'application/json' } },
          );
        }) as typeof fetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderHttpError);
      assert.equal(err.category, 'quota_exhausted');
      assert.equal(err.telemetry?.quotaExhausted, true);
      return true;
    },
  );
  assert.equal(quotaAttempts, 1, 'Quota exhaustion must stop immediately without wasting retries');

  // 2. Transient 429 with Retry-After recovers & preserves extra_content + usage telemetry
  let transientAttempts = 0;
  const okTurn = await callByokAgentTurn({
    config: { provider: 'custom', name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.1-flash-lite', apiKey: 'sk-test' },
    messages: [{ role: 'user', content: 'build' }],
    maxRetries: 2,
    baseRetryDelayMs: 10,
    maxRetryDelayMs: 100,
    skipDnsLookup: true,
    fetchImpl: (async () => {
      transientAttempts += 1;
      if (transientAttempts === 1) {
        return new Response('Rate limited briefly', { status: 429, headers: { 'Retry-After': '0' } });
      }
      return new Response(
        JSON.stringify({
          usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, prompt_tokens_details: { cached_tokens: 600 } },
          choices: [
            {
              message: {
                extra_content: { google: { thought_signature: 'sig_123' } },
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(transientAttempts, 2);
  assert.deepEqual(okTurn.assistantExtraContent, { google: { thought_signature: 'sig_123' } });
  assert.equal(okTurn.telemetry?.rateLimitHit, true);
  assert.equal(okTurn.telemetry?.inputTokens, 1200);
  assert.equal(okTurn.telemetry?.cachedInputTokens, 600);

  // 3. Concurrent request deduplication via dedupeKey
  let dedupeHits = 0;
  const dedupeFetch = (async () => {
    dedupeHits += 1;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const cfg = { provider: 'custom' as const, name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.1-flash-lite', apiKey: 'sk-test' };
  const [d1, d2] = await Promise.all([
    callByokAgentTurn({ config: cfg, messages: [{ role: 'user', content: 'same' }], dedupeKey: 'k_same', skipDnsLookup: true, fetchImpl: dedupeFetch }),
    callByokAgentTurn({ config: cfg, messages: [{ role: 'user', content: 'same' }], dedupeKey: 'k_same', skipDnsLookup: true, fetchImpl: dedupeFetch }),
  ]);
  assert.equal(dedupeHits, 1);
  assert.equal(d1.text, d2.text);

  assert.equal(classifyByokError(404, 'no longer available').category, 'unsupported_model');
  assert.equal(classifyByokError(401, 'invalid api key').category, 'auth');
  assert.equal(parseRetryAfterMs(new Response('', { headers: { 'Retry-After': '2' } })), 2000);

  // Google Free-Tier RPM 429 ("Quota exceeded ... requests per minute limit exceeded ... Please retry in 0.01s")
  // must classify as rate_limit (retryable), NOT permanent quota_exhausted!
  const rpmBody =
    'You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 5, model: gemini-3-flash, description: Generate content requests per minute limit exceeded on Free Tier. Please retry in 0.01s.';
  assert.equal(classifyByokError(429, rpmBody).category, 'rate_limit');
  assert.equal(classifyByokError(429, rpmBody).quotaExhausted, false);

  let rpmAttempts = 0;
  const rpmResp = await callByokAgentTurn({
    config: { provider: 'custom', name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3-flash-preview', apiKey: 'sk-test' },
    messages: [{ role: 'user', content: 'continue' }],
    skipDnsLookup: true,
    fetchImpl: (async () => {
      rpmAttempts += 1;
      if (rpmAttempts === 1) {
        return new Response(JSON.stringify({ error: { code: 429, message: rpmBody } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Recovered after RPM wait' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });
  assert.equal(rpmResp.text, 'Recovered after RPM wait');
  assert.equal(rpmResp.telemetry?.quotaExhausted, false);
  assert.equal(rpmResp.telemetry?.rateLimitHit, true);
  assert.equal(rpmResp.telemetry?.attempts, 2);
});

test('Part 4/5/6: runMistBuilderAgent batches via write_files, deduplicates read_file, catches dead modules, and preserves checkpoint on quota interruption', async () => {
  let step = 0;
  let sawCachedReadNote = false;

  const res = await runMistBuilderAgent({
    mode: 'generate',
    instruction: 'Build a 3D shooter with enemies and multiplayer',
    enableAppAi: false,
    enablePreviewInspection: false,
    maxIterations: 6,
    signal: new AbortController().signal,
    config: { provider: 'custom', name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.1-flash-lite', apiKey: 'sk-test' },
    runBundle: async (files) => {
      const b = await bundleProjectToHtml({ files, title: 'T', includeInspector: false, standaloneExport: true });
      return { html: b.html, bundleError: b.bundleError || null };
    },
    skipDnsLookup: true,
    aiFetchImpl: (async (_u, init) => {
      step += 1;
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('cachedUnchanged')) {
        sawCachedReadNote = true;
      }
      if (step === 1) {
        return new Response(
          JSON.stringify({
            usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: 'w1',
                      type: 'function',
                      function: {
                        name: 'write_files',
                        arguments: JSON.stringify({
                          files: [
                            { path: 'src/App.tsx', content: 'import React from "react";\nexport default function App() { return <main>Hi</main>; }\n' },
                            { path: 'src/game/enemies.ts', content: 'export const BOT_COUNT = 3;\n' },
                          ],
                        }),
                      },
                    },
                    { id: 'r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/App.tsx' }) } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (step === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/App.tsx' }) } }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // Step 3 simulates mid-run quota interruption AFTER checkpoint files were written
      return new Response(
        JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.' } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  assert.equal(sawCachedReadNote, true, 'Duplicate read_file on unchanged file must return cache reference');
  assert.equal(res.checkpointSaved, true, 'Generated checkpoint files must be preserved on quota interruption');
  assert.ok(res.files.some((f) => f.path === 'src/App.tsx'));
  assert.equal(res.telemetry?.quotaExhausted, true);
  assert.equal(res.verificationReport?.verifiedClean, false);
  assert.ok(res.verificationReport?.deadFiles.includes('src/game/enemies.ts'), 'Unimported enemies.ts must be flagged as dead module');
});

test('Part 5/6: analyzeReachabilityGraph handles dynamic imports + flags dead files, and POST /api/verify rejects incomplete requirements', async () => {
  const sample: ProjectFile[] = [
    {
      id: '1',
      path: 'src/App.tsx',
      language: 'tsx',
      content: `import React from 'react';
import { motion } from 'motion/react';
export default function App() {
  void import('./lazyModule');
  return <motion.div>Live</motion.div>;
}`,
    },
    { id: '2', path: 'src/lazyModule.ts', language: 'ts', content: 'export const LAZY = true;' },
    { id: '3', path: 'src/game/unusedBots.ts', language: 'ts', content: 'export const DEAD = 1;' },
    { id: '4', path: 'src/index.css', language: 'css', content: '@import "tailwindcss";\n' },
  ];

  const reach = analyzeReachabilityGraph(sample);
  assert.equal(reach.reachableClientFiles.has('src/lazyModule.ts'), true, 'Dynamic import() must be marked reachable');
  assert.deepEqual(reach.deadCodeFiles, ['src/game/unusedBots.ts']);

  const manifest = buildCompactProjectManifest(sample, 'bots');
  assert.ok(manifest.manifestText.includes('[UNIMPORTED_DEAD_MODULE]'));

  const bundled = await bundleProjectToHtml({ files: sample, title: 'Motion Test', includeInspector: false, standaloneExport: true });
  assert.equal(bundled.bundleError, undefined, 'motion/react must bundle cleanly');

  const app = createMistApp({
    skipDnsLookup: true,
    verifyAuthHeader: async () => ({ userId: 'u1', uid: 'u1', email: 'u1@example.com', emailVerified: true, idToken: 't' }),
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as AddressInfo;

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
      body: JSON.stringify({ files: sample, title: 'Check', prompt: '3D shooter with bots' }),
    });
    assert.equal(resp.status, 200);
    const data = (await resp.json()) as { buildOk: boolean; ok: boolean; verificationReport: { deadFiles: string[] } };
    assert.equal(data.buildOk, true);
    assert.equal(data.ok, false, 'POST /api/verify must fail closed when dead files / missing requirements exist');
    assert.ok(data.verificationReport.deadFiles.includes('src/game/unusedBots.ts'));
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }

  // Also sanity check executeSandboxTerminalCommand passes with motion/react
  const term = await executeSandboxTerminalCommand({
    files: sample,
    command: 'typecheck',
    source: 'agent',
    runBundle: async (fs) => {
      const r = await bundleProjectToHtml({ files: fs, title: 'T', includeInspector: false, standaloneExport: true });
      return { html: r.html, bundleError: r.bundleError || null };
    },
  });
  assert.equal(term.exitCode, 0);

  // Check evaluateRequirementsAndVerification catches unexecuted multiplayer honestly
  const mpUnverified = evaluateRequirementsAndVerification({
    prompt: 'Build 3D multiplayer arena shooter',
    files: [
      { id: 'a', path: 'src/App.tsx', language: 'tsx', content: `import * as THREE from 'three';\nconst ws = new WebSocket('ws://localhost');` },
      { id: 'b', path: 'server/gameServer.ts', language: 'ts', content: 'export const x = new WebSocket.Server();' },
    ],
    buildVerified: true,
  });
  const mpEntry = mpUnverified.requirements.find((r) => r.id === 'multiplayer_ws');
  assert.equal(mpEntry?.status, 'Implemented but not verified');
  assert.equal(mpUnverified.verifiedClean, false);
});

test('Part 7/8: bundler fails closed on missing imports, byokClient strips rejected images, and verifier catches 2D/AI/3D-ground/overlap bugs', async () => {
  // 1. Unresolved import must produce bundleError instead of silent null module
  const badImportBundle = await bundleProjectToHtml({
    files: [
      { id: '1', path: 'src/App.tsx', language: 'tsx', content: `import Ghost from './doesNotExist'; export default function App(){ return <Ghost/>; }` },
      { id: '2', path: 'src/index.css', language: 'css', content: '@import "tailwindcss";\n' },
    ],
    title: 'Bad Import',
    includeInspector: false,
    standaloneExport: true,
  });
  assert.ok(badImportBundle.bundleError && badImportBundle.bundleError.includes('doesNotExist'));

  // 2. Non-vision model rejecting multimodal image_url part falls back to text-only cleanly
  let imgCalls = 0;
  const fallbackTurn = await callByokAgentTurn({
    config: { provider: 'custom', name: 'TextOnly', baseUrl: 'https://openrouter.ai/api/v1', model: 'text-only', apiKey: 'sk-test' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect screenshot' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA', detail: 'high' } },
        ],
      },
    ],
    skipDnsLookup: true,
    fetchImpl: (async (_u, init) => {
      imgCalls += 1;
      const bodyStr = String(init?.body || '');
      if (imgCalls === 1 && bodyStr.includes('image_url')) {
        return new Response('Image input unsupported for this model', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Repaired in text mode' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });
  assert.equal(imgCalls, 2);
  assert.equal(fallbackTurn.text, 'Repaired in text mode');

  // 3. 3D scene missing ground plane / floating in uniform sky must fail visual & functional checks
  const floatingRocks = evaluateRequirementsAndVerification({
    prompt: 'Build 3D outdoor tactical shooter with map',
    files: [
      {
        id: 'a',
        path: 'src/App.tsx',
        language: 'tsx',
        content: `import * as THREE from 'three';\nnew THREE.PerspectiveCamera();\nnew THREE.DirectionalLight(); new THREE.HemisphereLight();`,
      },
    ],
    buildVerified: true,
    previewHealth: {
      capturedAt: new Date().toISOString(),
      rootHtmlLength: 400,
      textLength: 40,
      elementCount: 12,
      canvasCount: 1,
      horizontalOverflowPx: 0,
      mobileLandscapeOverflowPx: 0,
      viewportWidth: 1280,
      viewportHeight: 800,
      brokenImages: 0,
      runtimeErrorCount: 0,
      consoleErrorCount: 0,
      meanLuminance: 185,
      nearBlackRatio: 0,
      hudContrastOk: true,
      reticleCentered: true,
    },
    interactiveGameplay: {
      skyMeanLuminance: 190,
      bottomMeanLuminance: 189,
      bottomColorVariety: 1,
      centerColorVariety: 2,
      centerUniformRatio: 0.85,
      mobileOverlapCount: 1,
      mobileOverlaps: ['FIRE vs 30/30'],
    },
  });
  assert.equal(floatingRocks.verifiedClean, false);
  assert.equal(floatingRocks.visualStatus, 'failed');
  assert.ok(floatingRocks.remainingIssues.some((x) => /missing a visible ground/i.test(x)));

  // 4. ChatGPT clone missing /api/app-ai or prompting user for API key must fail cleanly
  const badAiChat = evaluateRequirementsAndVerification({
    prompt: 'Build me a ChatGPT / Gemini AI chat app with threads',
    files: [{ id: 'a', path: 'src/App.tsx', language: 'tsx', content: `export default function App() { return <div>Enter your API key</div>; }` }],
    buildVerified: true,
  });
  assert.equal(badAiChat.verifiedClean, false);
  assert.ok(badAiChat.requirements.some((r) => r.id === 'interactive_ai_app' && r.status !== 'Implemented and verified'));

  // 5. 2D Canvas runner with active canvas loop, input delta, and 0 overlaps passes cleanly
  const good2d = evaluateRequirementsAndVerification({
    prompt: 'Build a 2D canvas neon runner arcade game',
    files: [
      {
        id: 'a',
        path: 'src/App.tsx',
        language: 'tsx',
        content: `import React, { useEffect, useRef } from 'react';
export default function App() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    window.addEventListener('keydown', () => {});
    const step = () => requestAnimationFrame(step);
    step();
  }, []);
  return <canvas ref={ref} />;
}`,
      },
    ],
    buildVerified: true,
    previewHealth: {
      capturedAt: new Date().toISOString(),
      rootHtmlLength: 200,
      textLength: 45,
      elementCount: 6,
      canvasCount: 1,
      horizontalOverflowPx: 0,
      mobileLandscapeOverflowPx: 0,
      viewportWidth: 1280,
      viewportHeight: 800,
      brokenImages: 0,
      runtimeErrorCount: 0,
      consoleErrorCount: 0,
    },
    interactiveGameplay: {
      canvasFrameDeltaAfterInput: 220,
      mobileOverlapCount: 0,
    },
  });
  assert.equal(good2d.verifiedClean, true);
});
